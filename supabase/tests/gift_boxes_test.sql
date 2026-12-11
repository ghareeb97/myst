-- pgTAP tests for gift boxes (20261210100000_gift_boxes.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/gift_boxes_test.sql
-- (or `npx supabase test db`).

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(50);

-- ── Before the owner sets prices ──────────────────────────────────────────────
select is((select count(*)::int from public.online_box_prices()), 0, 'no box size is offered while box products are inactive');

-- ── Fixtures (as postgres) ────────────────────────────────────────────────────
-- Prices for this test only (rolled back): S 30, M 50, L 80; wrap S 10, M 20, L wrap stays inactive.
update public.products set sale_price = 30, status = 'active' where sku = 'BOX-S';
update public.products set sale_price = 50, status = 'active' where sku = 'BOX-M';
update public.products set sale_price = 80, status = 'active' where sku = 'BOX-L';
update public.products set sale_price = 10, status = 'active' where sku = 'WRAP-S';
update public.products set sale_price = 20, status = 'active' where sku = 'WRAP-M';

-- Upload folders: B1 = the full order, B2 = error cases (every call there must fail), B3 = wrap-less box.
insert into storage.objects (bucket_id, name) values
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/render.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/o-0.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/o-1.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/coaster.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/gift.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/print.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b1/unused.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b2/a.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b2/b.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b2/c.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b2/r.jpg'),
  ('order-uploads', 'pending/b0000000-0000-4000-8000-0000000000b3/k.jpg');

-- A valid medium box in folder B2 with two photo gifts; error cases change one thing in it.
create function pg_temp.box() returns jsonb language sql as $$
  select '{"kind": "box", "size": "M", "occasion": "mothers-day-2027", "wrap": true, "card": "كل سنة وانتي طيبة",
           "items": [{"slug": "coaster", "path": "pending/b0000000-0000-4000-8000-0000000000b2/a.jpg", "file_name": "a.jpg"},
                     {"slug": "keychain", "path": "pending/b0000000-0000-4000-8000-0000000000b2/b.jpg", "file_name": "b.jpg"}]}'::jsonb
$$;

create function pg_temp.try_items(p_items jsonb) returns jsonb language sql as $$
  select public.submit_order('b0000000-0000-4000-8000-0000000000b2', 'Sara', '01001234567', 'pickup', null, null, null, p_items)
$$;

create function pg_temp.try_box(p_box jsonb) returns jsonb language sql as $$
  select pg_temp.try_items(jsonb_build_array(p_box))
$$;

grant execute on function pg_temp.box() to anon;
grant execute on function pg_temp.try_items(jsonb) to anon;
grant execute on function pg_temp.try_box(jsonb) to anon;

-- ── anon (the public website) ─────────────────────────────────────────────────
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';

select results_eq(
  $$select size, max_items, price, wrap_price from public.online_box_prices()$$,
  $$values ('S'::text, 2, 30.00::numeric, 10.00::numeric), ('M', 4, 50.00, 20.00), ('L', 6, 80.00, null)$$,
  'anon: active sizes with their item limits, prices and wrap prices (null = no wrap)'
);
select throws_ok($$select * from public.online_box_sizes$$, '42501', null, 'anon: cannot read online_box_sizes');

-- Box B1: a medium box with wrap, a ready-made name, a messy card and 3 gifts (a designed white mug,
-- a coaster photo, a name-only notebook), between a gift line and a print line.
select is(
  (public.submit_order('b0000000-0000-4000-8000-0000000000b1', 'Mona', '01001234567', 'pickup', null, null, null,
    $$[{"kind": "gift", "slug": "photo-magnet", "quantity": 2, "path": "pending/b0000000-0000-4000-8000-0000000000b1/gift.jpg", "file_name": "gift.jpg"},
       {"kind": "box", "size": "M", "occasion": "mothers-day-2027", "name": "  بوكس   ماما ", "wrap": true,
        "card": "  كل سنة   وانتي طيبة\r\n\r\n\r\n\r\nيا  ماما  ", "extra": "drop me",
        "items": [
          {"slug": "white-mug", "path": "pending/b0000000-0000-4000-8000-0000000000b1/render.jpg", "file_name": "design.jpg", "text": " Mama ",
           "design": {"v": 1, "template": "white-mug", "rev": 1, "layout": "duo",
                      "photos": [{"slot": 1, "path": "pending/b0000000-0000-4000-8000-0000000000b1/o-1.jpg", "w": 10, "h": 10, "crop": {"x": 0, "y": 0, "s": 1}},
                                 {"slot": 0, "path": "pending/b0000000-0000-4000-8000-0000000000b1/o-0.jpg", "w": 10, "h": 10, "crop": {"x": 0, "y": 0, "s": 1}}],
                      "text": {"font": "cairo", "color": "#000000"}}},
          {"slug": "coaster", "path": "pending/b0000000-0000-4000-8000-0000000000b1/coaster.jpg", "file_name": "coaster.jpg", "quantity": 1},
          {"slug": "notebook-a6", "text": "Mona"}
        ]},
       {"path": "pending/b0000000-0000-4000-8000-0000000000b1/print.jpg", "file_name": "print.jpg", "size_cm": "10x15", "quantity": 1}]$$
  )) ->> 'existing',
  'false',
  'anon: an order with a box, a gift line and a print line is accepted'
);

-- Box B3: small box without wrap or card (card left out, wrap false).
select is(
  (public.submit_order('b0000000-0000-4000-8000-0000000000b3', 'Ali', '01001234567', 'pickup', null, null, null,
    $$[{"kind": "box", "size": "S", "occasion": "birthday", "wrap": false,
        "items": [{"slug": "keychain", "path": "pending/b0000000-0000-4000-8000-0000000000b3/k.jpg"}]}]$$
  )) ->> 'total',
  '80.00',
  'anon: a small box without wrap costs box + items (30 + 50)'
);

-- Box rules
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{size}', '"X"'))$$,
  'P0001', 'unknown_box', 'unknown box size');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{size}', '"S"') || '{"items": [
    {"slug": "coaster", "path": "pending/b0000000-0000-4000-8000-0000000000b2/a.jpg"},
    {"slug": "coaster", "path": "pending/b0000000-0000-4000-8000-0000000000b2/b.jpg"},
    {"slug": "coaster", "path": "pending/b0000000-0000-4000-8000-0000000000b2/c.jpg"}]}'::jsonb)$$,
  'P0001', 'box_too_full', 'a small box holds 2 gifts');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{size}', '"L"'))$$,
  'P0001', 'wrap_unavailable', 'wrap on a size without an active wrap');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items}', '[]'))$$,
  'P0001', 'invalid_box', 'an empty box');
select throws_ok($$select pg_temp.try_box(pg_temp.box() - 'items')$$,
  'P0001', 'invalid_box', 'a box without items');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{occasion}', '"Mothers Day"'))$$,
  'P0001', 'invalid_box', 'occasion must be a slug');
select throws_ok($$select pg_temp.try_box(pg_temp.box() - 'occasion')$$,
  'P0001', 'invalid_box', 'occasion is required');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{occasion}', to_jsonb(repeat('a', 41))))$$,
  'P0001', 'invalid_box', 'occasion at most 40');
select throws_ok($$select pg_temp.try_box(pg_temp.box() || jsonb_build_object('name', repeat('ب', 61)))$$,
  'P0001', 'invalid_box', 'name at most 60');
select throws_ok($$select pg_temp.try_box(pg_temp.box() || '{"quantity": 2}')$$,
  'P0001', 'invalid_box', 'a box is one piece');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,quantity}', '2'))$$,
  'P0001', 'invalid_box', 'a gift in a box is one piece');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0}', '"coaster"'))$$,
  'P0001', 'invalid_box', 'box items are objects');
select throws_ok($$select pg_temp.try_box(pg_temp.box() || '{"wrap": "yes"}')$$,
  'P0001', 'invalid_box', 'wrap is true or false');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{card}', to_jsonb(repeat('ك', 201))))$$,
  'P0001', 'invalid_card', 'card at most 200 characters');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{card}', to_jsonb('hi' || chr(7))))$$,
  'P0001', 'invalid_card', 'control characters in the card');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{card}', '42'))$$,
  'P0001', 'invalid_card', 'card is text');
select throws_ok($$select pg_temp.try_items((select jsonb_agg(pg_temp.box()) from generate_series(1, 11)))$$,
  'P0001', 'invalid_items', 'at most 10 boxes per order');

-- Gifts inside a box follow the gift rules.
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,slug}', '"tshirt-print"'))$$,
  'P0001', 'unknown_gift', 'a gift not sold online');
select throws_ok($$select pg_temp.try_box(pg_temp.box() #- '{items,0,path}')$$,
  'P0001', 'photo_required', 'a photo gift without its photo');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,path}', '"pending/b0000000-0000-4000-8000-0000000000b1/o-0.jpg"'))$$,
  'P0001', 'invalid_path', 'a photo from another folder');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,path}', '"pending/b0000000-0000-4000-8000-0000000000b2/nope.jpg"'))$$,
  'P0001', 'missing_file', 'a photo that was never uploaded');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,1,text}', to_jsonb(repeat('x', 41))))$$,
  'P0001', 'invalid_text', 'text longer than the gift allows');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,design}',
    '{"v": 1, "template": "coaster", "rev": 1, "layout": "single", "photos": [], "text": null}'))$$,
  'P0001', 'photo_required', 'a designed photo gift with no photo');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,0,design}', '{"v": 2}'))$$,
  'P0001', 'invalid_design', 'a broken design');

-- Files are distinct across the whole order, boxes included.
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,1,path}', '"pending/b0000000-0000-4000-8000-0000000000b2/a.jpg"'))$$,
  'P0001', 'duplicate_file', 'two box gifts with the same photo');
select throws_ok($$select pg_temp.try_items(jsonb_build_array(pg_temp.box(),
    '{"kind": "gift", "slug": "coaster", "quantity": 1, "path": "pending/b0000000-0000-4000-8000-0000000000b2/a.jpg"}'::jsonb))$$,
  'P0001', 'duplicate_file', 'a box gift photo cannot also be a gift line photo');
select throws_ok($$select pg_temp.try_items(jsonb_build_array(pg_temp.box(),
    '{"path": "pending/b0000000-0000-4000-8000-0000000000b2/b.jpg", "size_cm": "10x15", "quantity": 1}'::jsonb))$$,
  'P0001', 'duplicate_file', 'a box gift photo cannot also be a print');
select throws_ok($$select pg_temp.try_box(jsonb_set(pg_temp.box(), '{items,1}', '{"slug": "white-mug",
    "path": "pending/b0000000-0000-4000-8000-0000000000b2/r.jpg",
    "design": {"v": 1, "template": "white-mug", "rev": 1, "layout": "single", "text": null,
               "photos": [{"slot": 0, "path": "pending/b0000000-0000-4000-8000-0000000000b2/a.jpg", "w": 9, "h": 9, "crop": {"x": 0, "y": 0, "s": 1}}]}}'))$$,
  'P0001', 'duplicate_file', 'a design photo cannot also be another box gift''s photo');

select throws_ok($$select public.check_order_gift('coaster', null, null, null, 'pending/x/')$$, '42501', null, 'anon: cannot call check_order_gift');

select is(
  (public.order_status_public(public.submit_order('b0000000-0000-4000-8000-0000000000b1', 'x', 'x', 'x', null, null, null, '[]') ->> 'code') - 'code' - 'created_at' - 'updated_at' - 'total'),
  '{"status": "new", "delivery_method": "pickup", "photos": 1, "prints": 1, "gifts": 2, "boxes": 1, "walk_in": false, "counter_code": null}'::jsonb,
  'anon: tracking counts the box (gifts = pieces outside boxes)'
);

-- ── Stored rows (as postgres) ─────────────────────────────────────────────────
reset role;

-- 2 magnets (100) + box M (50) + wrap M (20) + mug (100) + coaster (25) + notebook (75) + print 10x15
select is(
  (select total from public.orders where upload_id = 'b0000000-0000-4000-8000-0000000000b1'),
  (select 100 + 50 + 20 + 100 + 25 + 75 + sale_price from public.products where sku = 'PRINT-10X15'),
  'the order total is gifts + box + wrap + box gifts + prints, at myst''s prices'
);
select results_eq(
  $$select i.kind, i.line_no, i.box_pos, i.quantity, i.unit_price, i.gift_slug, i.parent_id is not null
    from public.order_items i join public.orders o on o.id = i.order_id
    where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1'
    order by i.line_no, i.parent_id nulls first, i.kind <> 'wrap', i.box_pos$$,
  $$values ('gift'::text, 1, null::smallint, 1 * 2, 50.00::numeric, 'photo-magnet'::text, false),
           ('box', 2, null, 1, 50.00, null, false),
           ('wrap', 2, null, 1, 20.00, null, true),
           ('gift', 2, 1::smallint, 1, 100.00, 'white-mug', true),
           ('gift', 2, 2::smallint, 1, 25.00, 'coaster', true),
           ('gift', 2, 3::smallint, 1, 75.00, 'notebook-a6', true),
           ('print', 3, null, 1, (select sale_price from public.products where sku = 'PRINT-10X15'), null, false)$$,
  'rows: the box, its wrap and its gifts in order, all on the box''s line'
);
select results_eq(
  $$select i.box_size, i.occasion, i.box_name, i.card_text
    from public.order_items i join public.orders o on o.id = i.order_id
    where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and i.kind = 'box'$$,
  $$values ('M'::text, 'mothers-day-2027'::text, 'بوكس ماما'::text, E'كل سنة وانتي طيبة\n\nيا ماما'::text)$$,
  'the box row keeps size, occasion, cleaned name and cleaned card'
);
select is(
  (select count(*)::int from public.order_items i join public.orders o on o.id = i.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and i.kind = 'gift' and i.parent_id is not null
     and i.parent_id = (select j.id from public.order_items j where j.order_id = o.id and j.kind = 'box')),
  3, 'every box gift points at its box'
);
select is(
  (select jsonb_path_query_array(i.design, '$.photos[*].slot') from public.order_items i join public.orders o on o.id = i.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and i.gift_slug = 'white-mug'),
  '[0, 1]'::jsonb,
  'a designed box gift keeps its cleaned design'
);
select is(
  (select personal_text from public.order_items i join public.orders o on o.id = i.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and i.gift_slug = 'white-mug'),
  'Mama', 'a box gift keeps its cleaned words'
);
select is(
  (select count(*)::int from public.order_items i join public.orders o on o.id = i.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and i.product_id is null),
  0, 'every row has a product, so confirm_order_to_invoice can bill it'
);
select is(
  (select count(*)::int from public.order_items i join public.orders o on o.id = i.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b3'),
  2, 'a box without wrap has no wrap row'
);
select is(
  (select details ->> 'boxes' from public.order_events e join public.orders o on o.id = e.order_id
   where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and e.action = 'created'),
  '1', 'the created event counts boxes'
);

-- Table rules
select throws_ok(
  $$insert into public.order_items (order_id, kind, product_id, quantity, unit_price, line_total, box_size, occasion)
    select o.id, 'box', p.id, 2, 1, 1, 'M', 'birthday' from public.orders o, public.products p
    where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and p.sku = 'BOX-M'$$,
  '23514', null, 'a box row is one piece'
);
select throws_ok(
  $$insert into public.order_items (order_id, kind, size_cm, product_id, quantity, unit_price, line_total, file_path, card_text)
    select o.id, 'print', '10x15', p.id, 1, 1, 1, 'x', 'hi' from public.orders o, public.products p
    where o.upload_id = 'b0000000-0000-4000-8000-0000000000b1' and p.sku = 'PRINT-10X15'$$,
  '23514', null, 'only box rows carry a card'
);

-- Inactive again: the size disappears and orders for it are refused.
update public.products set status = 'inactive' where sku = 'BOX-M';
select is((select count(*)::int from public.online_box_prices() where size = 'M'), 0, 'a deactivated size is no longer offered');
select throws_ok($$select pg_temp.try_box(pg_temp.box())$$, 'P0001', 'unknown_box', 'a deactivated size is refused');

-- ── service_role (the cleanup cron) ───────────────────────────────────────────
set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';

select ok(
  'pending/b0000000-0000-4000-8000-0000000000b1/coaster.jpg' not in (select public.orphan_upload_paths(interval '-1 hour', 1000))
  and 'pending/b0000000-0000-4000-8000-0000000000b1/o-1.jpg' not in (select public.orphan_upload_paths(interval '-1 hour', 1000)),
  'cleanup: box gift photos and design photos are kept'
);
select ok(
  'pending/b0000000-0000-4000-8000-0000000000b1/unused.jpg' in (select public.orphan_upload_paths(interval '-1 hour', 1000)),
  'cleanup: unused uploads are still listed'
);

select * from finish();
rollback;
