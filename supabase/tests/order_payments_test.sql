-- pgTAP tests for online payments (20261210200000_order_payments.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/order_payments_test.sql

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(37);

-- ── Fixtures (as postgres): orders inserted directly, submit_order is not under test here ──
insert into public.orders (code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total, status)
values
  ('MS-PAYTEST1', 'b0000000-0000-4000-8000-0000000000a1', 'Mona', '01001234567', 'pickup', 'pay_at_pickup', 150.50, 'new'),
  ('MS-PAYTEST2', 'b0000000-0000-4000-8000-0000000000a2', 'Sara', '01001234568', 'delivery', 'cash_on_delivery', 200, 'new'),
  ('MS-PAYTEST3', 'b0000000-0000-4000-8000-0000000000a3', 'Omar', '01001234569', 'pickup', 'pay_at_pickup', 80, 'cancelled'),
  ('MS-PAYTEST4', 'b0000000-0000-4000-8000-0000000000a4', 'Hala', '01001234560', 'pickup', 'pay_at_pickup', 0, 'new');

-- Shorthand for a Paymob callback as the webhook passes it on.
create function pg_temp.cb(p_ref text, p_porder text, p_txn text, p_cents bigint, p_success boolean,
                           p_pending boolean default false, p_refunded boolean default false, p_currency text default 'EGP')
returns jsonb language sql as $$
  select public.record_payment_callback(p_ref, p_porder, p_txn, p_cents, p_currency, p_success, p_pending,
                                        p_refunded, false, 'card', 'MasterCard', '2346', '{"test": true}'::jsonb)
$$;
create function pg_temp.pay_status(p_ref text) returns text language sql as $$
  select status from public.order_payments where special_reference = p_ref
$$;

-- ── Permissions ───────────────────────────────────────────────────────────────
select ok(has_function_privilege('anon', 'public.order_payment_public(text)', 'execute'), 'anon may read payment status');
select ok(not has_function_privilege('anon', 'public.start_order_payment(text, text)', 'execute'), 'anon may not start a payment');
select ok(not has_function_privilege('authenticated', 'public.start_order_payment(text, text)', 'execute'), 'staff may not start a payment directly');
select ok(not has_function_privilege('anon',
  'public.record_payment_callback(text, text, text, bigint, text, boolean, boolean, boolean, boolean, text, text, text, jsonb)', 'execute'),
  'anon may not record a callback');
select ok(not has_function_privilege('authenticated',
  'public.record_payment_callback(text, text, text, bigint, text, boolean, boolean, boolean, boolean, text, text, text, jsonb)', 'execute'),
  'staff may not record a callback');
select ok(not has_function_privilege('anon', 'public.attach_payment_intention(uuid, text, text, text, timestamptz)', 'execute'),
  'anon may not attach an intention');
select ok(not has_function_privilege('anon', 'public.fail_payment_start(uuid, text)', 'execute'), 'anon may not fail a payment');
select ok(not has_table_privilege('anon', 'public.order_payments', 'select'), 'anon cannot read order_payments');
select ok(not has_column_privilege('authenticated', 'public.order_payments', 'client_secret', 'select'),
  'staff cannot read the client secret');
select ok(has_column_privilege('authenticated', 'public.order_payments', 'transaction_id', 'select'),
  'staff can read the provider reference');
select ok(not has_table_privilege('authenticated', 'public.order_payments', 'update'), 'staff cannot write order_payments');

-- ── start_order_payment ───────────────────────────────────────────────────────
select is((public.start_order_payment(' ms-paytest1 ') ->> 'amount_cents')::bigint, 15050::bigint,
  'start: amount comes from the order total, in piastres');
select is(pg_temp.pay_status('MS-PAYTEST1-1'), 'starting', 'start: attempt 1 is starting');
select throws_ok($$select public.start_order_payment('MS-NOPE0000')$$, 'P0001', 'order_not_found', 'start: unknown code');
select throws_ok($$select public.start_order_payment('MS-PAYTEST3')$$, 'P0001', 'order_closed', 'start: cancelled order');
select throws_ok($$select public.start_order_payment('MS-PAYTEST4')$$, 'P0001', 'nothing_to_pay', 'start: zero total');
select throws_ok($$select public.start_order_payment('MS-PAYTEST1', 'kashier')$$, 'P0001', 'unknown_provider', 'start: unknown provider');

-- The intention could not be created: the attempt closes, and the next start makes attempt 2.
select lives_ok($$select public.fail_payment_start((select id from public.order_payments where special_reference = 'MS-PAYTEST1-1'), 'http_500')$$,
  'fail_payment_start runs');
select is(pg_temp.pay_status('MS-PAYTEST1-1'), 'failed', 'a failed start is failed');
select is(public.start_order_payment('MS-PAYTEST1') ->> 'special_reference', 'MS-PAYTEST1-2', 'start again: attempt 2');
select lives_ok($$select public.attach_payment_intention(
    (select id from public.order_payments where special_reference = 'MS-PAYTEST1-2'),
    'pi_test_1', '9001', 'egy_csk_test_1', now() + interval '1 hour')$$, 'attach the intention');
select is(public.start_order_payment('MS-PAYTEST1') ->> 'client_secret', 'egy_csk_test_1',
  'start while an intention is still valid reuses it');
select is((select count(*)::int from public.order_payments p join public.orders o on o.id = p.order_id where o.code = 'MS-PAYTEST1'),
  2, 'reuse creates no new attempt');

-- ── record_payment_callback ───────────────────────────────────────────────────
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't1', 15050, false) ->> 'result', 'failed', 'callback: declined → failed');
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't2', 15050, true, true) ->> 'result', 'pending', 'callback: pending stays pending');
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't3', 15050, true) ->> 'result', 'paid', 'callback: success after a decline → paid');
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't3', 15050, true) ->> 'result', 'duplicate', 'callback: same transaction again is a no-op');
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't4', 15050, false) ->> 'status', 'paid', 'callback: a later decline never unpays');
select is((select count(*)::int from public.order_events e join public.orders o on o.id = e.order_id
           where o.code = 'MS-PAYTEST1' and e.action = 'payment_paid'), 1, 'one payment_paid event');
select throws_ok($$select public.start_order_payment('MS-PAYTEST1')$$, 'P0001', 'already_paid', 'start: a paid order cannot be paid again');
select is(pg_temp.cb('MS-PAYTEST1-2', '9001', 't3', 15050, true, false, true) ->> 'status', 'refunded', 'callback: refund of a paid attempt');

-- Wrong amount or currency never marks paid; unknown references change nothing.
select public.start_order_payment('MS-PAYTEST2');
select is(pg_temp.cb('MS-PAYTEST2-1', null, 'x1', 100, true) ->> 'status', 'review', 'callback: wrong amount → review');
select throws_ok($$select public.start_order_payment('MS-PAYTEST2')$$, 'P0001', 'already_paid', 'start: money under review blocks a new attempt');
select is(pg_temp.cb('NOPE-1', '424242', 'x2', 20000, true) ->> 'result', 'unknown_payment', 'callback: unknown reference');

-- ── order_payment_public (as anon) ────────────────────────────────────────────
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
select is(public.order_payment_public('ms-paytest2') -> 'online' ->> 'status', 'review', 'public: shows review');
select is((public.order_payment_public('MS-PAYTEST2') ->> 'payable')::boolean, false, 'public: review is not payable again');
select is(public.order_payment_public('MS-PAYTEST1') -> 'online' ->> 'status', 'refunded', 'public: settled attempt wins');
reset role;

select * from finish();
rollback;
