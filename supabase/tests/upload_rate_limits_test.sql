-- pgTAP tests for upload rate limits (20261211200000_upload_rate_limits.sql).
-- Runs in one transaction and rolls back, so it is safe on the shared local database:
--   docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/upload_rate_limits_test.sql

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(35);

-- Shorthands. Clients are 64-char hex strings like the route's HMAC; folders are fixed test UUIDs.
create function pg_temp.c(n int) returns text language sql as $$ select repeat(lpad(n::text, 4, '0'), 16) $$;
create function pg_temp.f(n int) returns text language sql as $$
  select 'c0000000-0000-4000-8000-' || lpad(n::text, 12, '0')
$$;
create function pg_temp.grant_(p_client int, p_folder int, p_file text, p_bytes bigint default 1000,
                               p_limits jsonb default '{}'::jsonb)
returns jsonb language sql as $$
  select public.upload_grant(pg_temp.c(p_client), 'pending/' || pg_temp.f(p_folder) || '/' || p_file, p_bytes, p_limits)
$$;
-- Moves a client's grants back in time, as if they were made p_ago earlier.
create function pg_temp.age(p_client int, p_ago interval) returns void language sql as $$
  update public.upload_grants set created_at = created_at - p_ago where client = pg_temp.c(p_client)
$$;

-- ── Permissions ───────────────────────────────────────────────────────────────
select ok(not has_function_privilege('anon', 'public.upload_grant(text, text, bigint, jsonb)', 'execute'),
  'anon may not grant uploads');
select ok(not has_function_privilege('authenticated', 'public.upload_grant(text, text, bigint, jsonb)', 'execute'),
  'staff may not grant uploads directly');
select ok(has_function_privilege('service_role', 'public.upload_grant(text, text, bigint, jsonb)', 'execute'),
  'the service role grants uploads');
select ok(not has_table_privilege('anon', 'public.upload_grants', 'select'), 'anon cannot read grants');
select ok(not has_table_privilege('authenticated', 'public.upload_grants', 'select'), 'staff cannot read grants');
select ok(not has_function_privilege('anon', 'public.pending_upload_count(text)', 'execute'),
  'anon can no longer count a folder');
select is((select count(*)::int from pg_policies where schemaname = 'storage' and tablename = 'objects'
             and 'anon' = any(roles) and cmd in ('INSERT', 'ALL')),
  0, 'anon has no insert policy on storage.objects');
select is((select count(*)::int from pg_policies where schemaname = 'storage' and tablename = 'objects'
             and policyname = 'order_uploads_staff_read'),
  1, 'staff can still read uploads');

-- ── Input checks ──────────────────────────────────────────────────────────────
select throws_ok($$select pg_temp.grant_(1, 1, 'a/b.jpg')$$, 'P0001', 'invalid_upload', 'nested path refused');
select throws_ok($$select public.upload_grant(pg_temp.c(1), 'pending/not-a-uuid/a.jpg', 10)$$, 'P0001', 'invalid_upload',
  'folder must be a uuid');
select throws_ok($$select public.upload_grant(pg_temp.c(1), 'other/' || pg_temp.f(1) || '/a.jpg', 10)$$, 'P0001',
  'invalid_upload', 'only pending/ is signed');
select throws_ok($$select pg_temp.grant_(1, 1, 'a.jpg', 0)$$, 'P0001', 'invalid_upload', 'empty file refused');
select throws_ok($$select pg_temp.grant_(1, 1, 'a.jpg', 31457281)$$, 'P0001', 'invalid_upload', 'over 30 MB refused');
select throws_ok($$select public.upload_grant('short', 'pending/' || pg_temp.f(1) || '/a.jpg', 10)$$, 'P0001',
  'invalid_upload', 'client key must look like a hash');

-- ── A normal upload ───────────────────────────────────────────────────────────
select is(pg_temp.grant_(1, 1, 'a.jpg') ->> 'status', 'ok', 'first file is granted');
select is((select bytes from public.upload_grants where path = 'pending/' || pg_temp.f(1) || '/a.jpg'), 1000::bigint,
  'grant keeps the declared size');
select is(pg_temp.grant_(1, 1, 'a.jpg') ->> 'status', 'ok', 'signing the same path again (a retry) is fine');
select is((select count(*)::int from public.upload_grants where client = pg_temp.c(1)), 1, 'a retry is not counted twice');

-- The file arrived: asking again says it exists.
insert into storage.objects (bucket_id, name, metadata)
values ('order-uploads', 'pending/' || pg_temp.f(1) || '/a.jpg', '{"size": 5000, "mimetype": "image/jpeg"}');
select is(pg_temp.grant_(1, 1, 'a.jpg') ->> 'status', 'exists', 'an uploaded file is reported as there');
select is(pg_temp.grant_(2, 1, 'a.jpg') ->> 'status', 'exists', 'whoever asks');

-- ── Per minute ────────────────────────────────────────────────────────────────
select is(pg_temp.grant_(1, 1, 'b.jpg', 1000, '{"client_files_per_minute": 2}') ->> 'status', 'ok', '2nd file this minute');
select is(pg_temp.grant_(1, 1, 'c.jpg', 1000, '{"client_files_per_minute": 2}') ->> 'reason', 'client_files_per_minute',
  '3rd file this minute waits');
select ok((pg_temp.grant_(1, 1, 'c.jpg', 1000, '{"client_files_per_minute": 2}') ->> 'retry_after')::int between 1 and 60,
  'and is told how long to wait');
select is(pg_temp.grant_(1, 1, 'b.jpg', 1000, '{"client_files_per_minute": 2}') ->> 'status', 'ok',
  'a retry of a granted file is never limited');
select is(pg_temp.grant_(3, 1, 'd.jpg', 1000, '{"folder_files_per_minute": 2}') ->> 'reason', 'folder_files_per_minute',
  'another client filling the same folder waits too');
select pg_temp.age(1, interval '2 minutes');
select is(pg_temp.grant_(1, 1, 'c.jpg', 1000, '{"client_files_per_minute": 2}') ->> 'status', 'ok',
  'a minute later it goes on');

-- ── Per hour ──────────────────────────────────────────────────────────────────
select is(pg_temp.grant_(4, 10, 'a.jpg', 1000, '{"client_folders_per_hour": 2}') ->> 'status', 'ok', 'folder 1');
select is(pg_temp.grant_(4, 11, 'a.jpg', 1000, '{"client_folders_per_hour": 2}') ->> 'status', 'ok', 'folder 2');
select is(pg_temp.grant_(4, 12, 'a.jpg', 1000, '{"client_folders_per_hour": 2}') ->> 'reason', 'client_folders_per_hour',
  'a 3rd new folder in an hour is refused');
select is(pg_temp.grant_(4, 11, 'b.jpg', 1000, '{"client_folders_per_hour": 2}') ->> 'status', 'ok',
  'more files in a folder already used are fine');

-- Bytes: the real size counts once the file is there (client 1 declared 1000 for a.jpg, 5000 arrived).
select is(pg_temp.grant_(1, 1, 'e.jpg', 3001, '{"client_bytes_per_hour": 10000}') ->> 'reason', 'client_bytes_per_hour',
  '5000 real + 2 x 1000 declared + 3001 > 10000 is refused');
select is(pg_temp.grant_(1, 1, 'e.jpg', 3000, '{"client_bytes_per_hour": 10000}') ->> 'status', 'ok',
  'exactly at the limit is fine');

-- Signed URLs whose file never arrived.
select is(pg_temp.grant_(5, 20, 'a.jpg', 1000, '{"client_open_grants": 1}') ->> 'status', 'ok', 'one open grant');
select is(pg_temp.grant_(5, 20, 'b.jpg', 1000, '{"client_open_grants": 1}') ->> 'reason', 'client_open_grants',
  'too many unfinished uploads are refused');

-- Folder size (300 files in all by default).
select is(pg_temp.grant_(6, 30, 'z.jpg', 1000, '{"folder_files": 0}') ->> 'scope', 'folder', 'a full folder is refused');

select * from finish();
rollback;
