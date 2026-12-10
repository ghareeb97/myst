-- Online payments for website orders (PRD §5.5), first provider: Paymob (Accept) Unified Checkout.
--
-- An order is still created by submit_order exactly as before (this migration does not touch it).
-- Paying online is a separate step afterwards: myst's public payment route calls
-- start_order_payment (service role), creates a Paymob intention for the amount stored on the order,
-- and redirects the customer to Paymob. Paymob's server-to-server callback (verified with HMAC in
-- myst) calls record_payment_callback, which is idempotent and never trusts an amount it did not
-- expect. Pay at pickup and cash on delivery stay as they are: an order with no paid payment row
-- is paid the old way (orders.payment_method).
--
-- One row per attempt. Statuses:
--   starting  row created, the Paymob intention is being created
--   pending   intention created, waiting for Paymob's callback
--   paid      Paymob reported a successful, non-pending transaction for the expected amount
--   failed    declined, or the intention could not be created
--   review    money arrived but needs a person: wrong amount/currency, or the order was already paid
--   refunded  a paid transaction was later refunded or voided

create table public.order_payments (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references public.orders (id) on delete cascade,
  provider           text not null default 'paymob' check (provider in ('paymob')),
  attempt            integer not null check (attempt between 1 and 20),
  special_reference  text not null unique,
  amount             numeric(12, 2) not null check (amount > 0),
  currency           text not null default 'EGP' check (currency = 'EGP'),
  status             text not null default 'starting'
                     check (status in ('starting', 'pending', 'paid', 'failed', 'review', 'refunded')),
  intention_id       text null unique,
  provider_order_id  text null unique,
  client_secret      text null,
  expires_at         timestamptz null,
  transaction_id     text null,
  source_type        text null,
  source_sub_type    text null,
  source_pan         text null,
  error              text null,
  last_callback      jsonb null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  paid_at            timestamptz null,
  unique (order_id, attempt)
);

create index order_payments_order_idx on public.order_payments (order_id, created_at desc);
-- At most one paid attempt per order; a second successful payment lands in 'review' instead.
create unique index order_payments_one_paid_idx on public.order_payments (order_id) where status = 'paid';

-- Staff read everything except the client secret (it opens Paymob's checkout for that intention).
alter table public.order_payments enable row level security;
create policy "order_payments_read_staff" on public.order_payments
  for select to authenticated using ((select public.current_user_role()) is not null);
revoke all on public.order_payments from anon, authenticated;
grant select (
  id, order_id, provider, attempt, special_reference, amount, currency, status, intention_id, provider_order_id,
  expires_at, transaction_id, source_type, source_sub_type, source_pan, error, created_at, updated_at, paid_at
) on public.order_payments to authenticated;
grant all privileges on public.order_payments to service_role;

-- ── start_order_payment (service role: myst's public payment route) ───────────
-- Takes only the order code: the code is already the customer's key to the order (order_status_public).
-- The amount always comes from orders.total. A still-valid pending intention for the same amount is
-- reused, so refreshing or double-clicking never creates a pile of intentions at Paymob.
create or replace function public.start_order_payment(p_code text, p_provider text default 'paymob')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order   public.orders%rowtype;
  v_reuse   public.order_payments%rowtype;
  v_attempt integer;
  v_id      uuid;
  v_ref     text;
begin
  if p_provider is distinct from 'paymob' then
    raise exception 'unknown_provider';
  end if;

  select * into v_order from public.orders where code = upper(btrim(coalesce(p_code, ''))) for update;
  if v_order.id is null then
    raise exception 'order_not_found';
  end if;
  if v_order.status in ('cancelled', 'delivered') then
    raise exception 'order_closed';
  end if;
  if v_order.total <= 0 then
    raise exception 'nothing_to_pay';
  end if;
  if exists (
    select 1 from public.order_payments
    where order_id = v_order.id and status in ('paid', 'review')
  ) then
    raise exception 'already_paid';
  end if;

  select * into v_reuse
  from public.order_payments
  where order_id = v_order.id
    and provider = p_provider
    and status = 'pending'
    and client_secret is not null
    and amount = v_order.total
    and expires_at > now() + interval '10 minutes'
  order by attempt desc
  limit 1;

  if v_reuse.id is not null then
    return jsonb_build_object(
      'reuse', true,
      'payment_id', v_reuse.id,
      'client_secret', v_reuse.client_secret,
      'special_reference', v_reuse.special_reference,
      'code', v_order.code
    );
  end if;

  select coalesce(max(attempt), 0) + 1 into v_attempt from public.order_payments where order_id = v_order.id;
  if v_attempt > 20 then
    raise exception 'too_many_attempts';
  end if;

  v_ref := v_order.code || '-' || v_attempt;
  insert into public.order_payments (order_id, provider, attempt, special_reference, amount, currency, status)
  values (v_order.id, p_provider, v_attempt, v_ref, v_order.total, 'EGP', 'starting')
  returning id into v_id;

  insert into public.order_events (order_id, action, details)
  values (v_order.id, 'payment_started',
          jsonb_build_object('provider', p_provider, 'attempt', v_attempt, 'amount', v_order.total));

  return jsonb_build_object(
    'reuse', false,
    'payment_id', v_id,
    'special_reference', v_ref,
    'code', v_order.code,
    'amount', v_order.total,
    'amount_cents', (round(v_order.total * 100))::bigint,
    'currency', 'EGP',
    'customer_name', v_order.customer_name,
    'customer_phone', v_order.customer_phone,
    'delivery_method', v_order.delivery_method
  );
end;
$$;

-- The Paymob intention was created: keep its ids and the client secret (for reuse within its lifetime).
create or replace function public.attach_payment_intention(
  p_payment_id        uuid,
  p_intention_id      text,
  p_provider_order_id text,
  p_client_secret     text,
  p_expires_at        timestamptz
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.order_payments
  set status = 'pending',
      intention_id = p_intention_id,
      provider_order_id = p_provider_order_id,
      client_secret = p_client_secret,
      expires_at = p_expires_at,
      updated_at = now()
  where id = p_payment_id and status = 'starting';
  if not found then
    raise exception 'payment_not_found';
  end if;
end;
$$;

-- Creating the intention failed (network, bad keys, Paymob error): close the attempt.
create or replace function public.fail_payment_start(p_payment_id uuid, p_error text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.order_payments
  set status = 'failed', error = left(coalesce(p_error, 'start_failed'), 300), updated_at = now()
  where id = p_payment_id and status = 'starting';
end;
$$;

-- ── record_payment_callback (service role: the HMAC-verified Paymob webhook) ───
-- Idempotent: the same callback twice changes nothing; a paid attempt never goes back to failed or
-- pending; only a refund/void can move it on. Returns {result, status, code} for logging.
create or replace function public.record_payment_callback(
  p_special_reference text,
  p_provider_order_id text,
  p_transaction_id    text,
  p_amount_cents      bigint,
  p_currency          text,
  p_success           boolean,
  p_pending           boolean,
  p_refunded          boolean,
  p_voided            boolean,
  p_source_type       text,
  p_source_sub_type   text,
  p_source_pan        text,
  p_payload           jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pay    public.order_payments%rowtype;
  v_code   text;
  v_result text;
  v_status text;
  v_error  text;
begin
  if nullif(btrim(coalesce(p_special_reference, '')), '') is not null then
    select * into v_pay from public.order_payments where special_reference = btrim(p_special_reference) for update;
  end if;
  if v_pay.id is null and nullif(btrim(coalesce(p_provider_order_id, '')), '') is not null then
    select * into v_pay from public.order_payments where provider_order_id = btrim(p_provider_order_id) for update;
  end if;
  if v_pay.id is null then
    return jsonb_build_object('result', 'unknown_payment');
  end if;
  -- Both references given but pointing at different attempts: someone is replaying a mixed callback.
  if v_pay.provider_order_id is not null and nullif(btrim(coalesce(p_provider_order_id, '')), '') is not null
     and v_pay.provider_order_id <> btrim(p_provider_order_id) then
    return jsonb_build_object('result', 'reference_mismatch');
  end if;

  select code into v_code from public.orders where id = v_pay.order_id;
  v_status := v_pay.status;
  v_error := v_pay.error;

  if v_pay.status in ('paid', 'review', 'refunded') then
    if v_pay.status = 'paid' and (coalesce(p_refunded, false) or coalesce(p_voided, false)) then
      v_status := 'refunded';
      v_result := 'refunded';
    elsif p_transaction_id is not distinct from v_pay.transaction_id then
      v_result := 'duplicate';
    else
      v_result := 'ignored';
    end if;
  elsif coalesce(p_pending, false) then
    v_status := 'pending';
    v_result := 'pending';
  elsif coalesce(p_success, false) then
    if p_amount_cents is distinct from (round(v_pay.amount * 100))::bigint
       or upper(coalesce(p_currency, '')) <> v_pay.currency then
      v_status := 'review';
      v_error := 'amount_mismatch';
    elsif exists (
      select 1 from public.order_payments
      where order_id = v_pay.order_id and id <> v_pay.id and status in ('paid', 'review')
    ) then
      v_status := 'review';
      v_error := 'duplicate_payment';
    else
      v_status := 'paid';
      v_error := null;
    end if;
    v_result := v_status;
  else
    v_status := 'failed';
    v_error := 'declined';
    v_result := 'failed';
  end if;

  if v_result in ('duplicate', 'ignored') then
    return jsonb_build_object('result', v_result, 'status', v_pay.status, 'code', v_code);
  end if;

  update public.order_payments
  set status = v_status,
      error = v_error,
      transaction_id = coalesce(nullif(btrim(coalesce(p_transaction_id, '')), ''), transaction_id),
      provider_order_id = coalesce(provider_order_id, nullif(btrim(coalesce(p_provider_order_id, '')), '')),
      source_type = coalesce(left(p_source_type, 40), source_type),
      source_sub_type = coalesce(left(p_source_sub_type, 40), source_sub_type),
      source_pan = coalesce(left(p_source_pan, 40), source_pan),
      last_callback = p_payload,
      paid_at = case when v_status = 'paid' then now() else paid_at end,
      updated_at = now()
  where id = v_pay.id;

  if v_status is distinct from v_pay.status then
    insert into public.order_events (order_id, action, details)
    values (v_pay.order_id, 'payment_' || v_status,
            jsonb_build_object('provider', v_pay.provider, 'attempt', v_pay.attempt,
                               'amount', v_pay.amount, 'transaction_id', p_transaction_id, 'error', v_error));
  end if;

  return jsonb_build_object('result', v_result, 'status', v_status, 'code', v_code);
end;
$$;

-- ── order_payment_public (anon: the website's checkout and tracking page) ─────
-- What the customer may know: how they pay, the latest online attempt's state, and whether
-- paying online is still possible. No ids, references or secrets.
create or replace function public.order_payment_public(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'code', o.code,
    'method', o.payment_method,
    'total', o.total,
    'online', (
      select jsonb_build_object(
        'status', case when p.status = 'starting' then 'pending' else p.status end,
        'amount', p.amount,
        'paid_at', p.paid_at,
        'updated_at', p.updated_at
      )
      from public.order_payments p
      where p.order_id = o.id
      -- A settled attempt wins over a newer unfinished one.
      order by (p.status in ('paid', 'review', 'refunded')) desc, p.attempt desc
      limit 1
    ),
    'payable', o.status not in ('cancelled', 'delivered')
               and o.total > 0
               and not exists (select 1 from public.order_payments p
                               where p.order_id = o.id and p.status in ('paid', 'review'))
  )
  from public.orders o
  where o.code = upper(btrim(coalesce(p_code, '')));
$$;

-- ── Grants ────────────────────────────────────────────────────────────────────
revoke execute on function public.start_order_payment(text, text) from public, anon, authenticated;
grant execute on function public.start_order_payment(text, text) to service_role;
revoke execute on function public.attach_payment_intention(uuid, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.attach_payment_intention(uuid, text, text, text, timestamptz) to service_role;
revoke execute on function public.fail_payment_start(uuid, text) from public, anon, authenticated;
grant execute on function public.fail_payment_start(uuid, text) to service_role;
revoke execute on function public.record_payment_callback(text, text, text, bigint, text, boolean, boolean, boolean, boolean, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_payment_callback(text, text, text, bigint, text, boolean, boolean, boolean, boolean, text, text, text, jsonb) to service_role;
revoke execute on function public.order_payment_public(text) from public;
grant execute on function public.order_payment_public(text) to anon, authenticated, service_role;
