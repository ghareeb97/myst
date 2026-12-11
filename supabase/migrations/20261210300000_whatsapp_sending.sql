-- Real WhatsApp sending for the status outbox (mystudio-web PRD §5.6). Builds on 20261123100000_whatsapp_outbox.sql.
--
-- 1. Consent: orders.whatsapp_opt_in records whether the customer agreed to WhatsApp updates. Nothing records
--    it today, so it starts null ("not asked") and only `true` lets the server message the customer. Staff
--    set it from the order page (set_order_whatsapp_opt_in); the website can set it at checkout later.
-- 2. Outbox lifecycle: pending (queued) -> sending (claimed by one sender) -> sent -> delivered -> read,
--    or failed (with the reason), logged (log-only provider) or skipped (no consent). A 'new' event is added
--    for the "we got your order" message.
-- 3. Service-role RPCs the sender and the webhook use, so that a message is claimed by exactly one sender,
--    sent at most once, retried with backoff on temporary errors and given up after N tries.
--
-- Staff keep read-only access to the outbox; every write stays service-role only.

-- ── 1. Consent ────────────────────────────────────────────────────────────────
alter table public.orders add column if not exists whatsapp_opt_in boolean;

comment on column public.orders.whatsapp_opt_in is
  'Customer agreed to WhatsApp order updates: true = yes, false = said no, null = not asked. Only true allows automatic messages.';

create or replace function public.set_order_whatsapp_opt_in(
  p_order_id uuid,
  p_opt_in   boolean,
  p_actor_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old boolean;
begin
  if not exists (select 1 from public.profiles where id = p_actor_id and is_active) then
    raise exception 'Invalid or inactive profile.';
  end if;

  select whatsapp_opt_in into v_old from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'Order not found.';
  end if;
  if v_old is not distinct from p_opt_in then
    return p_opt_in;
  end if;

  update public.orders set whatsapp_opt_in = p_opt_in, updated_at = now() where id = p_order_id;

  insert into public.order_events (order_id, action, actor_id, details)
  values (p_order_id, 'whatsapp_opt_in', p_actor_id, jsonb_build_object('from', v_old, 'to', p_opt_in));

  -- Saying no stops anything still waiting to go out (already sent messages are history).
  if p_opt_in is distinct from true then
    update public.whatsapp_outbox
    set status = 'skipped', error = 'Customer does not want WhatsApp messages.', claim_token = null
    where order_id = p_order_id and status = 'pending';
  end if;

  return p_opt_in;
end;
$$;

-- ── 2. Outbox lifecycle ───────────────────────────────────────────────────────
alter table public.whatsapp_outbox drop constraint if exists whatsapp_outbox_event_check;
alter table public.whatsapp_outbox add constraint whatsapp_outbox_event_check
  check (event in ('new', 'in_progress', 'ready', 'delivered', 'cancelled'));

alter table public.whatsapp_outbox drop constraint if exists whatsapp_outbox_status_check;
alter table public.whatsapp_outbox add constraint whatsapp_outbox_status_check
  check (status in ('pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'logged', 'skipped'));

alter table public.whatsapp_outbox
  -- Values for the template's URL button (the order code, appended to the tracking link in the template).
  add column if not exists button_params   jsonb not null default '[]'::jsonb check (jsonb_typeof(button_params) = 'array'),
  -- Full tracking link, added to the text staff send by hand.
  add column if not exists tracking_url    text,
  -- When a pending row may next be tried (backoff after a temporary error).
  add column if not exists next_attempt_at timestamptz not null default now(),
  add column if not exists last_attempt_at timestamptz,
  -- Set when a sender claims the row; only that sender may record the result.
  add column if not exists claim_token     uuid,
  add column if not exists claimed_at      timestamptz,
  add column if not exists delivered_at    timestamptz,
  add column if not exists read_at         timestamptz,
  add column if not exists failed_at       timestamptz;

comment on column public.whatsapp_outbox.status is
  'pending = queued (maybe waiting to retry), sending = claimed by a sender, sent/delivered/read = WhatsApp status, failed = gave up (see error), logged = log-only provider, skipped = customer has not agreed to WhatsApp.';

drop index if exists public.whatsapp_outbox_unsent_idx;
create index if not exists whatsapp_outbox_due_idx on public.whatsapp_outbox (next_attempt_at) where status = 'pending';
create index if not exists whatsapp_outbox_sending_idx on public.whatsapp_outbox (claimed_at) where status = 'sending';
create unique index if not exists whatsapp_outbox_provider_message_idx
  on public.whatsapp_outbox (provider_message_id) where provider_message_id is not null;

-- ── 3. Sender RPCs (service role) ─────────────────────────────────────────────

-- Claims up to p_limit messages that are due, for one sender. Each returned row has a fresh claim_token and
-- attempts already counted; the caller sends it and reports back with whatsapp_record_attempt.
-- FOR UPDATE SKIP LOCKED means two senders running at once (cron + a status change) never get the same row.
--
-- A row left in 'sending' longer than p_lease (the sender crashed or timed out mid-request) is NOT retried:
-- the provider may already have delivered it, and the customer must never get the same message twice.
-- It is marked failed so staff can check and send by hand.
--
-- A pending row whose order no longer allows WhatsApp is marked skipped instead of being returned.
-- p_ids limits the claim to those rows (the status-change path sends its own new row right away).
create or replace function public.whatsapp_claim_outbox(
  p_limit integer default 20,
  p_ids   uuid[] default null,
  p_lease interval default interval '2 minutes'
)
returns setof public.whatsapp_outbox
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.whatsapp_outbox
  set status = 'failed',
      failed_at = now(),
      claim_token = null,
      error = 'Sending was interrupted, so WhatsApp may or may not have delivered it. Check the chat before sending by hand.'
  where status = 'sending' and claimed_at < now() - p_lease;

  update public.whatsapp_outbox w
  set status = 'skipped', claim_token = null, error = 'Customer has not agreed to WhatsApp messages.'
  from public.orders o
  where o.id = w.order_id
    and w.status = 'pending'
    and o.whatsapp_opt_in is distinct from true
    and (p_ids is null or w.id = any (p_ids));

  return query
  update public.whatsapp_outbox w
  set status = 'sending',
      claim_token = gen_random_uuid(),
      claimed_at = now(),
      last_attempt_at = now(),
      attempts = w.attempts + 1
  where w.id in (
    select id from public.whatsapp_outbox
    where status = 'pending'
      and next_attempt_at <= now()
      and (p_ids is null or id = any (p_ids))
    order by next_attempt_at, created_at
    limit greatest(1, least(coalesce(p_limit, 20), 100))
    for update skip locked
  )
  returning w.*;
end;
$$;

-- Records what happened to a claimed message. Ignored (returns null) unless the row is still 'sending' with
-- this claim_token, so a late or repeated report can't overwrite a newer state.
--   p_outcome 'sent'   -> sent, with the provider's message id
--   p_outcome 'logged' -> logged (log-only provider)
--   p_outcome 'retry'  -> back to pending with exponential backoff (1, 2, 4 … minutes, at most 6 hours),
--                         or failed once p_max_attempts tries are used up
--   p_outcome 'failed' -> failed now (permanent error)
-- Returns the row's new status.
create or replace function public.whatsapp_record_attempt(
  p_id                  uuid,
  p_claim_token         uuid,
  p_outcome             text,
  p_provider            text default null,
  p_provider_message_id text default null,
  p_error               text default null,
  p_max_attempts        integer default 5
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row     public.whatsapp_outbox;
  v_status  text;
  v_error   text := left(nullif(trim(p_error), ''), 500);
begin
  if p_outcome not in ('sent', 'logged', 'retry', 'failed') then
    raise exception 'Unknown outcome %.', p_outcome;
  end if;

  select * into v_row from public.whatsapp_outbox
  where id = p_id and status = 'sending' and claim_token = p_claim_token
  for update;
  if not found then
    return null;
  end if;

  if p_outcome = 'retry' and v_row.attempts >= greatest(coalesce(p_max_attempts, 5), 1) then
    v_status := 'failed';
    v_error := left(format('Gave up after %s tries. Last error: %s', v_row.attempts, coalesce(v_error, 'unknown')), 500);
  elsif p_outcome = 'retry' then
    v_status := 'pending';
  else
    v_status := p_outcome;
  end if;

  update public.whatsapp_outbox
  set status = v_status,
      claim_token = null,
      provider = coalesce(p_provider, provider),
      provider_message_id = case when v_status = 'sent' then p_provider_message_id else provider_message_id end,
      sent_at = case when v_status = 'sent' then now() else sent_at end,
      failed_at = case when v_status = 'failed' then now() else failed_at end,
      error = case when v_status in ('sent', 'logged') then null else v_error end,
      next_attempt_at = case
        when v_status = 'pending' then now() + least(interval '1 minute' * power(2, greatest(v_row.attempts - 1, 0)), interval '6 hours')
        else next_attempt_at
      end
  where id = p_id;

  return v_status;
end;
$$;

-- Applies a delivery status from the provider's webhook (matched by provider_message_id).
-- Webhooks can arrive late, twice or out of order, so a status only moves forward:
-- sent < delivered < read. 'failed' (undeliverable after sending) applies unless the customer already got it.
-- Returns the row's status after the update, or null when no row has that message id.
create or replace function public.whatsapp_apply_status(
  p_provider_message_id text,
  p_status              text,
  p_at                  timestamptz default now(),
  p_error               text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row  public.whatsapp_outbox;
  v_rank constant text[] := array['sending', 'sent', 'delivered', 'read'];
  v_at   timestamptz := coalesce(p_at, now());
begin
  if p_status not in ('sent', 'delivered', 'read', 'failed') then
    raise exception 'Unknown status %.', p_status;
  end if;

  select * into v_row from public.whatsapp_outbox where provider_message_id = p_provider_message_id for update;
  if not found then
    return null;
  end if;

  if p_status = 'failed' then
    if v_row.status in ('sending', 'sent') then
      update public.whatsapp_outbox
      set status = 'failed', failed_at = v_at,
          error = left(coalesce(nullif(trim(p_error), ''), 'WhatsApp could not deliver the message.'), 500)
      where id = v_row.id
      returning * into v_row;
    end if;
    return v_row.status;
  end if;

  -- Timestamps are kept even when the status itself doesn't move (read arriving before delivered).
  update public.whatsapp_outbox
  set status = case
        when v_row.status = any (v_rank) and array_position(v_rank, p_status) > array_position(v_rank, v_row.status)
          then p_status
        else status
      end,
      sent_at = coalesce(sent_at, v_at),
      delivered_at = case when p_status in ('delivered', 'read') then coalesce(delivered_at, v_at) else delivered_at end,
      read_at = case when p_status = 'read' then coalesce(read_at, v_at) else read_at end
  where id = v_row.id
  returning * into v_row;

  return v_row.status;
end;
$$;

-- Orders that should get the "we got your order" message and don't have one yet: still new, customer agreed
-- to WhatsApp, placed in the last 2 days (older ones are not worth a late "received" message).
create or replace function public.whatsapp_orders_needing_received_message(p_limit integer default 20)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select o.id
  from public.orders o
  where o.status = 'new'
    and o.whatsapp_opt_in is true
    and o.created_at > now() - interval '2 days'
    and not exists (select 1 from public.whatsapp_outbox w where w.order_id = o.id and w.event = 'new')
  order by o.created_at
  limit greatest(1, least(coalesce(p_limit, 20), 100));
$$;

revoke all on function public.set_order_whatsapp_opt_in(uuid, boolean, uuid) from public, anon, authenticated;
revoke all on function public.whatsapp_claim_outbox(integer, uuid[], interval) from public, anon, authenticated;
revoke all on function public.whatsapp_record_attempt(uuid, uuid, text, text, text, text, integer) from public, anon, authenticated;
revoke all on function public.whatsapp_apply_status(text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.whatsapp_orders_needing_received_message(integer) from public, anon, authenticated;

grant execute on function public.set_order_whatsapp_opt_in(uuid, boolean, uuid) to service_role;
grant execute on function public.whatsapp_claim_outbox(integer, uuid[], interval) to service_role;
grant execute on function public.whatsapp_record_attempt(uuid, uuid, text, text, text, text, integer) to service_role;
grant execute on function public.whatsapp_apply_status(text, text, timestamptz, text) to service_role;
grant execute on function public.whatsapp_orders_needing_received_message(integer) to service_role;
