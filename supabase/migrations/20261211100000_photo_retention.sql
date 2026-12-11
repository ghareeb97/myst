-- Photo retention (Egypt PDPL 151/2020, see CLAUDE.md "legal basics"): customer files are deleted a set number
-- of days (RETENTION_DAYS, default 90) after an order reaches its final status (delivered or cancelled).
-- The order record itself (customer, lines, totals, history) is kept; only the files in Storage go.
--
-- The daily cron /api/cron/cleanup-uploads asks retention_due_files() for the files, deletes them through
-- the Storage API (direct SQL deletes on storage.objects are blocked by Supabase), then calls
-- mark_order_files_purged() so each order is purged once and staff see when it happened.

-- ── 1. orders.files_purged_at ─────────────────────────────────────────────────
alter table public.orders add column if not exists files_purged_at timestamptz null;

comment on column public.orders.files_purged_at is
  'When the retention policy deleted this order''s customer files from Storage; null while they are kept.';

-- Orders that may still need a purge: final status and files not yet deleted.
create index if not exists orders_retention_due_idx on public.orders (created_at)
  where files_purged_at is null and status in ('delivered', 'cancelled');

-- When the order reached its current final status: the latest status event to that status
-- (update_order_status logs one per move). Orders set final without an event (old data, seeds) fall back to
-- updated_at, which is never earlier than the status change, so the fallback only ever keeps files longer.
create or replace function public.order_final_status_at(p_order_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select case when o.status in ('delivered', 'cancelled') then
    coalesce(
      (select max(e.created_at) from public.order_events e
        where e.order_id = o.id and e.action = 'status' and e.details ->> 'to' = o.status::text),
      o.updated_at
    )
  end
  from public.orders o
  where o.id = p_order_id;
$$;

revoke execute on function public.order_final_status_at(uuid) from public, anon, authenticated;
grant execute on function public.order_final_status_at(uuid) to service_role;

-- ── 2. retention_due_files ────────────────────────────────────────────────────
-- Every Storage path of up to p_limit orders whose final status is at least p_days old and whose files
-- were not purged yet, oldest first. One row per (order, path); an order with no files returns one row with
-- path null so it still gets marked. Paths are the lines' files (prints, gift photos, designed gifts' print
-- files, box gifts), the design originals, and anything else left in the order's upload folder.
-- A path that an order not yet due also uses is never returned (submit_order keeps every order in its own
-- folder, so this is only a guard).
create or replace function public.retention_due_files(
  p_days  integer default 90,
  p_limit integer default 50
)
returns table (order_id uuid, code text, final_at timestamptz, path text)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if p_days is null or p_days < 1 then
    raise exception 'invalid_retention_days';
  end if;

  return query
  with due as (
    select o.id, o.code, o.upload_id, public.order_final_status_at(o.id) as final_at
    from public.orders o
    where o.files_purged_at is null
      and o.status in ('delivered', 'cancelled')
      and o.created_at < now() - make_interval(days => p_days)
      and public.order_final_status_at(o.id) < now() - make_interval(days => p_days)
    order by 4, o.id
    limit greatest(1, least(coalesce(p_limit, 50), 500))
  ),
  referenced as (
    select i.order_id, i.file_path as path
    from public.order_items i
    join due d on d.id = i.order_id
    where i.file_path is not null
    union
    select i.order_id, ph ->> 'path'
    from public.order_items i
    join due d on d.id = i.order_id
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(i.design -> 'photos') = 'array' then i.design -> 'photos' else '[]'::jsonb end
    ) ph
    where i.design is not null and ph ->> 'path' is not null
  ),
  in_folder as (
    select d.id as order_id, so.name as path
    from due d
    join storage.objects so
      on so.bucket_id = 'order-uploads' and so.name like 'pending/' || d.upload_id::text || '/%'
  ),
  paths as (
    select r.order_id, r.path from referenced r
    union
    select f.order_id, f.path from in_folder f
  ),
  safe as (
    select p.order_id, p.path
    from paths p
    where not exists (
      select 1 from public.order_items i2
      where i2.order_id <> p.order_id
        and i2.order_id not in (select id from due)
        and (
          i2.file_path = p.path
          or (i2.design is not null
              and i2.design @> jsonb_build_object('photos', jsonb_build_array(jsonb_build_object('path', p.path))))
        )
    )
  )
  select d.id, d.code, d.final_at, s.path
  from due d
  left join safe s on s.order_id = d.id
  order by d.final_at, d.id, s.path;
end;
$$;

revoke execute on function public.retention_due_files(integer, integer) from public, anon, authenticated;
grant execute on function public.retention_due_files(integer, integer) to service_role;

-- ── 3. mark_order_files_purged ────────────────────────────────────────────────
-- Called after the cron deleted an order's files. Rechecks that each order is still due (final status at
-- least p_days old, not purged), so a stale or wrong id never marks an active order. Logs one
-- 'files_purged' event per order for the order's history. Returns the ids it marked; already purged or not
-- due ids are skipped, so a rerun is harmless.
create or replace function public.mark_order_files_purged(
  p_order_ids uuid[],
  p_days      integer default 90,
  p_files     jsonb   default '{}'::jsonb
)
returns setof uuid
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_days is null or p_days < 1 then
    raise exception 'invalid_retention_days';
  end if;

  return query
  with marked as (
    update public.orders o
    set files_purged_at = now()
    where o.id = any (coalesce(p_order_ids, '{}'))
      and o.files_purged_at is null
      and o.status in ('delivered', 'cancelled')
      and public.order_final_status_at(o.id) < now() - make_interval(days => p_days)
    returning o.id
  ),
  logged as (
    insert into public.order_events (order_id, action, details)
    select m.id, 'files_purged', jsonb_build_object(
      'retention_days', p_days,
      'files', coalesce((p_files ->> m.id::text)::integer, 0)
    )
    from marked m
    returning order_id
  )
  select l.order_id from logged l;
end;
$$;

revoke execute on function public.mark_order_files_purged(uuid[], integer, jsonb) from public, anon, authenticated;
grant execute on function public.mark_order_files_purged(uuid[], integer, jsonb) to service_role;
