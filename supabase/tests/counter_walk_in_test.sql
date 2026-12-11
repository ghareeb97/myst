-- pgTAP tests for QR at the counter (20261211300000_counter_walk_in.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/counter_walk_in_test.sql
-- (or `npx supabase test db`).

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(36);

-- ── Fixtures (as postgres) ────────────────────────────────────────────────────
-- C1 = walk-in, C2 = walk-in that asked for delivery, C3 = normal order (old 8-argument call),
-- C4 = walk-in retried, C5 = error cases (every call there must fail), C6 = normal delivery order.
insert into storage.objects (bucket_id, name) values
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c1/a.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c1/b.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c2/a.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c3/a.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c4/a.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c5/a.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c5/g.jpg'),
  ('order-uploads', 'pending/c0000000-0000-4000-8000-0000000000c6/a.jpg');

create function pg_temp.walkin(p_folder text, p_method text default 'pickup', p_address text default null) returns jsonb
language sql as $$
  select public.submit_order(('c0000000-0000-4000-8000-0000000000' || p_folder)::uuid, 'Walk In', '01001234567',
    p_method, 'Smouha', p_address, null,
    jsonb_build_array(jsonb_build_object('path', 'pending/c0000000-0000-4000-8000-0000000000' || p_folder || '/a.jpg',
                                         'file_name', 'a.jpg', 'size_cm', '10x15', 'quantity', 2)),
    true)
$$;
create function pg_temp.try_walkin(p_items jsonb) returns jsonb language sql as $$
  select public.submit_order('c0000000-0000-4000-8000-0000000000c5', 'Sara', '01001234567', 'pickup', null, null, null,
    p_items, true)
$$;
grant execute on function pg_temp.walkin(text, text, text) to anon;
grant execute on function pg_temp.try_walkin(jsonb) to anon;

-- ── anon (the public website) ─────────────────────────────────────────────────
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';

-- Walk-in C1: two photos, 3 copies of 10x15 at 25 = 75.
create temp table r1 on commit drop as
select public.submit_order('c0000000-0000-4000-8000-0000000000c1', 'Mona', '01001234567', 'pickup', null, null, null,
  $$[{"path": "pending/c0000000-0000-4000-8000-0000000000c1/a.jpg", "file_name": "a.jpg", "size_cm": "10x15", "quantity": 2},
     {"path": "pending/c0000000-0000-4000-8000-0000000000c1/b.jpg", "file_name": "b.jpg", "size_cm": "10x15", "quantity": 1}]$$::jsonb,
  true) as r;

select matches((select r ->> 'counter_code' from r1), '^[0-9]{3}$', 'anon: a walk-in gets a 3-digit counter code');
select is((select (r ->> 'total')::numeric from r1), 75::numeric, 'anon: a walk-in is priced like any print order');
select is((select r ->> 'existing' from r1), 'false', 'anon: a new walk-in is not "existing"');

select is(
  (public.order_status_public((select r ->> 'code' from r1)) ->> 'counter_code'),
  (select r ->> 'counter_code' from r1),
  'anon: the tracking data shows today''s counter code'
);
select is(
  (public.order_status_public((select r ->> 'code' from r1)) ->> 'walk_in'),
  'true',
  'anon: the tracking data says it is a walk-in'
);

-- Walk-in C2 asked for delivery with an address: forced to pickup.
create temp table r2 on commit drop as select pg_temp.walkin('c2', 'delivery', '12 Fouad St, Alexandria') as r;
select is(
  (public.order_status_public((select r ->> 'code' from r2)) ->> 'delivery_method'),
  'pickup',
  'anon: a walk-in that chose delivery is still pickup'
);
select isnt((select r ->> 'counter_code' from r2), (select r ->> 'counter_code' from r1), 'anon: two walk-ins get different codes');

-- A walk-in is retried after a lost response: same order and same code.
create temp table r4 on commit drop as select pg_temp.walkin('c4') as r;
select is((pg_temp.walkin('c4') ->> 'counter_code'), (select r ->> 'counter_code' from r4), 'anon: a retried walk-in returns the same code');
select is((pg_temp.walkin('c4') ->> 'existing'), 'true', 'anon: a retried walk-in is "existing"');

-- Walk-ins are prints only (checked before anything else about the gift or box).
select throws_ok($$select pg_temp.try_walkin('[
    {"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1},
    {"kind": "gift", "slug": "magic-mug", "quantity": 1, "path": "pending/c0000000-0000-4000-8000-0000000000c5/g.jpg"}
  ]')$$, 'P0001', 'walkin_prints_only', 'a walk-in with a gift line');
select throws_ok($$select pg_temp.try_walkin('[
    {"kind": "box", "size": "M", "occasion": "birthday",
     "items": [{"slug": "coaster", "path": "pending/c0000000-0000-4000-8000-0000000000c5/g.jpg"}]}
  ]')$$, 'P0001', 'walkin_prints_only', 'a walk-in with a gift box');
-- The other rules still apply to walk-ins.
select throws_ok($$select pg_temp.try_walkin('[]')$$, 'P0001', 'invalid_items', 'a walk-in with no lines');
select throws_ok($$select pg_temp.try_walkin('[
    {"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1},
    {"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1}
  ]')$$, 'P0001', 'duplicate_file', 'a walk-in with the same photo and size twice');
select throws_ok($$select pg_temp.try_walkin('[
    {"path": "pending/c0000000-0000-4000-8000-0000000000c5/missing.jpg", "size_cm": "10x15", "quantity": 1}
  ]')$$, 'P0001', 'missing_file', 'a walk-in with a photo that was never uploaded');
select throws_ok($$select public.submit_order('c0000000-0000-4000-8000-0000000000c5', 'S', '01001234567', 'pickup', null, null, null,
    '[{"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1}]', true)$$,
  'P0001', 'invalid_name', 'a walk-in still needs a name');
select throws_ok($$select public.submit_order('c0000000-0000-4000-8000-0000000000c5', 'Sara', '123', 'pickup', null, null, null,
    '[{"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1}]', true)$$,
  'P0001', 'invalid_phone', 'a walk-in still needs a valid phone');

-- Old orders and old callers: the 8-argument call is a normal order without a code.
create temp table r3 on commit drop as
select public.submit_order('c0000000-0000-4000-8000-0000000000c3', 'Old Caller', '01001234567', 'pickup', null, null, null,
  '[{"path": "pending/c0000000-0000-4000-8000-0000000000c3/a.jpg", "file_name": "a.jpg", "size_cm": "10x15", "quantity": 1}]'::jsonb) as r;
select is((select r ->> 'total' from r3)::numeric, 25::numeric, 'anon: the 8-argument call still places an order');
select ok((select (r -> 'counter_code') = 'null'::jsonb from r3), 'anon: a normal order has no counter code');
select is((public.order_status_public((select r ->> 'code' from r3)) ->> 'walk_in'), 'false', 'anon: a normal order is not a walk-in');
select ok((public.order_status_public((select r ->> 'code' from r3)) -> 'counter_code') = 'null'::jsonb, 'anon: a normal order shows no counter code');
-- Delivery without a walk-in still needs an address, and p_walkin = false behaves like leaving it out.
select throws_ok($$select public.submit_order('c0000000-0000-4000-8000-0000000000c5', 'Sara', '01001234567', 'delivery', null, null, null,
    '[{"path": "pending/c0000000-0000-4000-8000-0000000000c5/a.jpg", "size_cm": "10x15", "quantity": 1}]', false)$$,
  'P0001', 'address_required', 'a normal delivery order still needs an address');
select is(
  (public.submit_order('c0000000-0000-4000-8000-0000000000c6', 'Hala', '01001234567', 'delivery', 'Smouha', '12 Fouad St, Alex', null,
    '[{"path": "pending/c0000000-0000-4000-8000-0000000000c6/a.jpg", "file_name": "a.jpg", "size_cm": "10x15", "quantity": 1}]', false)
   ->> 'counter_code'),
  null,
  'anon: a normal delivery order works and has no code'
);

-- Internal helpers are not callable from the website.
select throws_ok($$select public.next_counter_code(current_date)$$, '42501', null, 'anon: cannot call next_counter_code');
select throws_ok($$select public.studio_today()$$, '42501', null, 'anon: cannot call studio_today');
select throws_ok($$select walk_in from public.orders$$, '42501', null, 'anon: still cannot read orders');

reset role;

-- ── Stored rows (as postgres) ─────────────────────────────────────────────────
select results_eq(
  $$select walk_in, delivery_method, payment_method, counter_day = public.studio_today(), area, address
    from public.orders where code = (select r ->> 'code' from r2)$$,
  $$values (true, 'pickup'::text, 'pay_at_pickup'::text, true, null::text, null::text)$$,
  'the forced-pickup walk-in is stored as pickup on today''s date, without area or address'
);
select results_eq(
  $$select walk_in, counter_code, counter_day from public.orders where code = (select r ->> 'code' from r3)$$,
  $$values (false, null::text, null::date)$$,
  'a normal order has no walk-in fields'
);
select is(
  (select details ->> 'counter_code' from public.order_events e join public.orders o on o.id = e.order_id
   where o.code = (select r ->> 'code' from r1) and e.action = 'created'),
  (select r ->> 'counter_code' from r1),
  'the created event records the counter code'
);

-- Codes are unique per studio day: the database refuses a second one ...
select throws_ok(
  $$insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                               walk_in, counter_code, counter_day)
    values ('MS-TESTDUP1', gen_random_uuid(), 'X', '01001234567', 'pickup', 'pay_at_pickup', 0,
            true, (select r ->> 'counter_code' from r1), public.studio_today())$$,
  '23505', null, 'the same counter code twice on one day is refused'
);
-- ... but the same code may come back on another day.
select lives_ok(
  $$insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                               walk_in, counter_code, counter_day)
    values ('MS-TESTDUP2', gen_random_uuid(), 'X', '01001234567', 'pickup', 'pay_at_pickup', 0,
            true, (select r ->> 'counter_code' from r1), public.studio_today() - 1)$$,
  'the same counter code on another day is fine'
);
select throws_ok(
  $$insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, address, payment_method, total,
                               walk_in, counter_code, counter_day)
    values ('MS-TESTDEL1', gen_random_uuid(), 'X', '01001234567', 'delivery', 'Somewhere 1', 'cash_on_delivery', 0,
            true, '777', date '2001-01-02')$$,
  '23514', null, 'a walk-in can''t be a delivery order'
);
select throws_ok(
  $$insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total, counter_code)
    values ('MS-TESTDEL2', gen_random_uuid(), 'X', '01001234567', 'pickup', 'pay_at_pickup', 0, '777')$$,
  '23514', null, 'a normal order can''t carry a counter code'
);
select throws_ok(
  $$insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                               walk_in, counter_code, counter_day)
    values ('MS-TESTNUL1', gen_random_uuid(), 'X', '01001234567', 'pickup', 'pay_at_pickup', 0, true, null, date '2001-01-03')$$,
  '23514', null, 'a walk-in must have a counter code'
);

-- On a day with every 3-digit code but 555 taken, the next code is 555; then codes get a 4th digit.
insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                           walk_in, counter_code, counter_day)
select 'MS-FILL' || c, gen_random_uuid(), 'Fill', '01001234567', 'pickup', 'pay_at_pickup', 0, true, c::text, date '2001-01-01'
from generate_series(100, 999) c where c <> 555;
select is(public.next_counter_code(date '2001-01-01'), '555', 'the last free 3-digit code of the day is used');
insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total,
                           walk_in, counter_code, counter_day)
values ('MS-FILL555', gen_random_uuid(), 'Fill', '01001234567', 'pickup', 'pay_at_pickup', 0, true, '555', date '2001-01-01');
select matches(public.next_counter_code(date '2001-01-01'), '^[0-9]{4}$', 'after 900 codes in a day, codes have 4 digits');

-- Yesterday's code is not shown on the tracking page any more (it may be someone else's today).
update public.orders set counter_day = counter_day - 1 where code = (select r ->> 'code' from r2);
select ok((public.order_status_public((select r ->> 'code' from r2)) -> 'counter_code') = 'null'::jsonb,
   'a walk-in from an earlier day shows no counter code');

select * from finish();
rollback;
