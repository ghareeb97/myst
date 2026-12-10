import { describe, expect, it, vi } from "vitest";
import {
  checkoutUrl,
  createIntention,
  hmacSha512,
  normalizeOrderCode,
  parseTransaction,
  paymobConfig,
  PaymobError,
  transactionHmacString,
  verifyTransactionHmac,
  type PaymobConfig,
} from "./paymob";

/**
 * The transaction from Paymob's "HMAC Transaction Callback" page
 * (developers.paymob.com/paymob-docs/webhook-callbacks-and-hmac/hmac/hmac-transaction-callback), rebuilt
 * as the processed callback's `obj`. The page documents the concatenated string; its sample hash was made
 * with the merchant's own HMAC secret, which is not published, so the hash itself is checked against
 * Node's HMAC-SHA512 with a test secret.
 */
const DOC_OBJ = {
  id: 192036465,
  pending: false,
  amount_cents: 100000,
  success: true,
  is_auth: false,
  is_capture: false,
  is_standalone_payment: true,
  is_voided: false,
  is_refunded: false,
  is_3d_secure: true,
  integration_id: 4097558,
  has_parent_transaction: false,
  order: { id: 217503754, merchant_order_id: "MS-ABCD2345-1" },
  created_at: "2024-06-13T11:33:44.592345",
  currency: "EGP",
  error_occured: false,
  owner: 302852,
  source_data: { type: "card", pan: "2346", sub_type: "MasterCard" },
};
const DOC_STRING =
  "1000002024-06-13T11:33:44.592345EGPfalsefalse1920364654097558truefalsefalsefalsetruefalse217503754302852false2346MasterCardcardtrue";

const SECRET = "test_hmac_secret";

const config: PaymobConfig = {
  secretKey: "egy_sk_test_x",
  publicKey: "egy_pk_test_y",
  hmacSecret: SECRET,
  integrationIds: [111, 222],
  apiBase: "https://accept.paymob.com",
  checkoutBase: "https://eg.checkout.paymob.com",
  billingEmail: "orders@example.com",
  mystUrl: "https://myst.example.com",
  websiteUrl: "https://shop.example.com",
};

describe("transaction HMAC", () => {
  it("builds Paymob's documented concatenated string", () => {
    expect(transactionHmacString(DOC_OBJ)).toBe(DOC_STRING);
  });

  it("is HMAC-SHA512 hex of that string", () => {
    const expected = hmacSha512(DOC_STRING, SECRET);
    expect(expected).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyTransactionHmac(DOC_OBJ, expected, SECRET)).toBe(true);
    expect(verifyTransactionHmac(DOC_OBJ, expected.toUpperCase(), SECRET)).toBe(true);
  });

  it("matches a known HMAC-SHA512 test vector (RFC 4231 case 2)", () => {
    expect(hmacSha512("what do ya want for nothing?", "Jefe")).toBe(
      "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737"
    );
  });

  it("rejects a changed amount, a wrong secret, a missing or malformed hmac", () => {
    const good = hmacSha512(DOC_STRING, SECRET);
    expect(verifyTransactionHmac({ ...DOC_OBJ, amount_cents: 1 }, good, SECRET)).toBe(false);
    expect(verifyTransactionHmac({ ...DOC_OBJ, success: false }, good, SECRET)).toBe(false);
    expect(verifyTransactionHmac(DOC_OBJ, good, "other")).toBe(false);
    expect(verifyTransactionHmac(DOC_OBJ, null, SECRET)).toBe(false);
    expect(verifyTransactionHmac(DOC_OBJ, "abc", SECRET)).toBe(false);
    expect(verifyTransactionHmac(DOC_OBJ, good.slice(0, 126), SECRET)).toBe(false);
  });
});

describe("parseTransaction", () => {
  it("reads references, amount and outcome", () => {
    expect(parseTransaction(DOC_OBJ)).toEqual({
      specialReference: "MS-ABCD2345-1",
      providerOrderId: "217503754",
      transactionId: "192036465",
      amountCents: 100000,
      currency: "EGP",
      success: true,
      pending: false,
      refunded: false,
      voided: false,
      sourceType: "card",
      sourceSubType: "MasterCard",
      sourcePan: "2346",
    });
  });

  it("treats anything but literal true as false", () => {
    const p = parseTransaction({ ...DOC_OBJ, success: "true", pending: 1 });
    expect(p.success).toBe(false);
    expect(p.pending).toBe(false);
  });
});

describe("paymobConfig", () => {
  const full = {
    PAYMOB_SECRET_KEY: "s",
    PAYMOB_PUBLIC_KEY: "p",
    PAYMOB_HMAC_SECRET: "h",
    PAYMOB_INTEGRATION_IDS: "123, 456",
    MYST_PUBLIC_URL: "https://myst.example.com/",
    WEBSITE_URL: "https://shop.example.com/",
  } as unknown as NodeJS.ProcessEnv;

  it("is null until every key is set", () => {
    expect(paymobConfig({} as NodeJS.ProcessEnv)).toBeNull();
    expect(paymobConfig({ ...full, PAYMOB_HMAC_SECRET: "" })).toBeNull();
    expect(paymobConfig({ ...full, PAYMOB_INTEGRATION_IDS: "card" })).toBeNull();
  });

  it("parses ids and trims trailing slashes", () => {
    const c = paymobConfig(full);
    expect(c?.integrationIds).toEqual([123, 456]);
    expect(c?.mystUrl).toBe("https://myst.example.com");
    expect(c?.websiteUrl).toBe("https://shop.example.com");
    expect(c?.apiBase).toBe("https://accept.paymob.com");
  });
});

describe("createIntention (HTTP mocked)", () => {
  const input = {
    code: "MS-ABCD2345",
    specialReference: "MS-ABCD2345-1",
    amountCents: 15050,
    customerName: "Mona Ahmed Ali",
    customerPhone: "01001234567",
  };

  it("posts the documented body with Token auth and returns the client secret", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ id: "pi_test_1", client_secret: "egy_csk_test_1", intention_order_id: 265715202 }),
        { status: 201 }
      )
    );
    const now = new Date("2026-12-10T10:00:00Z");
    const result = await createIntention(config, input, fetchMock as unknown as typeof fetch, () => now);

    expect(result).toEqual({
      intentionId: "pi_test_1",
      providerOrderId: "265715202",
      clientSecret: "egy_csk_test_1",
      expiresAt: new Date("2026-12-10T11:00:00Z"),
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://accept.paymob.com/v1/intention/");
    expect((init.headers as Record<string, string>).Authorization).toBe("Token egy_sk_test_x");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      amount: 15050,
      currency: "EGP",
      payment_methods: [111, 222],
      items: [{ name: "My Studio order MS-ABCD2345", amount: 15050, quantity: 1 }],
      special_reference: "MS-ABCD2345-1",
      notification_url: "https://myst.example.com/api/pay/paymob/webhook",
      redirection_url: "https://shop.example.com/order/MS-ABCD2345?pay=return",
    });
    expect(body.billing_data).toMatchObject({
      first_name: "Mona",
      last_name: "Ahmed Ali",
      phone_number: "+201001234567",
      email: "orders@example.com",
    });
  });

  it("throws PaymobError on an HTTP error or a response without a client secret", async () => {
    const http404 = vi.fn(async () => new Response('{"detail":"Integration ID/Name does not exist"}', { status: 404 }));
    await expect(createIntention(config, input, http404 as unknown as typeof fetch)).rejects.toBeInstanceOf(PaymobError);
    const empty = vi.fn(async () => new Response("{}", { status: 201 }));
    await expect(createIntention(config, input, empty as unknown as typeof fetch)).rejects.toThrow("missing_client_secret");
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(createIntention(config, input, down as unknown as typeof fetch)).rejects.toThrow(/^network/);
  });
});

describe("helpers", () => {
  it("builds the Egypt unified checkout URL", () => {
    expect(checkoutUrl(config, "egy_csk_test_1")).toBe(
      "https://eg.checkout.paymob.com/?publicKey=egy_pk_test_y&clientSecret=egy_csk_test_1"
    );
  });

  it("accepts only order-code shapes", () => {
    expect(normalizeOrderCode(" ms-abcd2345 ")).toBe("MS-ABCD2345");
    expect(normalizeOrderCode("MS-SAMPLE23")).toBe("MS-SAMPLE23");
    expect(normalizeOrderCode("'; drop table")).toBeNull();
    expect(normalizeOrderCode(42)).toBeNull();
  });
});
