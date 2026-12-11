-- pgTAP tests for real WhatsApp sending (20261210300000_whatsapp_sending.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/whatsapp_sending_test.sql
-- Covers consent, the claim / record / retry cycle, the "never send twice" rules, webhook statuses and grants.

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(57);

-- ── Fixtures (as postgres) ────────────────────────────────────────────────────
insert into auth.users (id, email) values ('c0000000-0000-4000-8000-0000000000aa', 'wa-test-staff@myst.local');
insert into public.profiles (id, full_name, role, is_active)
values ('c0000000-0000-4000-8000-0000000000aa', 'WA Test', 'sales', true)
on conflict (id) do update set is_active = true;
insert into auth.users (id, email) values ('c0000000-0000-4000-8000-0000000000bb', 'wa-test-gone@myst.local');
insert into public.profiles (id, full_name, role, is_active)
values ('c0000000-0000-4000-8000-0000000000bb', 'WA Gone', 'sales', false);

-- O1 agreed to WhatsApp, O2 not asked, O3 agreed but placed 3 days ago, O4 agreed and already in progress.
insert into public.orders (id, code, upload_id, customer_name, customer_phone, delivery_method, payment_method, total, whatsapp_opt_in, status, created_at)
values
  ('d0000000-0000-4000-8000-000000000001', 'MS-WATEST01', gen_random_uuid(), 'Mona', '01012345678', 'pickup', 'pay_at_pickup', 100, true, 'new', now()),
  ('d0000000-0000-4000-8000-000000000002', 'MS-WATEST02', gen_random_uuid(), 'Sara', '01012345679', 'pickup', 'pay_at_pickup', 100, null, 'new', now()),
  ('d0000000-0000-4000-8000-000000000003', 'MS-WATEST03', gen_random_uuid(), 'Ali',  '01012345670', 'pickup', 'pay_at_pickup', 100, true, 'new', now() - interval '3 days'),
  ('d0000000-0000-4000-8000-000000000004', 'MS-WATEST04', gen_random_uuid(), 'Omar', '01012345671', 'delivery', 'cash_on_delivery', 100, true, 'in_progress', now());

-- Only this test's rows: the shared database may hold other pending messages.
create function pg_temp.mine() returns uuid[] language sql as $$
  select coalesce(array_agg(id), '{}') from public.whatsapp_outbox where order_id::text like 'd0000000-%'
$$;

create function pg_temp.add_msg(p_order uuid, p_event text) returns uuid language sql as $$
  insert into public.whatsapp_outbox (order_id, event, to_phone, template, params, body)
  values (p_order, p_event, '201012345678', 'order_' || p_event, '["Mona"]', 'body')
  returning id
$$;

-- ── Schema ───────────────────────────────────────────────────────────────────
select has_column('public', 'orders', 'whatsapp_opt_in', 'orders.whatsapp_opt_in exists');
select col_is_null('public', 'orders', 'whatsapp_opt_in', 'opt-in starts as "not asked"');
select has_column('public', 'whatsapp_outbox', 'next_attempt_at', 'outbox has next_attempt_at');
select has_column('public', 'whatsapp_outbox', 'claim_token', 'outbox has claim_token');
select has_column('public', 'whatsapp_outbox', 'button_params', 'outbox has button_params');
select lives_ok($$select pg_temp.add_msg('d0000000-0000-4000-8000-000000000001', 'new')$$, 'event "new" is allowed');
select throws_ok(
  $$update public.whatsapp_outbox set status = 'bogus' where id = any (pg_temp.mine())$$,
  '23514', null, 'unknown status is rejected');

-- ── Received-message candidates ──────────────────────────────────────────────
delete from public.whatsapp_outbox where id = any (pg_temp.mine());
select ok(
  'd0000000-0000-4000-8000-000000000001' = any (array(select public.whatsapp_orders_needing_received_message(100))),
  'new order that agreed needs a received message');
select ok(
  not ('d0000000-0000-4000-8000-000000000002' = any (array(select public.whatsapp_orders_needing_received_message(100)))),
  'order without consent is not listed');
select ok(
  not ('d0000000-0000-4000-8000-000000000003' = any (array(select public.whatsapp_orders_needing_received_message(100)))),
  'order older than 2 days is not listed');
select ok(
  not ('d0000000-0000-4000-8000-000000000004' = any (array(select public.whatsapp_orders_needing_received_message(100)))),
  'order already in progress is not listed');
select pg_temp.add_msg('d0000000-0000-4000-8000-000000000001', 'new');
select ok(
  not ('d0000000-0000-4000-8000-000000000001' = any (array(select public.whatsapp_orders_needing_received_message(100)))),
  'order with a received message already is not listed again');

-- ── Claim ────────────────────────────────────────────────────────────────────
create temp table m1 as select id from public.whatsapp_outbox where order_id = 'd0000000-0000-4000-8000-000000000001' and event = 'new';
create temp table m2 as select pg_temp.add_msg('d0000000-0000-4000-8000-000000000002', 'in_progress') as id;

create temp table claim1 as select * from public.whatsapp_claim_outbox(10, pg_temp.mine());
select is((select count(*)::int from claim1), 1, 'claim returns only the message whose customer agreed');
select is((select id from claim1), (select id from m1), 'the claimed row is O1''s');
select is((select status from claim1), 'sending', 'claimed row is sending');
select is((select attempts from claim1), 1, 'claim counts the attempt');
select isnt((select claim_token from claim1), null, 'claim sets a token');
select is((select status from public.whatsapp_outbox where id = (select id from m2)), 'skipped', 'message without consent is skipped');
select is((select error from public.whatsapp_outbox where id = (select id from m2)), 'Customer has not agreed to WhatsApp messages.', 'skip says why');
select is((select count(*)::int from public.whatsapp_claim_outbox(10, pg_temp.mine())), 0, 'a claimed row is not claimed again');

-- ── Record attempt ───────────────────────────────────────────────────────────
select is(public.whatsapp_record_attempt((select id from m1), gen_random_uuid(), 'sent', 'meta', 'wamid.X'), null, 'wrong claim token is ignored');
select is((select status from public.whatsapp_outbox where id = (select id from m1)), 'sending', 'row untouched by a wrong token');

select is(public.whatsapp_record_attempt((select id from m1), (select claim_token from claim1), 'retry', 'meta', null, 'rate limit', 3), 'pending', 'temporary error goes back to pending');
select ok((select next_attempt_at > now() from public.whatsapp_outbox where id = (select id from m1)), 'retry waits (backoff)');
select is((select error from public.whatsapp_outbox where id = (select id from m1)), 'rate limit', 'retry keeps the error for staff');
select is(public.whatsapp_record_attempt((select id from m1), (select claim_token from claim1), 'sent', 'meta', 'wamid.X'), null, 'old token cannot report again');
select is((select count(*)::int from public.whatsapp_claim_outbox(10, pg_temp.mine())), 0, 'not claimed before its retry time');

-- Make it due, claim, and fail twice more: the 3rd try gives up.
update public.whatsapp_outbox set next_attempt_at = now() - interval '1 second' where id = (select id from m1);
create temp table claim2 as select * from public.whatsapp_claim_outbox(10, pg_temp.mine());
select is((select attempts from claim2), 2, 'second claim counts the second try');
select public.whatsapp_record_attempt((select id from m1), (select claim_token from claim2), 'retry', 'meta', null, 'rate limit', 3);
update public.whatsapp_outbox set next_attempt_at = now() - interval '1 second' where id = (select id from m1);
create temp table claim3 as select * from public.whatsapp_claim_outbox(10, pg_temp.mine());
select is(public.whatsapp_record_attempt((select id from m1), (select claim_token from claim3), 'retry', 'meta', null, 'rate limit', 3), 'failed', 'gives up after max tries');
select is((select error from public.whatsapp_outbox where id = (select id from m1)), 'Gave up after 3 tries. Last error: rate limit', 'give-up reason is visible');
select isnt((select failed_at from public.whatsapp_outbox where id = (select id from m1)), null, 'failed_at is set');

-- Success path.
create temp table m3 as select pg_temp.add_msg('d0000000-0000-4000-8000-000000000004', 'in_progress') as id;
create temp table claim4 as select * from public.whatsapp_claim_outbox(10, array[(select id from m3)]);
select is(public.whatsapp_record_attempt((select id from m3), (select claim_token from claim4), 'sent', 'meta', 'wamid.OK'), 'sent', 'sent is recorded');
select is((select provider_message_id from public.whatsapp_outbox where id = (select id from m3)), 'wamid.OK', 'provider message id stored');
select isnt((select sent_at from public.whatsapp_outbox where id = (select id from m3)), null, 'sent_at set');
select is((select claim_token from public.whatsapp_outbox where id = (select id from m3)), null, 'token cleared after the result');

-- Permanent failure.
create temp table m4 as select pg_temp.add_msg('d0000000-0000-4000-8000-000000000004', 'ready') as id;
create temp table claim5 as select * from public.whatsapp_claim_outbox(10, array[(select id from m4)]);
select is(public.whatsapp_record_attempt((select id from m4), (select claim_token from claim5), 'failed', 'meta', null, 'Template not approved'), 'failed', 'permanent error fails at once');
select throws_ok(
  $$select public.whatsapp_record_attempt(gen_random_uuid(), gen_random_uuid(), 'maybe')$$,
  'P0001', 'Unknown outcome maybe.', 'unknown outcome is rejected');

-- ── A sender that died mid-send is never retried ─────────────────────────────
create temp table m5 as select pg_temp.add_msg('d0000000-0000-4000-8000-000000000004', 'delivered') as id;
create temp table claim6 as select * from public.whatsapp_claim_outbox(10, array[(select id from m5)]);
update public.whatsapp_outbox set claimed_at = now() - interval '10 minutes' where id = (select id from m5);
select is((select count(*)::int from public.whatsapp_claim_outbox(10, pg_temp.mine())), 0, 'stuck sending row is not claimed');
select is((select status from public.whatsapp_outbox where id = (select id from m5)), 'failed', 'stuck sending row is marked failed');
select matches((select error from public.whatsapp_outbox where id = (select id from m5)), 'may or may not', 'stuck row tells staff to check first');
select is(public.whatsapp_record_attempt((select id from m5), (select claim_token from claim6), 'sent', 'meta', 'wamid.LATE'), null, 'a late report after expiry is ignored');

-- ── Webhook statuses ─────────────────────────────────────────────────────────
select is(public.whatsapp_apply_status('wamid.NOPE', 'delivered'), null, 'unknown message id: no row');
select is(public.whatsapp_apply_status('wamid.OK', 'read', now()), 'read', 'read before delivered moves to read');
select isnt((select delivered_at from public.whatsapp_outbox where id = (select id from m3)), null, 'read also fills delivered_at');
select is(public.whatsapp_apply_status('wamid.OK', 'delivered', now()), 'read', 'late delivered does not move read back');
select is(public.whatsapp_apply_status('wamid.OK', 'failed', now(), 'late'), 'read', 'failed after read is ignored');
select throws_ok($$select public.whatsapp_apply_status('wamid.OK', 'played')$$, 'P0001', 'Unknown status played.', 'unknown status rejected');

update public.whatsapp_outbox set provider_message_id = 'wamid.F', status = 'sent' where id = (select id from m4);
select is(public.whatsapp_apply_status('wamid.F', 'failed', now(), 'Unable to deliver message'), 'failed', 'failed after sent marks failed');
select is((select error from public.whatsapp_outbox where id = (select id from m4)), 'Unable to deliver message', 'delivery failure reason stored');

-- ── Consent RPC ──────────────────────────────────────────────────────────────
create temp table m6 as select pg_temp.add_msg('d0000000-0000-4000-8000-000000000001', 'cancelled') as id;
select throws_ok(
  $$select public.set_order_whatsapp_opt_in('d0000000-0000-4000-8000-000000000001', false, 'c0000000-0000-4000-8000-0000000000bb')$$,
  'P0001', 'Invalid or inactive profile.', 'inactive staff cannot change consent');
select is(public.set_order_whatsapp_opt_in('d0000000-0000-4000-8000-000000000001', false, 'c0000000-0000-4000-8000-0000000000aa'), false, 'staff can record "no"');
select is((select status from public.whatsapp_outbox where id = (select id from m6)), 'skipped', 'saying no skips what is still pending');
select is(
  (select details from public.order_events where order_id = 'd0000000-0000-4000-8000-000000000001' and action = 'whatsapp_opt_in' order by id desc limit 1),
  '{"from": true, "to": false}'::jsonb, 'consent change is logged in the order history');

-- ── Grants ───────────────────────────────────────────────────────────────────
select ok(not has_function_privilege('anon', 'public.whatsapp_claim_outbox(integer, uuid[], interval)', 'execute'), 'anon cannot claim');
select ok(not has_function_privilege('authenticated', 'public.whatsapp_apply_status(text, text, timestamptz, text)', 'execute'), 'staff sessions cannot apply statuses');
select ok(not has_function_privilege('authenticated', 'public.set_order_whatsapp_opt_in(uuid, boolean, uuid)', 'execute'), 'staff sessions go through the API for consent');
select ok(has_function_privilege('service_role', 'public.whatsapp_record_attempt(uuid, uuid, text, text, text, text, integer)', 'execute'), 'service role can record attempts');

select * from finish();
rollback;
