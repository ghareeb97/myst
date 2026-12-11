-- Per-client rate limits for the website's photo uploads.
--
-- Until now the browser uploaded straight into Storage with the public anon key, and the only limit was
-- 300 files per pending/<uuid>/ folder: anyone with the anon key could make endless folders and fill the
-- bucket. From now on:
--   1. The website asks myst's public route POST /api/uploads/sign for a signed upload URL, one per file.
--   2. That route (service role) calls upload_grant() below, which checks the client's and the folder's
--      limits in one locked transaction and records the grant, then creates the signed URL (valid 2 hours,
--      one path only, no overwrite).
--   3. The browser PUTs the file to the signed URL (XHR, so upload progress still works). The bucket's
--      30 MB size limit and image MIME list still apply to signed uploads.
--   4. Anon may no longer INSERT into storage.objects at all (policy dropped below).
-- Files already uploaded stay valid: submit_order only checks that the object exists.

-- ── 1. Grants: one row per signed upload path ─────────────────────────────────
create table if not exists public.upload_grants (
  path       text primary key,
  folder     uuid not null,
  -- HMAC of the client's IP address (an IPv6 address is cut to its /64 first), made by the route.
  -- The raw IP is never stored.
  client     text not null,
  -- Size the browser declared. Replaced by the real size from storage.objects once the file is there.
  bytes      bigint not null,
  created_at timestamptz not null default now()
);

create index if not exists upload_grants_client_idx on public.upload_grants (client, created_at);
create index if not exists upload_grants_folder_idx on public.upload_grants (folder, created_at);
create index if not exists upload_grants_created_idx on public.upload_grants (created_at);

comment on table public.upload_grants is
  'Signed upload URLs handed to the website (myst /api/uploads/sign), for per-client upload rate limits. Kept 1 day.';

alter table public.upload_grants enable row level security;
revoke all on public.upload_grants from public, anon, authenticated;
grant all on public.upload_grants to service_role;

-- ── 2. upload_grant: check the limits and record the grant ────────────────────
-- Returns {"status":"ok"} (sign it), {"status":"exists"} (the file is already there: a retry after a lost
-- response), or {"status":"limited","scope":"minute"|"hour"|"folder","reason":…,"retry_after":seconds}.
-- Raises invalid_upload for a malformed path or size.
--
-- Limits (p_limits may override any of them; tests use small numbers):
--   client: 60 files a minute, 600 files an hour, 20 new folders an hour, 2 GiB an hour,
--           40 signed URLs whose file has not arrived yet (counted at their declared size)
--   folder: 60 files a minute, 2 GiB an hour, 300 files in all (the old storage policy cap)
-- A real order has at most 200 files in one folder (one folder per cart), so one customer never needs more
-- than one or two folders an hour. Mobile carriers in Egypt put many phones behind one IP (CGNAT), which is
-- why the client limits are several orders' worth, not one. A retry of the same path (the upload dropped)
-- is never limited and never counted twice.
create or replace function public.upload_grant(
  p_client text,
  p_path   text,
  p_bytes  bigint,
  p_limits jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limits jsonb := jsonb_build_object(
    'client_files_per_minute', 60,
    'client_files_per_hour',   600,
    'client_folders_per_hour', 20,
    'client_bytes_per_hour',   2147483648,
    'client_open_grants',      40,
    'folder_files_per_minute', 60,
    'folder_bytes_per_hour',   2147483648,
    'folder_files',            300
  ) || coalesce(p_limits, '{}'::jsonb);
  v_folder  uuid;
  v_n       bigint;
  v_oldest  timestamptz;
  v_bytes   bigint;
begin
  if p_client is null or length(p_client) not between 16 and 128
     or p_path is null or length(p_path) > 300
     or p_path !~ '^pending/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/]+$'
     or p_bytes is null or p_bytes < 1 or p_bytes > 31457280 then
    raise exception 'invalid_upload';
  end if;
  v_folder := split_part(p_path, '/', 2)::uuid;

  -- One client (and one folder) at a time, so parallel requests can't all slip under a limit.
  perform pg_advisory_xact_lock(hashtextextended('upload_grant:client:' || p_client, 0));
  perform pg_advisory_xact_lock(hashtextextended('upload_grant:folder:' || v_folder::text, 0));

  -- Already uploaded (a retry after the response was lost): nothing to sign.
  if exists (select 1 from storage.objects o where o.bucket_id = 'order-uploads' and o.name = p_path) then
    return jsonb_build_object('status', 'exists');
  end if;

  -- Signed before but the upload failed: sign again without counting it twice.
  if exists (select 1 from public.upload_grants g where g.path = p_path) then
    return jsonb_build_object('status', 'ok');
  end if;

  -- ── Per minute (the browser waits retry_after seconds and goes on by itself) ──
  select count(*), min(g.created_at) into v_n, v_oldest
  from public.upload_grants g
  where g.client = p_client and g.created_at > now() - interval '1 minute';
  if v_n >= (v_limits ->> 'client_files_per_minute')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'minute', 'reason', 'client_files_per_minute',
      'retry_after', greatest(1, ceil(extract(epoch from v_oldest + interval '1 minute' - now())))::int);
  end if;

  select count(*), min(g.created_at) into v_n, v_oldest
  from public.upload_grants g
  where g.folder = v_folder and g.created_at > now() - interval '1 minute';
  if v_n >= (v_limits ->> 'folder_files_per_minute')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'minute', 'reason', 'folder_files_per_minute',
      'retry_after', greatest(1, ceil(extract(epoch from v_oldest + interval '1 minute' - now())))::int);
  end if;

  -- ── Folder size (the old storage policy cap, counting files uploaded before grants existed too) ──
  select greatest(
    (select count(*) from public.upload_grants g where g.folder = v_folder),
    (select count(*) from storage.objects o
      where o.bucket_id = 'order-uploads' and left(o.name, 45) = 'pending/' || v_folder::text || '/')
  ) into v_n;
  if v_n >= (v_limits ->> 'folder_files')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'folder', 'reason', 'folder_files', 'retry_after', null);
  end if;

  -- ── Per hour (the customer sees a message; nothing retries by itself) ──
  select count(*), min(g.created_at) into v_n, v_oldest
  from public.upload_grants g
  where g.client = p_client and g.created_at > now() - interval '1 hour';
  if v_n >= (v_limits ->> 'client_files_per_hour')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'hour', 'reason', 'client_files_per_hour',
      'retry_after', greatest(1, ceil(extract(epoch from v_oldest + interval '1 hour' - now())))::int);
  end if;

  -- A folder this client has not used in the last hour counts as a new one.
  if not exists (
    select 1 from public.upload_grants g
    where g.client = p_client and g.folder = v_folder and g.created_at > now() - interval '1 hour'
  ) then
    select count(distinct g.folder), min(g.created_at) into v_n, v_oldest
    from public.upload_grants g
    where g.client = p_client and g.created_at > now() - interval '1 hour';
    if v_n >= (v_limits ->> 'client_folders_per_hour')::bigint then
      return jsonb_build_object('status', 'limited', 'scope', 'hour', 'reason', 'client_folders_per_hour',
        'retry_after', greatest(1, ceil(extract(epoch from v_oldest + interval '1 hour' - now())))::int);
    end if;
  end if;

  -- Bytes: the real size once the file is in Storage, else the declared size.
  select coalesce(sum(coalesce((o.metadata ->> 'size')::bigint, g.bytes)), 0), min(g.created_at)
    into v_bytes, v_oldest
  from public.upload_grants g
  left join storage.objects o on o.bucket_id = 'order-uploads' and o.name = g.path
  where g.client = p_client and g.created_at > now() - interval '1 hour';
  if v_bytes + p_bytes > (v_limits ->> 'client_bytes_per_hour')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'hour', 'reason', 'client_bytes_per_hour',
      'retry_after', greatest(1, ceil(extract(epoch from coalesce(v_oldest, now()) + interval '1 hour' - now())))::int);
  end if;

  select coalesce(sum(coalesce((o.metadata ->> 'size')::bigint, g.bytes)), 0), min(g.created_at)
    into v_bytes, v_oldest
  from public.upload_grants g
  left join storage.objects o on o.bucket_id = 'order-uploads' and o.name = g.path
  where g.folder = v_folder and g.created_at > now() - interval '1 hour';
  if v_bytes + p_bytes > (v_limits ->> 'folder_bytes_per_hour')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'hour', 'reason', 'folder_bytes_per_hour',
      'retry_after', greatest(1, ceil(extract(epoch from coalesce(v_oldest, now()) + interval '1 hour' - now())))::int);
  end if;

  -- Signed URLs whose file never arrived (valid 2 hours). The declared size can be a lie, so these are
  -- capped by count too: the bytes a lying client can sneak past the hourly byte limit stay bounded.
  select count(*), min(g.created_at) into v_n, v_oldest
  from public.upload_grants g
  where g.client = p_client and g.created_at > now() - interval '2 hours'
    and not exists (select 1 from storage.objects o where o.bucket_id = 'order-uploads' and o.name = g.path);
  if v_n >= (v_limits ->> 'client_open_grants')::bigint then
    return jsonb_build_object('status', 'limited', 'scope', 'hour', 'reason', 'client_open_grants',
      'retry_after', greatest(1, ceil(extract(epoch from v_oldest + interval '2 hours' - now())))::int);
  end if;

  insert into public.upload_grants (path, folder, client, bytes) values (p_path, v_folder, p_client, p_bytes);

  -- Old grants are only needed for the windows above (2 hours at most); trim now and then.
  if random() < 0.02 then
    delete from public.upload_grants where created_at < now() - interval '1 day';
  end if;

  return jsonb_build_object('status', 'ok');
end;
$$;

revoke execute on function public.upload_grant(text, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.upload_grant(text, text, bigint, jsonb) to service_role;

-- ── 3. Anon can no longer write to the bucket ─────────────────────────────────
-- Every upload now goes through a signed URL from myst's rate-limited route.
drop policy if exists "order_uploads_anon_insert" on storage.objects;

-- pending_upload_count only served that policy; keep it for the service role, close it to the public.
revoke execute on function public.pending_upload_count(text) from public, anon, authenticated;
grant execute on function public.pending_upload_count(text) to service_role;
