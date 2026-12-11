# Myst Deployment Runbook

## 1) Prerequisites

- Supabase project (production)
- Vercel project connected to repository
- Custom domain (optional)

## 2) Environment Variables

Set these in Vercel Project Settings -> Environment Variables:

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Your Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key (server-only) |
| `APP_CURRENCY` | `EGP` |
| `APP_TIMEZONE` | `Africa/Cairo` |
| `CRON_SECRET` | Long random string. Vercel Cron sends it to `/api/cron/cleanup-uploads` (daily, see `vercel.json`), which deletes website uploads no order uses after 24 hours and, for photo retention, the files of orders delivered or cancelled more than `RETENTION_DAYS` ago. Without it the route refuses to run. |
| `RETENTION_DAYS` | Optional. Days to keep customer photos after an order is delivered or cancelled, default `90` (legal basics, Egypt PDPL 151/2020). A whole number, 1 or more; anything else falls back to 90. The daily `/api/cron/cleanup-uploads` run then deletes that order's files from Storage (at most 200 orders per run, the rest next day), keeps the order record, sets `orders.files_purged_at` and adds a "Photos deleted" line to the order's history. The order page then says "Photos deleted on <date> (retention policy)" and the zip download answers 410. Deleted files cannot be restored, so lowering the value deletes more on the next run. |
| `WHATSAPP_PROVIDER` | Leave unset (or `log`) until the Meta setup in section 2a is done: customer status messages are then stored and logged, not sent, and staff send them by hand from the order page. Set to `meta` to send through the WhatsApp Business Cloud API. `meta` without its two credentials below also stays log-only (with a warning in the logs). |
| `PAYMOB_SECRET_KEY`, `PAYMOB_PUBLIC_KEY`, `PAYMOB_HMAC_SECRET`, `PAYMOB_INTEGRATION_IDS` | Online payments (Paymob). Leave unset until the owner has a merchant account: the public routes `/api/pay/paymob/start` and `/api/pay/paymob/webhook` then answer 404. Integration ids are comma-separated. See `docs/PAYMENTS.md`. |
| `PAYMOB_BILLING_EMAIL` | Email sent to Paymob as billing email (customers don't give one), e.g. the studio's address. |
| `MYST_PUBLIC_URL` | This app's public origin, e.g. `https://myst.vercel.app`. Paymob posts payment callbacks to `<MYST_PUBLIC_URL>/api/pay/paymob/webhook`. |
| `WEBSITE_URL` | The website's origin, e.g. `https://mystudioeg.com`. Customers return to `<WEBSITE_URL>/order/<code>` after paying. |

### 2a) WhatsApp Business Cloud API (Meta)

Only needed when `WHATSAPP_PROVIDER=meta`. All of these are **server-only**: never give them a `NEXT_PUBLIC_` prefix.

| Variable | Value |
|---|---|
| `WHATSAPP_ACCESS_TOKEN` | Permanent token of a **System User** in Meta Business Settings with the app assigned and the permissions `whatsapp_business_messaging` and `whatsapp_business_management`. The temporary token on the app's "API Setup" page expires after 24 hours: use it only for a first test. |
| `WHATSAPP_PHONE_NUMBER_ID` | The **Phone number ID** (digits) shown in the Meta app under WhatsApp > API Setup. Not the phone number itself. |
| `WHATSAPP_APP_SECRET` | Meta app > App settings > Basic > **App secret**. Used to check the `X-Hub-Signature-256` signature on every webhook call; without it the webhook refuses all calls. |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Any long random string you choose. Enter the same value as the webhook's "Verify token" in Meta (below). |
| `WHATSAPP_API_VERSION` | Optional. Graph API version, default `v27.0`. |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Optional. Language code of the approved templates, default `ar`. Must match exactly what the templates were created in (for example `ar_EG` if you choose Arabic (Egypt)). |
| `WHATSAPP_TEMPLATE_RECEIVED`, `WHATSAPP_TEMPLATE_IN_PROGRESS`, `WHATSAPP_TEMPLATE_READY_PICKUP`, `WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY`, `WHATSAPP_TEMPLATE_DELIVERED`, `WHATSAPP_TEMPLATE_CANCELLED` | Optional. Only if Meta makes you use other template names than the defaults in the table below (lowercase letters, digits, underscores). |
| `WHATSAPP_TRACKING_BUTTON` | Optional. Default `on`: messages include the order code for the templates' "تابع الطلب" button. Set `off` only if the templates were approved **without** that button, otherwise Meta rejects every message. |
| `WHATSAPP_MAX_ATTEMPTS` | Optional. Tries per message before giving up on temporary errors (rate limits, Meta outages), default `5`. Waits 1, 2, 4, 8 … minutes between tries (at most 6 hours). |
| `MYSTUDIO_WEBSITE_URL` | The public website's address, e.g. `https://mystudio.example`. Used for the tracking link in messages staff send by hand. |

**Owner's steps at Meta** (one time):

1. Create a Meta Business portfolio for My Studio and a Meta app (type "Business") with the **WhatsApp** product. Complete **business verification** (business documents) to lift the low starting limits.
2. Add the phone number that will send the messages. It must not be in use in the WhatsApp or WhatsApp Business phone app (moving the studio's current number to the API means that phone can't use WhatsApp any more; many shops use a second number). Set its display name to ماي ستوديو / My Studio and wait for the name to be approved.
3. Add a payment method in WhatsApp Manager. Since July 2025 Meta charges per delivered template message by category (Utility) and country (Egypt). Meta's docs say utility templates sent inside an open 24-hour chat, free until then, are charged from 1 October 2026. Check the current Egypt rate on Meta's pricing page before going live.
4. Submit the six templates in the table below in WhatsApp Manager > Message templates: category **Utility**, language **Arabic** (`ar`), the body text exactly as written, and a **URL button** "تابع الطلب" of type *Dynamic* with URL `https://<website>/order/{{1}}` (example value `MS-ABC12345`). Wait for each to be **Approved**.
5. Create a System User (Business Settings > Users > System users), assign it the app and the WhatsApp account, and generate a token that never expires with `whatsapp_business_messaging` and `whatsapp_business_management`. That is `WHATSAPP_ACCESS_TOKEN`.
6. In the app's WhatsApp > Configuration, set the **webhook**: callback URL `https://<myst domain>/api/whatsapp/webhook`, verify token = `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, then **subscribe to the `messages` field**. (The env vars must already be deployed, because Meta checks the URL when you save.)
7. Deploy with `WHATSAPP_PROVIDER` unset first and check that status changes create messages on the order page. Then set `WHATSAPP_PROVIDER=meta`, redeploy, tick "Customer agreed" on a test order with a staff member's own number, move it along, and check the message arrives and the order page shows Sent → Delivered → Read.

**Templates to submit** (source of truth: `STATUS_TEMPLATES` in `src/lib/whatsapp/messages.ts`; keep both in sync). `{{1}}` = customer's first name, `{{2}}` = order code, `{{3}}` = total in pounds. Each has the "تابع الطلب" URL button described above.

| Template name | Sent when | Body text |
|---|---|---|
| `order_received` | New website order (customer agreed to WhatsApp) | أهلاً {{1}}، استلمنا طلبك {{2}} في ماي ستوديو. هنراجعه ونبعتلك رسالة أول ما نبدأ نجهّزه. |
| `order_in_progress` | Marked in progress | أهلاً {{1}}، بنجهّز طلبك {{2}} دلوقتي في ماي ستوديو. هنبعتلك رسالة أول ما يجهز. |
| `order_ready_pickup` | Marked ready, pickup order | أهلاً {{1}}، طلبك {{2}} جاهز تستلمه من ماي ستوديو: 47 شارع عمر لطفي، كامب شيزار، قدام محطة الترام. مفتوح من 9:30 ص لـ 10 م. الإجمالي {{3}} ج.م تدفعه وانت بتستلم. |
| `order_out_for_delivery` | Marked ready, delivery order | أهلاً {{1}}، طلبك {{2}} خرج للتوصيل. الإجمالي {{3}} ج.م تدفعه عند الاستلام. |
| `order_delivered` | Marked delivered | أهلاً {{1}}، طلبك {{2}} اتسلّم. شكراً إنك اخترت ماي ستوديو، مستنيينك تاني. |
| `order_cancelled` | Cancelled | أهلاً {{1}}، طلبك {{2}} اتلغى. لو عندك أي سؤال رد على الرسالة دي. |

Example values for Meta's review: `{{1}}` = منى, `{{2}}` = MS-ABC12345, `{{3}}` = 285.

**Consent.** Meta requires the customer's opt-in before a business messages them. Only orders marked "customer agreed" (`orders.whatsapp_opt_in = true`) are messaged automatically. Today staff set it on the order page; until the website's checkout records it, website orders start as "not asked" and nothing is sent to them automatically (staff can still send by hand).

**Sending schedule.** Each status change sends its message right away, and then sends anything else that is due (retries and "we got your order" messages). `vercel.json` also runs `/api/cron/whatsapp-outbox` once a day (needs `CRON_SECRET`), which is all the Vercel Hobby plan allows. On Vercel Pro, change its schedule to `*/5 * * * *` so retries and "order received" messages go out within minutes even when nobody changes a status. Any scheduler can also call it: `GET /api/cron/whatsapp-outbox` with `Authorization: Bearer <CRON_SECRET>`.
## 3) Apply Database Migration

From your local machine with Supabase CLI authenticated:

```bash
supabase link --project-ref <PROJECT_REF>
supabase db push
```

This applies:

- Schema, enums, constraints
- RLS policies
- SQL functions (`create_invoice`, `void_invoice`, `update_invoice_payment`)
- Default settings row

## 4) Seed Employee Accounts (3 users)

Run:

```bash
MYST_SEED_PASSWORD='ChangeMe!123' npm run seed:users
```

Users created:

- `manager@myst.local` (manager)
- `sales1@myst.local` (sales)
- `sales2@myst.local` (sales)

Change passwords immediately in production.

## 5) Vercel Deployment

1. Import repository in Vercel.
2. Set all environment variables for `Production`, `Preview`, and `Development`.
3. Set production branch to `main`.
4. Deploy.

Vercel automatically creates:

- Preview deployments on pull requests
- Production deployments on merges to `main`

## 6) Post-Deploy Smoke Tests

1. Login with manager and sales accounts.
2. Create products (manager).
3. Create invoice (sales) and verify stock deduction.
4. Confirm stock can go negative.
5. Verify low-stock page and dashboard low-stock count.
6. Set paid amount to 0 and verify status becomes `Unpaid`.
7. Set partial paid amount and verify `Partially Paid`.
8. Void invoice (manager) and verify stock is restored.

## 7) Backups and Monitoring

- Enable Supabase backups / PITR.
- Monitor:
  - Supabase logs (database/auth errors)
  - Vercel function logs (API route failures)

## 8) Rollback Guidance

- Database rollback: use migration rollback strategy or restore from backup.
- App rollback: redeploy previous Vercel deployment from dashboard.
