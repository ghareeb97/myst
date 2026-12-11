-- Gift boxes (mystudio-web PRD §5.3): one cart line holding several personalized gifts, a box size, an
-- optional gift wrap, an occasion and a card message.
--
-- Prices: box and wrap prices live here, in products (the one price source, PRD §6.1), not on the website.
-- The owner has not set them yet, so the six products below start 'inactive' at 0. A manager sets the price
-- and marks the product active in Products; until a size's box product is active, online_box_prices() leaves
-- that size out and the website hides the box builder (no size at all) or that size. A size whose wrap
-- product is inactive is offered without wrapping.
--
-- submit_order (same signature) accepts a third line kind next to print and gift lines:
--   {"kind": "box", "size": "S"|"M"|"L", "occasion": "<id>", "name"?: text, "wrap"?: bool, "card"?: text,
--    "quantity"?: 1, "items": [{"slug", "path"?, "file_name"?, "text"?, "design"?, "quantity"?: 1}, ...]}
--   * occasion: ^[a-z0-9]+(-[a-z0-9]+)*$, at most 40 (the website's season or all-year occasion id).
--   * name: the ready-made box it started from (e.g. «بوكس ماما»), at most 60, optional.
--   * card: the card message, at most 200 characters after cleaning (line breaks kept, other control
--     characters refused), optional.
--   * items: 1..max_items of the size; each is a gift checked exactly like a gift line (designs included),
--     always one piece.
--   New error codes: invalid_box (shape, occasion, name, quantity, empty), unknown_box (size not offered),
--   box_too_full (more items than the size holds), wrap_unavailable, invalid_card.
--   At most 10 boxes per order. Box item files count with gift files: every gift file (line paths, box item
--   paths, design photos) is used once and never equals a print photo; at most 200 distinct files.
--
-- Stored as order_items rows, so confirm_order_to_invoice (which groups lines by product) needs no change:
--   kind 'box'   the box itself: box product, quantity 1, box price; box_size, occasion, box_name, card_text.
--   kind 'wrap'  its gift wrap (when chosen): wrap product, quantity 1, parent_id = the box row.
--   kind 'gift'  each item: as a gift line, quantity 1, parent_id = the box row, box_pos = 1..n.
-- All rows of one box share its line_no. Print lines, gift lines and designs are unchanged.

-- ── 1. Box and wrap products (inactive until the owner sets prices) ───────────
insert into public.products (sku, name, category, sale_price, current_stock, status, is_digital)
values
  ('BOX-S',  'Gift box small (up to 2 gifts)',  'Gift boxes', 0, 0, 'inactive', true),
  ('BOX-M',  'Gift box medium (up to 4 gifts)', 'Gift boxes', 0, 0, 'inactive', true),
  ('BOX-L',  'Gift box large (up to 6 gifts)',  'Gift boxes', 0, 0, 'inactive', true),
  ('WRAP-S', 'Gift wrap for small box',         'Gift boxes', 0, 0, 'inactive', true),
  ('WRAP-M', 'Gift wrap for medium box',        'Gift boxes', 0, 0, 'inactive', true),
  ('WRAP-L', 'Gift wrap for large box',         'Gift boxes', 0, 0, 'inactive', true)
on conflict (sku) do nothing;

-- ── 2. Box sizes offered online ───────────────────────────────────────────────
create table public.online_box_sizes (
  size            text primary key check (size in ('S', 'M', 'L')),
  max_items       smallint not null check (max_items between 1 and 6),
  box_product_id  uuid not null references public.products (id),
  wrap_product_id uuid null references public.products (id),
  sort            smallint not null default 0
);

insert into public.online_box_sizes (size, max_items, box_product_id, wrap_product_id, sort)
select v.size, v.max_items, b.id, w.id, v.sort
from (values ('S', 2, 1), ('M', 4, 2), ('L', 6, 3)) as v(size, max_items, sort)
join public.products b on b.sku = 'BOX-' || v.size
join public.products w on w.sku = 'WRAP-' || v.size
on conflict (size) do nothing;

alter table public.online_box_sizes enable row level security;
create policy "online_box_sizes_read_staff" on public.online_box_sizes
  for select to authenticated using (public.current_user_role() is not null);
revoke all on public.online_box_sizes from public, anon, authenticated;
grant select on public.online_box_sizes to authenticated;
grant all privileges on public.online_box_sizes to service_role;

-- ── 3. Live box prices for the website ────────────────────────────────────────
-- Only sizes whose box product is active. wrap_price is null when that size has no active wrap.
create function public.online_box_prices()
returns table (size text, max_items integer, price numeric, wrap_price numeric)
language sql
stable
security definer
set search_path = public
as $$
  select s.size, s.max_items::integer, b.sale_price,
         case when w.status = 'active' then w.sale_price end
  from public.online_box_sizes s
  join public.products b on b.id = s.box_product_id
  left join public.products w on w.id = s.wrap_product_id
  where b.status = 'active'
  order by s.sort, s.size;
$$;

revoke execute on function public.online_box_prices() from public;
grant execute on function public.online_box_prices() to anon, authenticated, service_role;

-- ── 4. Order lines can be boxes ───────────────────────────────────────────────
alter table public.order_items drop constraint order_items_kind_check;
alter table public.order_items drop constraint order_items_kind_shape;

alter table public.order_items
  add column parent_id uuid null references public.order_items (id) on delete cascade,
  add column box_pos   smallint null,
  add column box_size  text null,
  add column occasion  text null,
  add column box_name  text null,
  add column card_text text null;

alter table public.order_items
  add constraint order_items_kind_check check (kind in ('print', 'gift', 'box', 'wrap'));

alter table public.order_items add constraint order_items_kind_shape check (
  (kind = 'print' and size_cm is not null and file_path is not null and gift_slug is null and personal_text is null
     and parent_id is null)
  or
  (kind = 'gift' and gift_slug is not null and size_cm is null and (file_path is not null or personal_text is not null))
  or
  (kind = 'box' and box_size in ('S', 'M', 'L') and occasion is not null and parent_id is null and quantity = 1
     and gift_slug is null and size_cm is null and file_path is null and personal_text is null)
  or
  (kind = 'wrap' and parent_id is not null and quantity = 1
     and gift_slug is null and size_cm is null and file_path is null and personal_text is null)
);

-- Box details only on the box row; a gift inside a box is one piece and knows its place.
alter table public.order_items add constraint order_items_box_shape check (
  (kind = 'box' or (box_size is null and occasion is null and box_name is null and card_text is null))
  and (kind <> 'gift' or parent_id is null or (quantity = 1 and box_pos between 1 and 6))
  and (box_pos is null or (kind = 'gift' and parent_id is not null))
);

create index order_items_parent_idx on public.order_items (parent_id) where parent_id is not null;

-- ── 5. check_order_gift: one gift (a gift line or a box item) ─────────────────
-- Internal helper for submit_order, the rules gift lines already had. Raises unknown_gift, invalid_text,
-- invalid_items (a photo on a text-only gift), invalid_path, missing_file, invalid_design, too_many_photos,
-- photo_required, text_required, personalization_required. Returns the cleaned design, or null.
create function public.check_order_gift(p_slug text, p_path text, p_text text, p_design jsonb, p_prefix text)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_gift      record;
  v_text      text;
  v_clean     jsonb;
  v_has_photo boolean;
begin
  select g.personalization, g.max_text_length, g.max_photos into v_gift
  from public.online_gift_products g join public.products p on p.id = g.product_id
  where g.slug = p_slug and g.active and p.status = 'active';
  if not found then
    raise exception 'unknown_gift';
  end if;

  -- Spaces and line breaks collapse to one space; other control characters are refused.
  v_text := nullif(regexp_replace(btrim(coalesce(p_text, '')), '\s+', ' ', 'g'), '');
  if v_text is not null and (length(v_text) > v_gift.max_text_length or v_text ~ '[[:cntrl:]]') then
    raise exception 'invalid_text';
  end if;

  if p_design is not null then
    -- A designed gift: path is the rendered print file, the photos are in the design.
    if p_path is null then
      raise exception 'invalid_design';
    end if;
    if left(p_path, length(p_prefix)) <> p_prefix or position('..' in p_path) > 0 then
      raise exception 'invalid_path';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'order-uploads' and o.name = p_path) then
      raise exception 'missing_file';
    end if;
    v_clean := public.clean_gift_design(
      p_design, p_prefix,
      case when v_gift.personalization = 'text' then 0 else v_gift.max_photos end
    );
    v_has_photo := jsonb_array_length(v_clean -> 'photos') > 0;
  else
    -- An old-style gift: path (if any) is the customer's photo.
    if p_path is not null then
      if v_gift.personalization = 'text' then
        raise exception 'invalid_items';
      end if;
      if left(p_path, length(p_prefix)) <> p_prefix or position('..' in p_path) > 0 then
        raise exception 'invalid_path';
      end if;
      if not exists (select 1 from storage.objects o where o.bucket_id = 'order-uploads' and o.name = p_path) then
        raise exception 'missing_file';
      end if;
    end if;
    v_has_photo := p_path is not null;
  end if;

  if v_gift.personalization = 'photo' and not v_has_photo then
    raise exception 'photo_required';
  end if;
  if v_gift.personalization = 'text' and v_text is null then
    raise exception 'text_required';
  end if;
  if v_gift.personalization = 'photo_or_text' and not v_has_photo and v_text is null then
    raise exception 'personalization_required';
  end if;

  return v_clean;
end;
$$;

revoke execute on function public.check_order_gift(text, text, text, jsonb, text) from public, anon, authenticated;

-- ── 6. clean_card_text: the card message as stored ────────────────────────────
-- CRLF/CR become LF, spaces and tabs inside a line collapse to one space, lines are trimmed, more than one
-- empty line in a row becomes one, and the whole text is trimmed. Null when empty.
create function public.clean_card_text(p_text text)
returns text
language sql
immutable
set search_path = public
as $$
  select nullif(
    btrim(
      regexp_replace(
        regexp_replace(
          regexp_replace(replace(replace(coalesce(p_text, ''), E'\r\n', E'\n'), E'\r', E'\n'), '[ \t]+', ' ', 'g'),
          ' *\n *', E'\n', 'g'),
        E'\n{3,}', E'\n\n', 'g'),
      E' \n'),
    '');
$$;

revoke execute on function public.clean_card_text(text) from public, anon;
grant execute on function public.clean_card_text(text) to authenticated, service_role;

-- ── 7. submit_order with box lines ────────────────────────────────────────────
create or replace function public.submit_order(
  p_upload_id       uuid,
  p_name            text,
  p_phone           text,
  p_delivery_method text,
  p_area            text,
  p_address         text,
  p_notes           text,
  p_items           jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name      text := btrim(coalesce(p_name, ''));
  v_phone     text := public.normalize_eg_mobile(p_phone);
  v_address   text := nullif(btrim(coalesce(p_address, '')), '');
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

  select code, total into v_existing from public.orders where upload_id = p_upload_id;
  if found then
    return jsonb_build_object('code', v_existing.code, 'total', v_existing.total, 'existing', true);
  end if;

  if length(v_name) < 2 or length(v_name) > 80 then
    raise exception 'invalid_name';
  end if;
  if v_phone is null then
    raise exception 'invalid_phone';
  end if;
  if p_delivery_method not in ('pickup', 'delivery') then
    raise exception 'invalid_delivery';
  end if;
  if p_delivery_method = 'delivery' and (v_address is null or length(v_address) < 5) then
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

  insert into public.orders (
    code, upload_id, customer_name, customer_phone, delivery_method, area, address, notes, payment_method, total
  ) values (
    v_code, p_upload_id, v_name, v_phone, p_delivery_method,
    nullif(btrim(coalesce(p_area, '')), ''), v_address, nullif(left(btrim(coalesce(p_notes, '')), 500), ''),
    case when p_delivery_method = 'delivery' then 'cash_on_delivery' else 'pay_at_pickup' end,
    0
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
  );

  return jsonb_build_object('code', v_code, 'total', v_total, 'existing', false);
end;
$$;

-- create or replace keeps the existing grants (anon, authenticated, service_role); restate them anyway.
revoke execute on function public.submit_order(uuid, text, text, text, text, text, text, jsonb) from public;
grant execute on function public.submit_order(uuid, text, text, text, text, text, text, jsonb) to anon, authenticated, service_role;

-- ── 8. Tracking page counts boxes ─────────────────────────────────────────────
-- gifts = gift pieces outside boxes (as before for orders without boxes); boxes = number of boxes.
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
    'boxes',  (select count(*) from public.order_items i where i.order_id = o.id and i.kind = 'box')
  )
  from public.orders o
  where o.code = upper(btrim(p_code));
$$;

revoke execute on function public.order_status_public(text) from public;
grant execute on function public.order_status_public(text) to anon, authenticated, service_role;
