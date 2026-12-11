# Online payments (Paymob)

Customers of the website (`mystudio-web`) can pay an order online with Paymob's Unified Checkout (cards and
mobile wallets, whatever integrations the merchant account has). Pay at pickup and cash on delivery stay as
they were. Everything is off until the keys below are set here **and** the website's
`NEXT_PUBLIC_ONLINE_PAYMENTS_ENABLED` flag is turned on.

Built against Paymob's docs at https://developers.paymob.com/paymob-docs (Create Intention, Unified Checkout
(Redirection), Transaction callbacks, HMAC Transaction Callback; read 2026-12-10).

## Flow

1. The customer sends the order on `/order/checkout` as before (`submit_order`, unchanged). If they chose
   "pay online", the website then posts a plain form `code=<order code>` to
   `POST /api/pay/paymob/start` here.
2. `start_order_payment` (service role) locks the order, refuses closed/paid orders, and creates attempt
   `order_payments` row `<code>-<n>` with the amount from `orders.total`. A pending intention that is still
   valid is reused instead (refresh/double click).
3. myst calls Paymob `POST https://accept.paymob.com/v1/intention/` (`Authorization: Token <secret key>`) with
   the amount in piastres, the integration ids, `special_reference = <code>-<n>`,
   `notification_url = <MYST_PUBLIC_URL>/api/pay/paymob/webhook` and
   `redirection_url = <WEBSITE_URL>/order/<code>?pay=return`, then redirects (303) the browser to
   `https://eg.checkout.paymob.com/?publicKey=…&clientSecret=…`. Errors redirect to the tracking page with
   `?pay=error&reason=…`.
4. Paymob posts the transaction to the webhook. myst recomputes HMAC-SHA512 over Paymob's 20 documented fields
   with `PAYMOB_HMAC_SECRET` and rejects anything that doesn't match (401). Verified callbacks go to
   `record_payment_callback`, which is idempotent: only a successful, non-pending transaction for exactly the
   expected amount and currency marks the attempt `paid`; a wrong amount or a second payment for the same order
   becomes `review`; a paid attempt never goes back; refunds/voids mark it `refunded`.
5. The customer lands on `/order/<code>?pay=return`. The website shows the state from the database
   (`order_payment_public`, anon) and refreshes every few seconds while it is still pending. The browser's
   query string is never trusted.

Staff see the attempt on the order page (status, amount, card/wallet, Paymob transaction and order ids) and
`payment_*` lines in History. When confirming an invoice for a paid order, keep "Paid in full" ticked.

## Statuses (`order_payments.status`)

`starting` → `pending` → `paid` | `failed`; `paid` → `refunded`; `review` = money arrived but a person must
check it in the Paymob dashboard (wrong amount, or the order was already paid by another attempt: refund one).

## Going live (owner)

1. Open a Paymob merchant account (KYC). In the dashboard, get the **test** secret key, public key, HMAC secret
   and the integration ids for online card and mobile wallet (Developers → Payment Integrations).
2. Set in Vercel (myst): `PAYMOB_SECRET_KEY`, `PAYMOB_PUBLIC_KEY`, `PAYMOB_HMAC_SECRET`,
   `PAYMOB_INTEGRATION_IDS` (comma-separated), `PAYMOB_BILLING_EMAIL`, `MYST_PUBLIC_URL`, `WEBSITE_URL`.
3. Set on the website: `NEXT_PUBLIC_ONLINE_PAYMENTS_ENABLED=true` and
   `NEXT_PUBLIC_PAYMENTS_START_URL=<MYST_PUBLIC_URL>/api/pay/paymob/start`.
4. In Paymob, the transaction processed callback URL can also be set per integration to
   `<MYST_PUBLIC_URL>/api/pay/paymob/webhook` (each intention already sends it as `notification_url`).
5. Pay a test order with Paymob's test card / wallet (Test Credentials page), check it turns "Paid online" on
   both the tracking page and the staff order page, then switch to the live keys and live integration ids.

## Not done yet

- No server-side fallback if a callback never arrives: Paymob's Transaction Inquiry API needs an auth token
  from the legacy API key; until then staff check the Paymob dashboard for an attempt stuck on "Waiting".
- Refunds are made in the Paymob dashboard; the callback then marks the attempt refunded.
- `confirm_order_to_invoice` still takes the paid amount from the staff modal.
