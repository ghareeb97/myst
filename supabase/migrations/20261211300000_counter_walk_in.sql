-- QR at the counter (website PRD §5.8).
--
-- A fixed QR code in the studio opens the website's walk-in print flow (/counter). Those orders are marked
-- walk_in, are always picked up at the studio, and get a short counter code (3 digits, 4 if a day ever runs out)
-- that the customer says at the counter. Staff see today's walk-ins as a queue on the Online Orders screen.
--
-- 1. orders.walk_in, counter_code, counter_day (+ shape check, unique code per studio day, queue index)
-- 2. studio_today() and next_counter_code(day) (internal)
-- 3. submit_order gains p_walkin (default false, so existing callers are unchanged)
-- 4. order_status_public adds walk_in and counter_code (today's only)

-- ── 1. Columns ────────────────────────────────────────────────────────────────
alter table public.orders
  add column walk_in      boolean not null default false,
  add column counter_code text null,
  add column counter_day  date null;

-- Walk-ins are pickup orders with a code for the studio day they were placed on; other orders have neither.
alter table public.orders add constraint orders_walk_in_shape check (
  (not walk_in and counter_code is null and counter_day is null)
  or (walk_in and delivery_method = 'pickup' and counter_code is not null and counter_code ~ '^[0-9]{3,4}$'
      and counter_day is not null)
);

-- A code is used once per studio day (so it is also unique among the day's open walk-ins).
create unique index orders_counter_code_day_uidx on public.orders (counter_day, counter_code) where counter_code is not null;
create index orders_walk_in_queue_idx on public.orders (counter_day, created_at) where walk_in;

-- ── 2. Helpers ────────────────────────────────────────────────────────────────
-- The studio's calendar day (settings.timezone, Africa/Cairo by default).
create or replace function public.studio_today()
returns date
language sql
stable
security definer
set search_path = public
as $$
  select (now() at time zone coalesce((select timezone from public.settings where id = 1), 'Africa/Cairo'))::date;
$$;

revoke execute on function public.studio_today() from public, anon;
grant execute on function public.studio_today() to authenticated, service_role;

-- A random code not yet used on p_day: 3 digits (100-999), or 4 digits once a day has used all 900.
-- Callers hold the transaction lock taken here until they insert, so two orders can't pick the same code.
create or replace function public.next_counter_code(p_day date)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text;
begin
  perform pg_advisory_xact_lock(hashtext('public.next_counter_code'), (p_day - date '2000-01-01'));
  select c::text into v_code
  from generate_series(100, 999) c
  where not exists (select 1 from public.orders o where o.counter_day = p_day and o.counter_code = c::text)
  order by random()
  limit 1;
  if v_code is null then
    select c::text into v_code
    from generate_series(1000, 9999) c
    where not exists (select 1 from public.orders o where o.counter_day = p_day and o.counter_code = c::text)
    order by random()
    limit 1;
  end if;
  if v_code is null then
    raise exception 'counter_codes_exhausted';
  end if;
  return v_code;
end;
$$;

revoke execute on function public.next_counter_code(date) from public, anon, authenticated;
grant execute on function public.next_counter_code(date) to service_role;

-- ── 3. submit_order with walk-in orders ───────────────────────────────────────
-- Same lines and rules as 20261210100000_gift_boxes.sql, plus p_walkin. A new argument means a new signature,
-- so the old function is dropped (an overload would make 8-argument calls ambiguous). Calls without p_walkin
-- behave exactly as before.
-- Walk-in orders: prints only (code walkin_prints_only), always pickup (a delivery choice, area and address are
-- ignored), and they get a counter code. A retried submit returns the same code.
drop function public.submit_order(uuid, text, text, text, text, text, text, jsonb);

create or replace function public.submit_order(
  p_upload_id       uuid,
  p_name            text,
  p_phone           text,
  p_delivery_method text,
  p_area            text,
  p_address         text,
  p_notes           text,
  p_items           jsonb,
  p_walkin          boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_walkin    boolean := coalesce(p_walkin, false);
  v_name      text := btrim(coalesce(p_name, ''));
  v_phone     text := public.normalize_eg_mobile(p_phone);
  v_method    text := case when coalesce(p_walkin, false) then 'pickup' else p_delivery_method end;
  v_address   text := case when coalesce(p_walkin, false) then null else nullif(btrim(coalesce(p_address, '')), '') end;
  v_area      text := case when coalesce(p_walkin, false) then null else nullif(btrim(coalesce(p_area, '')), '') end;
  v_day       date;
  v_counter   text;
  v_order_id  uuid;
  v_code      text;
  v_total     numeric(12, 2) := 0;
  v_count     integer;
  v_prints    integer;
  v_gifts     integer;
  v_boxes     integer;
  v_prefix    text;
  v_clean     jsonb;
  v_card      text;
  v_box_name  text;
  v_designs   jsonb := '{}'::jsonb;  -- "<line_no>" or "<line_no>.<item_no>" -> cleaned design
  v_print_files   integer;  -- distinct print photos
  v_gift_files    integer;  -- gift line paths + box item paths + design photos
  v_gift_distinct integer;
  v_shared        integer;  -- gift files that are also a print photo
  v_existing  record;
  v_size      record;
  v_box       record;
  v_box_id    uuid;
  i           record;
  b           record;
begin
  if p_upload_id is null then
    raise exception 'invalid_upload';
  end if;

  select code, total, counter_code into v_existing from public.orders where upload_id = p_upload_id;
  if found then
    return jsonb_build_object('code', v_existing.code, 'total', v_existing.total, 'existing', true,
                              'counter_code', v_existing.counter_code);
  end if;

  if length(v_name) < 2 or length(v_name) > 80 then
    raise exception 'invalid_name';
  end if;
  if v_phone is null then
    raise exception 'invalid_phone';
  end if;
  if v_method is null or v_method not in ('pickup', 'delivery') then
    raise exception 'invalid_delivery';
  end if;
  if v_method = 'delivery' and (v_address is null or length(v_address) < 5) then
    raise exception 'address_required';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_items';
  end if;
  v_count := jsonb_array_length(p_items);
  if v_count < 1 then
    raise exception 'invalid_items';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) e
    where jsonb_typeof(e) <> 'object' or coalesce(e ->> 'kind', 'print') not in ('print', 'gift', 'box')
  ) then
    raise exception 'invalid_items';
  end if;
  select count(*) filter (where coalesce(e ->> 'kind', 'print') = 'print'),
         count(*) filter (where e ->> 'kind' = 'gift'),
         count(*) filter (where e ->> 'kind' = 'box')
  into v_prints, v_gifts, v_boxes
  from jsonb_array_elements(p_items) e;
  if v_prints > 300 or v_gifts > 20 or v_boxes > 10 then
    raise exception 'invalid_items';
  end if;
  -- Walk-ins are printed while the customer waits; gifts and boxes take longer and go through a normal order.
  if v_walkin and (v_gifts > 0 or v_boxes > 0) then
    raise exception 'walkin_prints_only';
  end if;

  v_prefix := 'pending/' || p_upload_id::text || '/';

  -- Validate every line before writing anything.
  for i in
    select coalesce(x.kind, 'print') as kind, x.path, x.size_cm, x.quantity, x.slug, x.text,
           nullif(x.design, 'null'::jsonb) as design, n.item, n.line_no
    from jsonb_array_elements(p_items) with ordinality as n(item, line_no)
    cross join lateral jsonb_to_record(n.item)
      as x(kind text, path text, file_name text, size_cm text, quantity numeric, slug text, text text, design jsonb)
    order by n.line_no
  loop
    if i.kind = 'box' then
      -- A box is one piece; quantity may be left out.
      if i.quantity is not null and i.quantity <> 1 then
        raise exception 'invalid_box';
      end if;
      if jsonb_typeof(i.item -> 'occasion') is distinct from 'string'
         or (i.item ->> 'occasion') !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(i.item ->> 'occasion') > 40 then
        raise exception 'invalid_box';
      end if;
      if i.item ? 'name' and jsonb_typeof(i.item -> 'name') not in ('string', 'null') then
        raise exception 'invalid_box';
      end if;
      v_box_name := nullif(regexp_replace(btrim(coalesce(i.item ->> 'name', '')), '\s+', ' ', 'g'), '');
      if v_box_name is not null and (length(v_box_name) > 60 or v_box_name ~ '[[:cntrl:]]') then
        raise exception 'invalid_box';
      end if;
      if i.item ? 'wrap' and jsonb_typeof(i.item -> 'wrap') not in ('boolean', 'null') then
        raise exception 'invalid_box';
      end if;
      if jsonb_typeof(i.item -> 'items') is distinct from 'array' or jsonb_array_length(i.item -> 'items') < 1 then
        raise exception 'invalid_box';
      end if;

      select s.max_items, w.status as wrap_status into v_box
      from public.online_box_sizes s
      join public.products p on p.id = s.box_product_id
      left join public.products w on w.id = s.wrap_product_id
      where s.size = i.item ->> 'size' and p.status = 'active';
      if not found then
        raise exception 'unknown_box';
      end if;
      if jsonb_array_length(i.item -> 'items') > v_box.max_items then
        raise exception 'box_too_full';
      end if;
      if coalesce((i.item ->> 'wrap')::boolean, false) and v_box.wrap_status is distinct from 'active' then
        raise exception 'wrap_unavailable';
      end if;

      if i.item ? 'card' and jsonb_typeof(i.item -> 'card') not in ('string', 'null') then
        raise exception 'invalid_card';
      end if;
      v_card := public.clean_card_text(i.item ->> 'card');
      if v_card is not null and (length(v_card) > 200 or v_card ~ '[\x01-\x09\x0b-\x1f\x7f]') then
        raise exception 'invalid_card';
      end if;

      for b in
        select x.path, x.quantity, x.slug, x.text, nullif(x.design, 'null'::jsonb) as design, n.item, n.item_no
        from jsonb_array_elements(i.item -> 'items') with ordinality as n(item, item_no)
        cross join lateral jsonb_to_record(case when jsonb_typeof(n.item) = 'object' then n.item else '{}'::jsonb end)
          as x(path text, quantity numeric, slug text, text text, design jsonb)
        order by n.item_no
      loop
        if jsonb_typeof(b.item) <> 'object' or (b.quantity is not null and b.quantity <> 1) then
          raise exception 'invalid_box';
        end if;
        v_clean := public.check_order_gift(b.slug, b.path, b.text, b.design, v_prefix);
        if v_clean is not null then
          v_designs := v_designs || jsonb_build_object(i.line_no::text || '.' || b.item_no::text, v_clean);
        end if;
      end loop;
      continue;
    end if;

    if i.quantity is null or i.quantity <> trunc(i.quantity) or i.quantity < 1 or i.quantity > 50 then
      raise exception 'invalid_quantity';
    end if;

    if i.kind = 'print' then
      if i.design is not null then
        raise exception 'invalid_items';
      end if;
      if i.path is null or left(i.path, length(v_prefix)) <> v_prefix or position('..' in i.path) > 0 then
        raise exception 'invalid_path';
      end if;
      if not exists (select 1 from storage.objects o where o.bucket_id = 'order-uploads' and o.name = i.path) then
        raise exception 'missing_file';
      end if;
      if not exists (
        select 1 from public.online_print_sizes s join public.products p on p.id = s.product_id
        where s.size_cm = i.size_cm and s.active and p.status = 'active'
      ) then
        raise exception 'unknown_size';
      end if;
    else
      v_clean := public.check_order_gift(i.slug, i.path, i.text, i.design, v_prefix);
      if v_clean is not null then
        v_designs := v_designs || jsonb_build_object(i.line_no::text, v_clean);
      end if;
    end if;
  end loop;

  -- Print lines: one per (photo, size), so a photo may be printed in several sizes.
  if (
    select count(*) <> count(distinct (x.path, x.size_cm))
    from jsonb_to_recordset(p_items) as x(kind text, path text, size_cm text)
    where coalesce(x.kind, 'print') = 'print'
  ) then
    raise exception 'duplicate_file';
  end if;

  -- Gift files (gift line paths, box item paths and design photos) are each used once and are never a
  -- print's photo. At most 200 distinct files per order (a print photo counts once, whatever its sizes).
  with p as (
    select distinct x.path
    from jsonb_to_recordset(p_items) as x(kind text, path text)
    where coalesce(x.kind, 'print') = 'print'
  ),
  g as (
    select x.path
    from jsonb_to_recordset(p_items) as x(kind text, path text)
    where x.kind = 'gift' and x.path is not null
    union all
    select bi ->> 'path'
    from jsonb_array_elements(p_items) e
    cross join lateral jsonb_array_elements(e -> 'items') bi
    where e ->> 'kind' = 'box' and bi ->> 'path' is not null
    union all
    select ph ->> 'path'
    from jsonb_each(v_designs) d(line_no, design)
    cross join lateral jsonb_array_elements(d.design -> 'photos') ph
  )
  select (select count(*) from p),
         (select count(*) from g),
         (select count(distinct g.path) from g),
         (select count(*) from g where g.path in (select p.path from p))
  into v_print_files, v_gift_files, v_gift_distinct, v_shared;
  if v_gift_files <> v_gift_distinct or v_shared > 0 then
    raise exception 'duplicate_file';
  end if;
  if v_print_files + v_gift_files > 200 then
    raise exception 'invalid_items';
  end if;

  v_code := public.generate_order_code();
  if v_walkin then
    v_day := public.studio_today();
    v_counter := public.next_counter_code(v_day);
  end if;

  insert into public.orders (
    code, upload_id, customer_name, customer_phone, delivery_method, area, address, notes, payment_method, total,
    walk_in, counter_code, counter_day
  ) values (
    v_code, p_upload_id, v_name, v_phone, v_method,
    v_area, v_address, nullif(left(btrim(coalesce(p_notes, '')), 500), ''),
    case when v_method = 'delivery' then 'cash_on_delivery' else 'pay_at_pickup' end,
    0,
    v_walkin, v_counter, v_day
  )
  returning id into v_order_id;

  for i in
    select coalesce(x.kind, 'print') as kind, x.path, x.file_name, x.size_cm, x.quantity::integer as quantity,
           x.slug, x.text, n.item, n.line_no
    from jsonb_array_elements(p_items) with ordinality as n(item, line_no)
    cross join lateral jsonb_to_record(n.item)
      as x(kind text, path text, file_name text, size_cm text, quantity numeric, slug text, text text)
    order by n.line_no
  loop
    if i.kind = 'print' then
      select s.product_id, p.sale_price into v_size
      from public.online_print_sizes s join public.products p on p.id = s.product_id
      where s.size_cm = i.size_cm;

      insert into public.order_items (
        order_id, kind, size_cm, product_id, quantity, unit_price, line_total, file_path, file_name, line_no
      ) values (
        v_order_id, 'print', i.size_cm, v_size.product_id, i.quantity, v_size.sale_price,
        round(v_size.sale_price * i.quantity, 2), i.path, left(i.file_name, 200), i.line_no
      );
      v_total := v_total + round(v_size.sale_price * i.quantity, 2);

    elsif i.kind = 'gift' then
      select g.product_id, p.sale_price into v_size
      from public.online_gift_products g join public.products p on p.id = g.product_id
      where g.slug = i.slug;

      insert into public.order_items (
        order_id, kind, gift_slug, product_id, quantity, unit_price, line_total,
        file_path, file_name, personal_text, design, line_no
      ) values (
        v_order_id, 'gift', i.slug, v_size.product_id, i.quantity, v_size.sale_price,
        round(v_size.sale_price * i.quantity, 2),
        i.path, case when i.path is null then null else left(i.file_name, 200) end,
        nullif(regexp_replace(btrim(coalesce(i.text, '')), '\s+', ' ', 'g'), ''),
        v_designs -> i.line_no::text,
        i.line_no
      );
      v_total := v_total + round(v_size.sale_price * i.quantity, 2);

    else
      -- The box, then its wrap, then its gifts in the customer's order.
      select s.box_product_id, p.sale_price, s.wrap_product_id, w.sale_price as wrap_price into v_box
      from public.online_box_sizes s
      join public.products p on p.id = s.box_product_id
      left join public.products w on w.id = s.wrap_product_id
      where s.size = i.item ->> 'size';

      insert into public.order_items (
        order_id, kind, product_id, quantity, unit_price, line_total,
        box_size, occasion, box_name, card_text, line_no
      ) values (
        v_order_id, 'box', v_box.box_product_id, 1, v_box.sale_price, v_box.sale_price,
        i.item ->> 'size', i.item ->> 'occasion',
        nullif(regexp_replace(btrim(coalesce(i.item ->> 'name', '')), '\s+', ' ', 'g'), ''),
        public.clean_card_text(i.item ->> 'card'),
        i.line_no
      )
      returning id into v_box_id;
      v_total := v_total + v_box.sale_price;

      if coalesce((i.item ->> 'wrap')::boolean, false) then
        insert into public.order_items (order_id, kind, product_id, quantity, unit_price, line_total, parent_id, line_no)
        values (v_order_id, 'wrap', v_box.wrap_product_id, 1, v_box.wrap_price, v_box.wrap_price, v_box_id, i.line_no);
        v_total := v_total + v_box.wrap_price;
      end if;

      for b in
        select x.path, x.file_name, x.slug, x.text, n.item_no
        from jsonb_array_elements(i.item -> 'items') with ordinality as n(item, item_no)
        cross join lateral jsonb_to_record(n.item) as x(path text, file_name text, slug text, text text)
        order by n.item_no
      loop
        select g.product_id, p.sale_price into v_size
        from public.online_gift_products g join public.products p on p.id = g.product_id
        where g.slug = b.slug;

        insert into public.order_items (
          order_id, kind, gift_slug, product_id, quantity, unit_price, line_total,
          file_path, file_name, personal_text, design, parent_id, box_pos, line_no
        ) values (
          v_order_id, 'gift', b.slug, v_size.product_id, 1, v_size.sale_price, v_size.sale_price,
          b.path, case when b.path is null then null else left(b.file_name, 200) end,
          nullif(regexp_replace(btrim(coalesce(b.text, '')), '\s+', ' ', 'g'), ''),
          v_designs -> (i.line_no::text || '.' || b.item_no::text),
          v_box_id, b.item_no, i.line_no
        );
        v_total := v_total + v_size.sale_price;
      end loop;
    end if;
  end loop;

  update public.orders set total = v_total where id = v_order_id;

  insert into public.order_events (order_id, action, details)
  values (
    v_order_id, 'created',
    jsonb_build_object('items', v_count, 'prints', v_prints, 'gifts', v_gifts, 'boxes', v_boxes, 'total', v_total)
      || case when v_walkin then jsonb_build_object('walk_in', true, 'counter_code', v_counter) else '{}'::jsonb end
  );

  return jsonb_build_object('code', v_code, 'total', v_total, 'existing', false, 'counter_code', v_counter);
end;
$$;

revoke execute on function public.submit_order(uuid, text, text, text, text, text, text, jsonb, boolean) from public;
grant execute on function public.submit_order(uuid, text, text, text, text, text, text, jsonb, boolean) to anon, authenticated, service_role;

-- ── 4. Tracking page shows the counter code ───────────────────────────────────
-- counter_code only on the studio day it was given (codes are reused on later days).
create or replace function public.order_status_public(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'code', o.code,
    'status', o.status,
    'created_at', o.created_at,
    'updated_at', o.updated_at,
    'delivery_method', o.delivery_method,
    'total', o.total,
    'photos', (select count(*) from public.order_items i where i.order_id = o.id and i.kind = 'print'),
    'prints', (select coalesce(sum(i.quantity), 0) from public.order_items i where i.order_id = o.id and i.kind = 'print'),
    'gifts',  (select coalesce(sum(i.quantity), 0) from public.order_items i
               where i.order_id = o.id and i.kind = 'gift' and i.parent_id is null),
    'boxes',  (select count(*) from public.order_items i where i.order_id = o.id and i.kind = 'box'),
    'walk_in', o.walk_in,
    'counter_code', case when o.counter_day = public.studio_today() then o.counter_code end
  )
  from public.orders o
  where o.code = upper(btrim(p_code));
$$;

revoke execute on function public.order_status_public(text) from public;
grant execute on function public.order_status_public(text) to anon, authenticated, service_role;
