import {
  checkoutUrl,
  createIntention,
  parseTransaction,
  verifyTransactionHmac,
  type IntentionInput,
  type PaymobConfig,
} from "./paymob";

/** The subset of the Supabase client the payment flow needs (service role). Injectable for tests. */
export type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

/** start_order_payment errors the website knows how to explain; anything else is "error". */
const KNOWN_START_ERRORS = new Set(["order_not_found", "order_closed", "nothing_to_pay", "already_paid", "too_many_attempts"]);

type StartRow = {
  reuse: boolean;
  payment_id: string;
  client_secret?: string;
  special_reference: string;
  code: string;
  amount_cents?: number;
  customer_name?: string;
  customer_phone?: string;
};

/**
 * Customer pressed "pay online": find or create the attempt in the database (amount from the order),
 * create the Paymob intention, and return where to send the browser. Always returns a redirect: Paymob's
 * checkout on success, otherwise the website's tracking page with a reason.
 */
export async function startPayment(
  config: PaymobConfig,
  code: string,
  rpc: Rpc,
  fetchImpl: typeof fetch = fetch
): Promise<{ redirect: string; outcome: string }> {
  const back = (reason: string) => ({
    redirect: `${config.websiteUrl}/order/${encodeURIComponent(code)}?pay=error&reason=${reason}`,
    outcome: reason,
  });

  const { data, error } = await rpc("start_order_payment", { p_code: code, p_provider: "paymob" });
  if (error) return back(KNOWN_START_ERRORS.has(error.message) ? error.message : "error");
  const row = data as StartRow;

  if (row.reuse && row.client_secret) {
    return { redirect: checkoutUrl(config, row.client_secret), outcome: "reused" };
  }

  const input: IntentionInput = {
    code: row.code,
    specialReference: row.special_reference,
    amountCents: Number(row.amount_cents),
    customerName: row.customer_name ?? "",
    customerPhone: row.customer_phone ?? "",
  };
  try {
    const intention = await createIntention(config, input, fetchImpl);
    const attached = await rpc("attach_payment_intention", {
      p_payment_id: row.payment_id,
      p_intention_id: intention.intentionId,
      p_provider_order_id: intention.providerOrderId,
      p_client_secret: intention.clientSecret,
      p_expires_at: intention.expiresAt.toISOString(),
    });
    if (attached.error) throw new Error(`attach: ${attached.error.message}`);
    return { redirect: checkoutUrl(config, intention.clientSecret), outcome: "created" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await rpc("fail_payment_start", { p_payment_id: row.payment_id, p_error: message });
    console.error(`[paymob] could not start payment for ${row.code}: ${message}`);
    return back("unavailable");
  }
}

export type WebhookResult = { status: number; body: Record<string, unknown> };

/**
 * Paymob's transaction processed callback (POST JSON, hmac in the query string).
 * Only an HMAC-verified TRANSACTION reaches the database; the amount and outcome are checked there
 * against the attempt. Card-token and other callback types are acknowledged and ignored.
 */
export async function handleWebhook(
  config: PaymobConfig,
  payload: unknown,
  hmacFromQuery: string | null,
  rpc: Rpc
): Promise<WebhookResult> {
  if (!payload || typeof payload !== "object") return { status: 400, body: { error: "invalid_body" } };
  const body = payload as Record<string, unknown>;
  if (body.type !== "TRANSACTION") return { status: 200, body: { result: "ignored_type" } };
  const obj = body.obj;
  if (!obj || typeof obj !== "object") return { status: 400, body: { error: "invalid_body" } };

  const hmac = hmacFromQuery ?? (typeof body.hmac === "string" ? body.hmac : null);
  if (!verifyTransactionHmac(obj, hmac, config.hmacSecret)) {
    console.warn("[paymob] webhook with an invalid HMAC was rejected");
    return { status: 401, body: { error: "invalid_hmac" } };
  }

  const t = parseTransaction(obj as Record<string, unknown>);
  const { data, error } = await rpc("record_payment_callback", {
    p_special_reference: t.specialReference,
    p_provider_order_id: t.providerOrderId,
    p_transaction_id: t.transactionId,
    p_amount_cents: t.amountCents,
    p_currency: t.currency,
    p_success: t.success,
    p_pending: t.pending,
    p_refunded: t.refunded,
    p_voided: t.voided,
    p_source_type: t.sourceType,
    p_source_sub_type: t.sourceSubType,
    p_source_pan: t.sourcePan,
    p_payload: obj,
  });
  // 500 makes Paymob retry later; the RPC is idempotent, so a retry is safe.
  if (error) {
    console.error(`[paymob] record_payment_callback failed: ${error.message}`);
    return { status: 500, body: { error: "db_error" } };
  }
  return { status: 200, body: (data as Record<string, unknown>) ?? {} };
}
