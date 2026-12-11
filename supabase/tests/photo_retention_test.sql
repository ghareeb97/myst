-- pgTAP tests for photo retention (20261211100000_photo_retention.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/photo_retention_test.sql

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(31);

-- ── Fixtures (as postgres): orders inserted directly with back-dated times ────
-- A delivered 100 days ago, files: a print, a designed gift (print file + 1 original), a stray upload in its
--   folder; updated recently (WhatsApp opt-in after delivery) to prove updated_at does not delay the purge.
-- B cancelled 95 days ago, text-only gift: no files.
-- C delivered 30 days ago (placed 100 days ago): kept.
-- D still "ready" after 200 days: active, never touched.
-- E delivered 120 days ago, already purged.
-- F delivered with no status event (old data), updated_at 100 days ago: falls back to updated_at.
-- H new order that (abnormally) points at one of A's files: that file must be kept.
insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                           status, created_at, updated_at, files_purged_at)
values
  ('MS-RETAIN0A', 'c0000000-0000-4000-8000-0000000000a1', 'Mona', '01001234567', 'pickup', 'pay_at_pickup', 100,
   'delivered', now() - interval '110 days', now(), null),
  ('MS-RETAIN0B', 'c0000000-0000-4000-8000-0000000000b1', 'Sara', '01001234568', 'pickup', 'pay_at_pickup', 100,
   'cancelled', now() - interval '96 days', now() - interval '95 days', null),
  ('MS-RETAIN0C', 'c0000000-0000-4000-8000-0000000000c1', 'Omar', '01001234569', 'pickup', 'pay_at_pickup', 100,
   'delivered', now() - interval '100 days', now() - interval '30 days', null),
  ('MS-RETAIN0D', 'c0000000-0000-4000-8000-0000000000d1', 'Hala', '01001234560', 'pickup', 'pay_at_pickup', 100,
   'ready', now() - interval '200 days', now() - interval '200 days', null),
  ('MS-RETAIN0E', 'c0000000-0000-4000-8000-0000000000e1', 'Nour', '01001234561', 'pickup', 'pay_at_pickup', 100,
   'delivered', now() - interval '130 days', now() - interval '20 days', now() - interval '20 days'),
  ('MS-RETAIN0F', 'c0000000-0000-4000-8000-0000000000f1', 'Aya', '01001234562', 'pickup', 'pay_at_pickup', 100,
   'delivered', now() - interval '101 days', now() - interval '100 days', null),
  ('MS-RETAIN0H', 'c0000000-0000-4000-8000-0000000000f2', 'Ali', '01001234563', 'pickup', 'pay_at_pickup', 100,
   'new', now(), now(), null);

create function pg_temp.oid_of(p_code text) returns uuid language sql as $$
  select id from public.orders where code = p_code
$$;

insert into public.order_events (order_id, action, details, created_at)
values
  (pg_temp.oid_of('MS-RETAIN0A'), 'status', '{"from": "new", "to": "ready"}', now() - interval '105 days'),
  (pg_temp.oid_of('MS-RETAIN0A'), 'status', '{"from": "ready", "to": "delivered"}', now() - interval '100 days'),
  (pg_temp.oid_of('MS-RETAIN0B'), 'status', '{"from": "new", "to": "cancelled"}', now() - interval '95 days'),
  (pg_temp.oid_of('MS-RETAIN0C'), 'status', '{"from": "ready", "to": "delivered"}', now() - interval '30 days'),
  (pg_temp.oid_of('MS-RETAIN0D'), 'status', '{"from": "new", "to": "ready"}', now() - interval '200 days'),
  (pg_temp.oid_of('MS-RETAIN0E'), 'status', '{"from": "ready", "to": "delivered"}', now() - interval '120 days');

insert into public.order_items (order_id, kind, size_cm, gift_slug, product_id, quantity, unit_price, line_total,
                                file_path, personal_text, design, line_no)
select pg_temp.oid_of(v.code), v.kind, v.size_cm, v.slug, p.id, 1, 1, 1, v.path, v.text, v.design::jsonb, v.line_no
from (values
  ('MS-RETAIN0A', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000a1/print.jpg', null, null, 1),
  ('MS-RETAIN0A', 'gift', null, 'white-mug', 'GIFT-WHITE-MUG', 'pending/c0000000-0000-4000-8000-0000000000a1/render.jpg', null,
   '{"v": 1, "photos": [{"slot": 0, "path": "pending/c0000000-0000-4000-8000-0000000000a1/original.jpg"}]}', 2),
  ('MS-RETAIN0A', 'print', '13x18', null, 'PRINT-13X18', 'pending/c0000000-0000-4000-8000-0000000000a1/shared.jpg', null, null, 3),
  ('MS-RETAIN0B', 'gift', null, 'white-mug', 'GIFT-WHITE-MUG', null, 'Sara', null, 1),
  ('MS-RETAIN0C', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000c1/c.jpg', null, null, 1),
  ('MS-RETAIN0D', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000d1/d.jpg', null, null, 1),
  ('MS-RETAIN0E', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000e1/e.jpg', null, null, 1),
  ('MS-RETAIN0F', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000f1/f.jpg', null, null, 1),
  ('MS-RETAIN0H', 'print', '10x15', null, 'PRINT-10X15', 'pending/c0000000-0000-4000-8000-0000000000a1/shared.jpg', null, null, 1)
) as v(code, kind, size_cm, slug, sku, path, text, design, line_no)
join public.products p on p.sku = v.sku;

insert into storage.objects (bucket_id, name) values
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000a1/print.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000a1/render.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000a1/original.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000a1/shared.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000a1/stray.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c1/c.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000d1/d.jpg');

-- The due files of the fixture orders only (other orders on the shared DB are ignored).
create function pg_temp.due(p_days integer default 90) returns table (code text, path text) language sql as $$
  select f.code, f.path from public.retention_due_files(p_days, 500) f
  where f.code like 'MS-RETAIN0_' order by 1, 2
$$;

-- ── Permissions ───────────────────────────────────────────────────────────────
select ok(not has_function_privilege('anon', 'public.retention_due_files(integer, integer)', 'execute'),
  'anon may not list due files');
select ok(not has_function_privilege('authenticated', 'public.retention_due_files(integer, integer)', 'execute'),
  'staff may not list due files directly');
select ok(has_function_privilege('service_role', 'public.retention_due_files(integer, integer)', 'execute'),
  'service role may list due files');
select ok(not has_function_privilege('anon', 'public.mark_order_files_purged(uuid[], integer, jsonb)', 'execute'),
  'anon may not mark orders purged');
select ok(not has_function_privilege('authenticated', 'public.mark_order_files_purged(uuid[], integer, jsonb)', 'execute'),
  'staff may not mark orders purged directly');
select ok(has_function_privilege('service_role', 'public.mark_order_files_purged(uuid[], integer, jsonb)', 'execute'),
  'service role may mark orders purged');
select ok(not has_function_privilege('anon', 'public.order_final_status_at(uuid)', 'execute'),
  'anon may not call order_final_status_at');
select ok(has_column_privilege('authenticated', 'public.orders', 'files_purged_at', 'select'),
  'staff can read files_purged_at');

-- ── Final status time ─────────────────────────────────────────────────────────
select ok(abs(extract(epoch from public.order_final_status_at(pg_temp.oid_of('MS-RETAIN0A')) - (now() - interval '100 days'))) < 1,
  'final time = the latest event to the current status, not updated_at');
select ok(abs(extract(epoch from public.order_final_status_at(pg_temp.oid_of('MS-RETAIN0F')) - (now() - interval '100 days'))) < 1,
  'no status event: falls back to updated_at');
select is(public.order_final_status_at(pg_temp.oid_of('MS-RETAIN0D')), null, 'an active order has no final time');

-- ── Which orders and files qualify ────────────────────────────────────────────
select set_eq(
  $$select code, path from pg_temp.due()$$,
  $$values
    ('MS-RETAIN0A', 'pending/c0000000-0000-4000-8000-0000000000a1/original.jpg'),
    ('MS-RETAIN0A', 'pending/c0000000-0000-4000-8000-0000000000a1/print.jpg'),
    ('MS-RETAIN0A', 'pending/c0000000-0000-4000-8000-0000000000a1/render.jpg'),
    ('MS-RETAIN0A', 'pending/c0000000-0000-4000-8000-0000000000a1/stray.jpg'),
    ('MS-RETAIN0B', null),
    ('MS-RETAIN0F', 'pending/c0000000-0000-4000-8000-0000000000f1/f.jpg')$$,
  '90 days: A (lines, design original, stray upload), B (no files) and F qualify'
);
select ok(not exists (select 1 from pg_temp.due() where code = 'MS-RETAIN0C'), 'delivered 30 days ago: kept');
select ok(not exists (select 1 from pg_temp.due() where code = 'MS-RETAIN0D'), 'active order after 200 days: never listed');
select ok(not exists (select 1 from pg_temp.due() where code = 'MS-RETAIN0E'), 'already purged order: skipped');
select ok(not exists (select 1 from pg_temp.due() where path like '%/shared.jpg'), 'a file an active order also uses is kept');
select ok(not exists (select 1 from pg_temp.due() where code = 'MS-RETAIN0H'), 'the new order is never listed');
select ok(exists (select 1 from pg_temp.due(20) where code = 'MS-RETAIN0C'), 'RETENTION_DAYS 20: C qualifies too');
select ok(not exists (select 1 from pg_temp.due(20) where code in ('MS-RETAIN0D', 'MS-RETAIN0H')),
  'RETENTION_DAYS 20: active orders still never listed');
select throws_ok($$select * from public.retention_due_files(0, 10)$$, 'P0001', 'invalid_retention_days', 'days must be at least 1');
select is((select count(distinct f.order_id)::integer from public.retention_due_files(90, 1) f), 1, 'p_limit caps the orders per call');

-- ── mark_order_files_purged ───────────────────────────────────────────────────
select set_eq(
  $$select public.mark_order_files_purged(
      array[pg_temp.oid_of('MS-RETAIN0A'), pg_temp.oid_of('MS-RETAIN0B'), pg_temp.oid_of('MS-RETAIN0C'),
            pg_temp.oid_of('MS-RETAIN0D'), pg_temp.oid_of('MS-RETAIN0E'), pg_temp.oid_of('MS-RETAIN0H')],
      90, jsonb_build_object(pg_temp.oid_of('MS-RETAIN0A')::text, 4))$$,
  $$values (pg_temp.oid_of('MS-RETAIN0A')), (pg_temp.oid_of('MS-RETAIN0B'))$$,
  'marks only orders that are due and not purged'
);
select isnt((select files_purged_at from public.orders where code = 'MS-RETAIN0A'), null, 'A is marked purged');
select is((select files_purged_at from public.orders where code = 'MS-RETAIN0C'), null, 'C (too recent) is not marked');
select is((select files_purged_at from public.orders where code = 'MS-RETAIN0D'), null, 'D (active) is not marked');
select ok((select files_purged_at < now() - interval '19 days' from public.orders where code = 'MS-RETAIN0E'),
  'E keeps its first purge time');
select is(
  (select details from public.order_events where order_id = pg_temp.oid_of('MS-RETAIN0A') and action = 'files_purged'),
  '{"files": 4, "retention_days": 90}'::jsonb,
  'the purge is in the order history with its file count'
);
select is((select count(*)::integer from public.order_items where order_id = pg_temp.oid_of('MS-RETAIN0A')), 3,
  'the order lines are kept');
select ok(not exists (select 1 from pg_temp.due() where code in ('MS-RETAIN0A', 'MS-RETAIN0B')), 'purged orders leave the list');
select is(
  (select count(*)::integer from public.mark_order_files_purged(array[pg_temp.oid_of('MS-RETAIN0A')], 90)), 0,
  'a rerun marks nothing'
);
select is(
  (select count(*)::integer from public.order_events where order_id = pg_temp.oid_of('MS-RETAIN0A') and action = 'files_purged'), 1,
  'a rerun logs nothing'
);

select * from finish();
rollback;
