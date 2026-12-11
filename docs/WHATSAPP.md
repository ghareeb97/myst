# WhatsApp status messages to customers

Online-order customers hear from us when their order moves on (mystudio-web PRD §5.6), so they don't have to keep checking the tracking page. This file explains how the messages flow. The owner's setup at Meta, the env vars and the template texts to submit are in **`DEPLOY.md` §2a**.

## Flow

1. Staff press **Mark in progress / ready / delivered** or **Cancel order** on `/dashboard/orders/[id]`.
2. `POST /api/orders/[id]/status` calls `update_order_status` (unchanged). Once that succeeds, it calls `notifyOrderStatus` (`src/lib/whatsapp/notify.ts`).
3. `enqueueStatusMessage` (`src/lib/whatsapp/sender.ts`) builds the Arabic template message (`messages.ts`) and stores it in **`public.whatsapp_outbox`**, one row per order and event (a double click never queues it twice):
   - `pending` when the customer agreed to WhatsApp (`orders.whatsapp_opt_in = true`),
   - `skipped` when they didn't (null = not asked, false = said no),
   - `failed` when the phone isn't an Egyptian mobile number.
4. `drainOutbox` sends it right away: `whatsapp_claim_outbox` hands the row to exactly one sender (`FOR UPDATE SKIP LOCKED`, a claim token, the attempt counted), the provider sends it, and `whatsapp_record_attempt` stores the result:
   - **sent** with Meta's message id (`wamid…`),
   - **logged** with the log-only provider,
   - **pending** again after a temporary error (rate limit, Meta outage, connection never opened), next try after 1, 2, 4 … minutes (at most 6 hours),
   - **failed** on a permanent error (template not approved, expired token, not a WhatsApp number …) or once `WHATSAPP_MAX_ATTEMPTS` (default 5) tries are used up. The reason is stored for staff.
5. After the response, the status route runs one more drain in the background (`after()`): due retries plus the **"we got your order"** message for new website orders whose customer agreed (`whatsapp_orders_needing_received_message`, orders up to 2 days old). Website orders don't pass through this server, so this is where they are picked up.
6. `/api/cron/whatsapp-outbox` runs the same drain from `vercel.json` (daily on Hobby; every 5 minutes on Pro, see DEPLOY.md).
7. Meta calls **`/api/whatsapp/webhook`** with delivery receipts. The route checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `WHATSAPP_APP_SECRET`) and applies each status with `whatsapp_apply_status`: it only moves forward (sent → delivered → read; read may come without delivered), duplicates and late arrivals are harmless, and `failed` after sending (undeliverable) marks the row failed with Meta's reason. The GET handler answers Meta's subscription check with `WHATSAPP_WEBHOOK_VERIFY_TOKEN`.

A messaging problem never blocks or undoes the status change.

### Never sending twice

- The unique `(order_id, event)` key: one message per status change, however many times it is pressed.
- The claim: a row is sent only by the sender that claimed it, and only that sender's claim token can record the result.
- A request that may have reached Meta (timeout, broken connection, a sender that died mid-send and left the row `sending` for over 2 minutes) is **not retried**. The row is marked failed with "may or may not have been delivered", and staff check the chat before sending by hand.

## Staff order page

The **Customer messages** card shows the consent state with one button ("Customer agreed" / "Stop WhatsApp updates", logged in the order history; saying no also skips anything still queued), then each message with its state: Queued (with the retry time and last error), Sending, Sent, Delivered, Read, Failed (with the reason), "Not sent: WhatsApp not connected" or "Not sent: no WhatsApp consent". For failed and not-sent rows, **Send on WhatsApp** opens `wa.me/<customer>` with the same text plus the tracking link, for sending by hand from the studio phone.

## Consent

Meta requires opt-in before a business messages someone. Nothing recorded it before this change, so `orders.whatsapp_opt_in` was added and starts as null ("not asked"). Only `true` sends automatically. Today staff set it from the order page (for example after asking on the phone). **Follow-up:** the website's checkout should ask ("ابعتولي تحديثات الطلب على واتساب") and pass the answer to `submit_order` so it is stored on the order. That is a change to `submit_order` and the website, not done here.

## Templates

Six Utility templates in Arabic, one per message (`STATUS_TEMPLATES` in `messages.ts`; texts and the "تابع الطلب" URL button in DEPLOY.md §2a). Body parameters: `{{1}}` first name, `{{2}}` order code, `{{3}}` total (ready messages only). The button's dynamic URL suffix is the order code (`<website>/order/{{1}}`), which is Meta's recommended way to send a link. Meta rejects templates whose body starts or ends with a variable; a unit test guards that.

## Database

- `20261123100000_whatsapp_outbox.sql`: the outbox table (staff read-only, service-role writes, no anon access).
- `20261210300000_whatsapp_sending.sql`: `orders.whatsapp_opt_in`, the new states and columns (`next_attempt_at`, `claim_token`, `claimed_at`, `delivered_at`, `read_at`, `failed_at`, `button_params`, `tracking_url`), event `new`, and the service-role RPCs `set_order_whatsapp_opt_in`, `whatsapp_claim_outbox`, `whatsapp_record_attempt`, `whatsapp_apply_status`, `whatsapp_orders_needing_received_message`. pgTAP: `supabase/tests/whatsapp_sending_test.sql`.

Production: apply with the other pending migrations (`supabase db push`).
