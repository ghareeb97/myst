# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev          # Start Next.js dev server (localhost:3000)
npm run build        # Production build (runs tsc + Next.js build)
npm run lint         # ESLint (next/core-web-vitals + next/typescript)
npm run test         # Run Vitest once
npm run test:watch   # Vitest in watch mode
npm run seed:users   # Seed 3 default users into Supabase auth + profiles
```

Supabase CLI (for schema changes):
```bash
supabase link --project-ref <PROJECT_REF>
supabase db push     # Apply migrations
```

## Architecture

### Stack
- **Next.js 15** (App Router, TypeScript strict mode, typed routes enabled)
- **React 19** with server/client component separation
- **Supabase** (Auth + PostgreSQL) via `@supabase/ssr` for server-side auth
- **Vitest** for unit tests (Node environment, `*.test.ts` files)
- No Tailwind — custom CSS only (`src/app/globals.css`, ~13KB with CSS custom properties)

### Path Alias
`@/*` maps to `src/*` (configured in `tsconfig.json`).

### Auth & Authorization

Three Supabase clients for different contexts:
- `src/lib/supabaseClient.ts` — browser client
- `src/lib/supabaseServer.ts` — server components/routes
- `src/lib/supabaseAdmin.ts` — service role (admin operations, RPC calls)

Auth flow:
1. `src/middleware.ts` — redirects unauthenticated requests to `/login`
2. Server pages call `requireAuth()` (`src/lib/auth.ts`) to get the active `Profile`
3. API routes call `requireApiUser()` (`src/lib/apiAuth.ts`)
4. Role checks use helpers in `src/lib/authz.ts` (`canManageProducts`, `canVoidInvoices`, etc.)

Roles: `manager` | `sales`. Managers can manage products, void invoices, edit payments. Sales can create invoices.

Database permissions (`20261122130000_harden_legacy_permissions.sql`): `anon` has no table access; `authenticated` has SELECT only, and RLS returns rows only to active staff (`current_user_role() is not null`; a user can also read their own profile row). Every write, every staff RPC (they take the acting profile id as an argument) and every report RPC is `service_role` only, so call them through `createSupabaseAdminClient()` after `requireAuth()`/`requireApiUser()` and the role check. New functions must grant `service_role` (plus `authenticated` only when the function checks the caller itself).

### Business Logic Lives in the Database

Complex operations are PL/pgSQL functions in `supabase/migrations/20260220221500_init_mvp.sql`:
- `create_invoice(...)` — validates items, creates invoice + line items, deducts stock, logs `stock_movements`
- `void_invoice(...)` — manager-only, restores stock and logs `void_reversal` movements
- `update_invoice_payment(...)` — manager-only, recalculates `payment_status`
- `dashboard_metrics()` — returns KPIs (invoked by `/api/reports/dashboard`)
- `low_stock_items()` — returns products below threshold (invoked by `/api/alerts/low-stock`)

API routes call these via the admin Supabase client `.rpc()`. Never write invoices/stock directly from API routes — always go through the RPC functions.

### Route Structure

```
src/app/
  (auth)/login/          # Public login page
  (dashboard)/dashboard/ # Protected shell with sidebar nav
    page.tsx             # KPIs + low-stock preview
    products/            # CRUD (managers only for create/edit)
    invoices/            # List, create, detail
    low-stock/           # Full low-stock list
  api/
    invoices/            # POST create, PATCH payment, POST void
    products/            # POST create, GET list, PATCH update
    alerts/low-stock/    # GET low stock
    reports/dashboard/   # GET metrics
```

### Online orders (from the public website, mystudio-web)
- Migration `supabase/migrations/20261117200000_online_orders.sql`: tables `orders`, `order_items`, `order_events`, `online_print_sizes`; private Storage bucket `order-uploads`; 8 print products (`PRINT-10X15` … `PRINT-50X70`, `is_digital = true`, so no stock changes).
- The website uses only the anon key and can call just these functions: `online_print_prices()`, `online_gift_prices()`, `online_box_prices()`, `submit_order(...)`, `order_status_public(code)`, `order_payment_public(code)`. Anon cannot write to Storage: uploads go through signed URLs (see "Upload rate limits" below). The same migration revokes EXECUTE on every other function from `anon`/`PUBLIC`; new functions must grant EXECUTE explicitly (see "Database permissions" above).
- Staff: `/dashboard/orders` (list, all roles) and `/dashboard/orders/[id]` (photos via signed URLs, zip download, status moves via `update_order_status`, "Confirm → invoice" via `confirm_order_to_invoice`, which calls `create_invoice` with the order code as reference number).
- `20261122120000_online_orders_review_fixes.sql`: `submit_order` returns the existing code when an upload id is reused (a retry after a lost response), quantities must be whole numbers, phones accept Arabic-Indic digits, at most 100 files per upload folder, and `orphan_upload_paths()` (service role) lists uploads no order uses.
- `20261122140000_online_gifts.sql` (gift orders, Phase 2 slice 2): 14 gift products `GIFT-<SLUG>` (category Gifts, `is_digital = true`, so made-to-order gifts don't raise low-stock alerts) linked from `online_gift_products` (slug = the website's catalog slug, `personalization` photo / text / photo_or_text, `max_text_length`, `active`; staff read only, changes by migration for now). To track stock of the blanks, point `product_id` at the real stock product. `order_items.kind` is `print` or `gift`; gift lines have `gift_slug`, optional `file_path` and `personal_text`, no `size_cm`; `line_no` keeps the customer's order. `submit_order` takes `{"kind":"gift", slug, quantity, path?, file_name?, text?}` lines next to print lines (new codes `unknown_gift`, `photo_required`, `text_required`, `personalization_required`, `invalid_text`; at most 20 gift lines and 100 files per order). New anon RPC `online_gift_prices()`. `order_status_public` adds `gifts`. The order screen lists gift lines with their text, and the zip adds `GIFT_TEXT.txt`.
- `20261128100000_gift_designs.sql` (gift designer, Phase A): the website renders a print-ready JPG in the browser and uploads it plus each original photo. A gift line may carry `design` = `{v:1, template, rev, layout, photos:[{slot 0-3, path, file_name, w, h, crop:{x -1..1, y -1..1, s 1..5}}], text:{font cairo|amiri|ruqaa, color #rrggbb}|null}`; its `path` is then the rendered print file (`file_path`) and the words stay in `text` (`personal_text`). Stored in `order_items.design` (gift lines with a file only) after the internal `clean_gift_design` (codes `invalid_design`, `too_many_photos`, plus `invalid_path`/`missing_file` for photos) rebuilds it from known keys. `online_gift_products.max_photos` (1-4) is returned by `online_gift_prices()`. All files of an order (line paths + design photos) must be distinct, at most 200; upload folders take up to 300 files; `orphan_upload_paths()` keeps design photos. The order screen shows the print file, "Original 1..4" links and a design summary; the zip names them `NN_gift-<slug>_xQ_design.jpg` / `NN_gift-<slug>_original-K_<name>`.
- `20261210100000_gift_boxes.sql` (gift box builder, website PRD §5.3): box and wrap prices live in products `BOX-S/M/L` and `WRAP-S/M/L` (category Gift boxes, `is_digital`), created **inactive at 0** because the owner has not priced them; `online_box_sizes` (size S/M/L, `max_items` 2/4/6, box and wrap product). New anon RPC `online_box_prices()` returns only sizes whose box product is active (`wrap_price` null when the wrap product is inactive), so the website hides the builder until a manager sets a price and activates the product. `submit_order` (same signature) also takes `{"kind":"box", size, occasion, name?, wrap?, card? (<=200), items:[gift…]}`; each item is checked like a gift line by the internal `check_order_gift`, the card by `clean_card_text` (codes `invalid_box`, `unknown_box`, `box_too_full`, `wrap_unavailable`, `invalid_card`; at most 10 boxes; box item files count with gift files for the duplicate and 200-file rules). Stored as `order_items` rows: `kind='box'` (box product, `box_size`, `occasion`, `box_name`, `card_text`), `kind='wrap'` and the gifts (`kind='gift'`, quantity 1, `box_pos`) with `parent_id` = the box row, all on the box's `line_no`, so `confirm_order_to_invoice` bills them unchanged. `order_status_public` adds `boxes` (and `gifts` now counts pieces outside boxes). The order screen shows each box row with its card, then its wrap and gifts as 2-1, 2-2…; the zip names box gifts `NN-K_gift-<slug>_…` and adds `BOXES.txt` (size, occasion, wrap, card).
- `20261211300000_counter_walk_in.sql` (QR at the counter, website PRD §5.8): `orders.walk_in`, `counter_code` (3 digits, 4 once a day has used all 900) and `counter_day` (the studio's date, `studio_today()` from `settings.timezone`); check `orders_walk_in_shape` (walk-ins are pickup and have both, other orders neither) and a unique index on `(counter_day, counter_code)`. `submit_order` gains a 9th argument `p_walkin boolean default false` (the 8-argument function is dropped, so calls without it behave exactly as before): walk-ins are prints only (`walkin_prints_only`), forced to pickup (area and address ignored), and get a random free code from the internal `next_counter_code(day)` (advisory lock per day); a retried submit returns the same code; the result and the `created` event carry `counter_code`. `order_status_public` adds `walk_in` and `counter_code` (only on its own day). Staff: Online Orders has a "Walk-in today" tab (today's open walk-ins, oldest first, big number, refreshes every 20 s) and a search box (3-4 digits = today's counter number, also order code / phone / name; Arabic digits accepted, `src/lib/counter.ts`); the order page shows the number. `/dashboard/orders/counter-sign` renders the printable A5/A4 Arabic sign with a QR code (npm `qrcode`, made on the server, no outside service) to `<MYSTUDIO_WEBSITE_URL or WEBSITE_URL>/counter` (dev fallback `http://localhost:3000`).
- SQL tests: `supabase/tests/*.sql` (pgTAP, one transaction that rolls back, safe on the shared local DB): `docker exec -i supabase_db_myst psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/online_gifts_test.sql`.
- `/api/cron/cleanup-uploads` (daily via `vercel.json`, needs `CRON_SECRET`) deletes those orphan uploads after 24 hours through the Storage API. Direct SQL deletes on `storage.objects` are blocked by Supabase.
- Upload rate limits (`20261211200000_upload_rate_limits.sql`, `DEPLOY.md` §2b): the website asks the public route `POST /api/uploads/sign` (only from `WEBSITE_URL`; body `{path, size, type}` as text/plain, so no CORS preflight; `src/lib/uploads/sign.ts`) for a signed upload URL per photo, then PUTs the file to Storage itself. The route keys the client by an HMAC of its IP (IPv6 by /64) and calls service-role `upload_grant(client, path, bytes)`, which checks per-client and per-folder limits under advisory locks, records the grant in `upload_grants` and answers ok / exists / limited (`scope` minute = the browser waits by itself, hour/folder = Arabic message). A re-sign of the same path is never counted twice. The anon insert policy on `storage.objects` is gone and `pending_upload_count` is service-role only; existing uploads stay valid for `submit_order`.
- Photo retention (`20261211100000_photo_retention.sql`, legal basics: Egypt PDPL 151/2020): customer files are deleted `RETENTION_DAYS` (env, default 90) after the order's final status (delivered or cancelled; time = the latest `order_events` status row to it, else `updated_at`). Service-role RPCs `retention_due_files(days, limit)` (every path of due orders: line files, design originals, anything left in the order's upload folder; never a path another, not-due order uses) and `mark_order_files_purged(ids, days, files)` (rechecks, sets `orders.files_purged_at`, logs a `files_purged` event; reruns are no-ops). `/api/cron/cleanup-uploads` runs it after the orphan cleanup through `purgeExpiredOrderFiles` (`src/lib/retention.ts`): deletes in Storage first, marks only orders whose files all went, bounded per run. The order record and lines stay; the order page shows "Photos deleted on <date> (retention policy)" and the zip route answers 410.
- WhatsApp status messages (`docs/WHATSAPP.md`, setup in `DEPLOY.md` §2a): after `update_order_status` succeeds, the status route calls `notifyOrderStatus` (`src/lib/whatsapp/`), which queues the Arabic template message in `whatsapp_outbox` (one row per order and event) and sends it through `drainOutbox` (`sender.ts`). `20261210300000_whatsapp_sending.sql` adds `orders.whatsapp_opt_in` (only `true` sends; staff set it on the order page), the states pending/sending/sent/delivered/read/failed/logged/skipped and service-role RPCs to claim rows (`whatsapp_claim_outbox`, one sender per row), record results with backoff and give-up (`whatsapp_record_attempt`) and apply webhook receipts (`whatsapp_apply_status`). `WHATSAPP_PROVIDER=meta` uses the Cloud API (`meta.ts`); unset = log-only. `/api/whatsapp/webhook` (signed by Meta) and `/api/cron/whatsapp-outbox` (CRON_SECRET) complete it. Staff can always "Send on WhatsApp" by hand from the order page. Messaging never blocks a status change.
- Online payments (`docs/PAYMENTS.md`, migration `20261210200000_order_payments.sql`): `order_payments` (one row per Paymob attempt, staff read all columns but `client_secret`/`last_callback`). Service-role RPCs `start_order_payment(code)` (amount from `orders.total`, reuses a valid pending intention), `attach_payment_intention`, `fail_payment_start`, `record_payment_callback` (idempotent; wrong amount or second payment → `review`); anon RPC `order_payment_public(code)`. Public routes (no login, 404 without `PAYMOB_*` env): `POST /api/pay/paymob/start` (form `code`, 303 to Paymob or back to the website) and `POST /api/pay/paymob/webhook` (HMAC-SHA512 verified, `src/lib/payments/`). `submit_order` is untouched. The order page shows an "Online payment" card.
- Local dev: `npx supabase start` (Docker) applies migrations and `seed.sql` (includes sample order `MS-SAMPLE23`); `.env.local` points at the local stack; `node --env-file=.env.local scripts/seed-users.mjs` creates the test staff logins.

### Key Business Rules
- Stock can go negative (no hard floor)
- Default low-stock threshold: 3 units (configurable per-product or via global `settings` table)
- Invoice numbers: `INV-YYYYMMDD-000001` (generated by `next_invoice_number()`)
- Payment status: `paid` | `partially_paid` | `unpaid` (auto-derived from `paid_amount` vs `total`)

### UX principles (apply to every screen and new feature)
Staff use this all day, often on a phone at the counter. Check new work against:
- **Fitts's law:** primary actions are big (44px+) and easy to reach; destructive ones are smaller and apart from them.
- **Hick's law:** few choices per screen; sensible defaults (e.g. today's date, "paid in full").
- **Jakob's law:** keep the patterns this app already uses (list → detail, chips for status, modal to confirm). Don't invent new ones per screen.
- **Postel's law:** accept messy input (Arabic digits, phone formats, spaces) and store it clean.
- **Doherty threshold:** anything slower than ~400ms shows progress or a disabled "Saving..." state.
- **Goal-gradient / peak-end:** multi-step flows show where the user is and end with a clear result (toast + link to what was created).
- **Von Restorff:** one `btn primary` per area; secondary actions are `btn` or `btn ghost`, danger actions `btn danger`.
- **Tesler's law:** business rules live in the database functions, not in what staff have to remember.
- Frameworks: Nielsen's 10 heuristics for reviews; WCAG 2.2 AA (contrast, labels, focus, errors next to the field). The customer-facing site's full version is in `../mystudio-web/CLAUDE.md`.

### Styling
All styles in `src/app/globals.css`. Key CSS variables:
- `--bg-base`, `--bg-surface`, `--bg-surface-2` — background layers
- `--accent-500` — primary blue (`#1a63d1`)
- `--success-500`, `--warning-500`, `--danger-500` — status colors
- `--text-strong`, `--text-body`, `--text-muted` — text hierarchy

Fonts: Manrope (display/headings) + Source Sans 3 (body), loaded via `next/font/google` in `src/app/layout.tsx`.

## Environment Variables

```
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=       # Server-only, never expose to client
APP_CURRENCY=EGP
APP_TIMEZONE=Africa/Cairo
MYST_SEED_PASSWORD=              # Only needed for seed:users script
```
