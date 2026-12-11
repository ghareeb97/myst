import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Paymob (Accept) Egypt, Intention API + Unified Checkout. Server only: the secret key and the HMAC
 * secret never leave myst. Built against https://developers.paymob.com/paymob-docs (llms.txt, checked
 * 2026-12-10): "Create Intention", "Unified Checkout (Redirection)", "Transaction callbacks" and
 * "HMAC Transaction Callback".
 */

export type PaymobConfig = {
  secretKey: string;
  publicKey: string;
  hmacSecret: string;
  integrationIds: number[];
  apiBase: string;
  checkoutBase: string;
  billingEmail: string;
  /** myst's public origin, for Paymob's server-to-server callback. */
  mystUrl: string;
  /** The website's origin: the customer comes back here, and errors send them here. */
  websiteUrl: string;
};

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** null when any required variable is missing: the payment routes then answer 404, so nothing is exposed. */
export function paymobConfig(env: NodeJS.ProcessEnv = process.env): PaymobConfig | null {
  const secretKey = env.PAYMOB_SECRET_KEY?.trim();
  const publicKey = env.PAYMOB_PUBLIC_KEY?.trim();
  const hmacSecret = env.PAYMOB_HMAC_SECRET?.trim();
  const integrationIds = (env.PAYMOB_INTEGRATION_IDS ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const mystUrl = env.MYST_PUBLIC_URL?.trim();
  const websiteUrl = env.WEBSITE_URL?.trim();
  if (!secretKey || !publicKey || !hmacSecret || !integrationIds.length || !mystUrl || !websiteUrl) return null;
  return {
    secretKey,
    publicKey,
    hmacSecret,
    integrationIds,
    apiBase: trimSlash(env.PAYMOB_API_BASE?.trim() || "https://accept.paymob.com"),
    checkoutBase: trimSlash(env.PAYMOB_CHECKOUT_BASE?.trim() || "https://eg.checkout.paymob.com"),
    billingEmail: env.PAYMOB_BILLING_EMAIL?.trim() || "orders@mystudioeg.com",
    mystUrl: trimSlash(mystUrl),
    websiteUrl: trimSlash(websiteUrl),
  };
}

// ── HMAC ──────────────────────────────────────────────────────────────────────

/**
 * Keys of the transaction callback HMAC, in Paymob's documented (lexicographic) order.
 * For the processed (POST) callback the id is obj.id and the order is obj.order.id.
 */
export const TRANSACTION_HMAC_KEYS = [
  "amount_cents",
  "created_at",
  "currency",
  "error_occured",
  "has_parent_transaction",
  "id",
  "integration_id",
  "is_3d_secure",
  "is_auth",
  "is_capture",
  "is_refunded",
  "is_standalone_payment",
  "is_voided",
  "order.id",
  "owner",
  "pending",
  "source_data.pan",
  "source_data.sub_type",
  "source_data.type",
  "success",
] as const;

function readPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  // order can arrive as an object ({id: …}) or, in some payloads, as the bare id.
  if (path === "order.id" && cur === undefined && obj && typeof obj === "object") {
    const order = (obj as Record<string, unknown>).order;
    if (typeof order === "number" || typeof order === "string") return order;
  }
  return cur;
}

/** Booleans as lowercase "true"/"false" (as JSON has them), numbers as written, missing values as "". */
function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/** The string Paymob signs for a transaction processed callback's `obj`. */
export function transactionHmacString(obj: unknown): string {
  return TRANSACTION_HMAC_KEYS.map((key) => stringify(readPath(obj, key))).join("");
}

export function hmacSha512(message: string, secret: string): string {
  return createHmac("sha512", secret).update(message, "utf8").digest("hex");
}

/** Constant-time check of the hmac Paymob sent (hex, any case) against our own. */
export function verifyTransactionHmac(obj: unknown, receivedHmac: string | null | undefined, secret: string): boolean {
  if (!receivedHmac || !/^[0-9a-f]{128}$/i.test(receivedHmac.trim())) return false;
  const expected = Buffer.from(hmacSha512(transactionHmacString(obj), secret), "hex");
  const given = Buffer.from(receivedHmac.trim().toLowerCase(), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ── Callback parsing ──────────────────────────────────────────────────────────

export type ParsedTransaction = {
  specialReference: string | null;
  providerOrderId: string | null;
  transactionId: string | null;
  amountCents: number | null;
  currency: string | null;
  success: boolean;
  pending: boolean;
  refunded: boolean;
  voided: boolean;
  sourceType: string | null;
  sourceSubType: string | null;
  sourcePan: string | null;
};

const str = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export function parseTransaction(obj: Record<string, unknown>): ParsedTransaction {
  const order = obj.order && typeof obj.order === "object" ? (obj.order as Record<string, unknown>) : null;
  const source = obj.source_data && typeof obj.source_data === "object" ? (obj.source_data as Record<string, unknown>) : {};
  const cents = Number(obj.amount_cents);
  return {
    specialReference: str(order?.merchant_order_id),
    providerOrderId: str(order ? order.id : obj.order),
    transactionId: str(obj.id),
    amountCents: Number.isSafeInteger(cents) ? cents : null,
    currency: str(obj.currency),
    success: obj.success === true,
    pending: obj.pending === true,
    refunded: obj.is_refunded === true,
    voided: obj.is_voided === true,
    sourceType: str(source.type),
    sourceSubType: str(source.sub_type),
    sourcePan: str(source.pan),
  };
}

// ── Create Intention ──────────────────────────────────────────────────────────

export type IntentionInput = {
  code: string;
  specialReference: string;
  amountCents: number;
  customerName: string;
  /** Local Egyptian mobile, e.g. 01001234567 (as orders store it). */
  customerPhone: string;
};

export type Intention = { intentionId: string; providerOrderId: string | null; clientSecret: string; expiresAt: Date };

export class PaymobError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "PaymobError";
  }
}

/** Seconds an intention stays payable. */
export const INTENTION_LIFETIME_S = 3600;

export function intentionBody(config: PaymobConfig, input: IntentionInput) {
  const words = input.customerName.trim().split(/\s+/).filter(Boolean);
  const first = (words[0] ?? "Customer").slice(0, 50);
  const last = (words.slice(1).join(" ") || "-").slice(0, 50);
  const phone = /^01\d{9}$/.test(input.customerPhone) ? `+2${input.customerPhone}` : input.customerPhone;
  return {
    amount: input.amountCents,
    currency: "EGP",
    payment_methods: config.integrationIds,
    items: [{ name: `My Studio order ${input.code}`.slice(0, 50), amount: input.amountCents, quantity: 1 }],
    billing_data: {
      first_name: first,
      last_name: last,
      phone_number: phone,
      email: config.billingEmail,
      apartment: "NA",
      floor: "NA",
      building: "NA",
      street: "NA",
      city: "Alexandria",
      state: "Alexandria",
      country: "EG",
    },
    special_reference: input.specialReference,
    expiration: INTENTION_LIFETIME_S,
    notification_url: `${config.mystUrl}/api/pay/paymob/webhook`,
    redirection_url: `${config.websiteUrl}/order/${encodeURIComponent(input.code)}?pay=return`,
    extras: { order_code: input.code },
  };
}

/** POST {apiBase}/v1/intention/ with `Authorization: Token <secret key>`. fetchImpl is injectable for tests. */
export async function createIntention(
  config: PaymobConfig,
  input: IntentionInput,
  fetchImpl: typeof fetch = fetch,
  now: () => Date = () => new Date()
): Promise<Intention> {
  let response: Response;
  try {
    response = await fetchImpl(`${config.apiBase}/v1/intention/`, {
      method: "POST",
      headers: { Authorization: `Token ${config.secretKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(intentionBody(config, input)),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new PaymobError(`network: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await response.text();
  if (!response.ok) throw new PaymobError(`http_${response.status}: ${text.slice(0, 200)}`, response.status);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new PaymobError("invalid_json");
  }
  const clientSecret = str(data.client_secret);
  const intentionId = str(data.id);
  if (!clientSecret || !intentionId) throw new PaymobError("missing_client_secret");
  return {
    intentionId,
    providerOrderId: str(data.intention_order_id),
    clientSecret,
    expiresAt: new Date(now().getTime() + INTENTION_LIFETIME_S * 1000),
  };
}

export function checkoutUrl(config: PaymobConfig, clientSecret: string): string {
  const q = new URLSearchParams({ publicKey: config.publicKey, clientSecret });
  return `${config.checkoutBase}/?${q.toString()}`;
}

/** Order codes look like MS-XXXXXXXX; anything else never reaches the database. */
export function normalizeOrderCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return /^MS-[A-Z0-9]{4,16}$/.test(code) ? code : null;
}
