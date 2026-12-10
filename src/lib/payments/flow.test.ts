import { describe, expect, it, vi } from "vitest";
import { handleWebhook, startPayment, type Rpc } from "./flow";
import { hmacSha512, transactionHmacString, type PaymobConfig } from "./paymob";

const config: PaymobConfig = {
  secretKey: "egy_sk_test_x",
  publicKey: "egy_pk_test_y",
  hmacSecret: "hmac_test",
  integrationIds: [111],
  apiBase: "https://accept.paymob.com",
  checkoutBase: "https://eg.checkout.paymob.com",
  billingEmail: "orders@example.com",
  mystUrl: "https://myst.example.com",
  websiteUrl: "https://shop.example.com",
};

function rpcMock(responses: Record<string, { data?: unknown; error?: { message: string } | null }>) {
  const calls: [string, Record<string, unknown>][] = [];
  const rpc: Rpc = async (fn, args) => {
    calls.push([fn, args]);
    const r = responses[fn] ?? { data: null };
    return { data: r.data ?? null, error: r.error ?? null };
  };
  return { rpc, calls };
}

const started = {
  reuse: false,
  payment_id: "pay-1",
  special_reference: "MS-ABCD2345-1",
  code: "MS-ABCD2345",
  amount_cents: 15050,
  customer_name: "Mona",
  customer_phone: "01001234567",
};

describe("startPayment", () => {
  it("creates an intention, attaches it, and redirects to Paymob's checkout", async () => {
    const { rpc, calls } = rpcMock({ start_order_payment: { data: started } });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "pi_test_1", client_secret: "egy_csk_test_1", intention_order_id: 9001 }), { status: 201 })
    );
    const r = await startPayment(config, "MS-ABCD2345", rpc, fetchMock as unknown as typeof fetch);
    expect(r).toEqual({
      redirect: "https://eg.checkout.paymob.com/?publicKey=egy_pk_test_y&clientSecret=egy_csk_test_1",
      outcome: "created",
    });
    expect(calls.map((c) => c[0])).toEqual(["start_order_payment", "attach_payment_intention"]);
    expect(calls[1][1]).toMatchObject({ p_payment_id: "pay-1", p_intention_id: "pi_test_1", p_provider_order_id: "9001" });
    // The amount sent to Paymob is the database's, never the browser's.
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).amount).toBe(15050);
  });

  it("reuses a still-valid intention without calling Paymob", async () => {
    const { rpc } = rpcMock({ start_order_payment: { data: { ...started, reuse: true, client_secret: "egy_csk_old" } } });
    const fetchMock = vi.fn();
    const r = await startPayment(config, "MS-ABCD2345", rpc, fetchMock as unknown as typeof fetch);
    expect(r.outcome).toBe("reused");
    expect(r.redirect).toContain("clientSecret=egy_csk_old");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the customer back with a known reason when the database refuses", async () => {
    const { rpc } = rpcMock({ start_order_payment: { error: { message: "already_paid" } } });
    const r = await startPayment(config, "MS-ABCD2345", rpc, vi.fn() as unknown as typeof fetch);
    expect(r.redirect).toBe("https://shop.example.com/order/MS-ABCD2345?pay=error&reason=already_paid");
    const other = rpcMock({ start_order_payment: { error: { message: "connection refused" } } });
    expect((await startPayment(config, "MS-ABCD2345", other.rpc, vi.fn() as unknown as typeof fetch)).outcome).toBe("error");
  });

  it("closes the attempt and returns 'unavailable' when Paymob fails", async () => {
    const { rpc, calls } = rpcMock({ start_order_payment: { data: started } });
    const fetchMock = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await startPayment(config, "MS-ABCD2345", rpc, fetchMock as unknown as typeof fetch);
    expect(r.redirect).toBe("https://shop.example.com/order/MS-ABCD2345?pay=error&reason=unavailable");
    expect(calls.at(-1)?.[0]).toBe("fail_payment_start");
    expect(calls.at(-1)?.[1].p_payment_id).toBe("pay-1");
  });
});

describe("handleWebhook", () => {
  const obj = {
    id: 555,
    pending: false,
    amount_cents: 15050,
    success: true,
    is_auth: false,
    is_capture: false,
    is_standalone_payment: true,
    is_voided: false,
    is_refunded: false,
    is_3d_secure: true,
    integration_id: 111,
    has_parent_transaction: false,
    order: { id: 9001, merchant_order_id: "MS-ABCD2345-1" },
    created_at: "2026-12-10T12:00:00.000000",
    currency: "EGP",
    error_occured: false,
    owner: 42,
    source_data: { type: "wallet", pan: "01010101010", sub_type: "wallet" },
  };
  const goodHmac = hmacSha512(transactionHmacString(obj), config.hmacSecret);

  it("records a verified transaction", async () => {
    const { rpc, calls } = rpcMock({ record_payment_callback: { data: { result: "paid", status: "paid" } } });
    const r = await handleWebhook(config, { type: "TRANSACTION", obj }, goodHmac, rpc);
    expect(r).toEqual({ status: 200, body: { result: "paid", status: "paid" } });
    expect(calls[0][1]).toMatchObject({
      p_special_reference: "MS-ABCD2345-1",
      p_provider_order_id: "9001",
      p_transaction_id: "555",
      p_amount_cents: 15050,
      p_success: true,
      p_pending: false,
      p_source_type: "wallet",
    });
  });

  it("rejects a forged or tampered callback without touching the database", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rpc, calls } = rpcMock({});
    expect((await handleWebhook(config, { type: "TRANSACTION", obj }, null, rpc)).status).toBe(401);
    expect((await handleWebhook(config, { type: "TRANSACTION", obj: { ...obj, amount_cents: 1 } }, goodHmac, rpc)).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("accepts the hmac in the body when the query has none", async () => {
    const { rpc } = rpcMock({ record_payment_callback: { data: { result: "paid" } } });
    expect((await handleWebhook(config, { type: "TRANSACTION", obj, hmac: goodHmac }, null, rpc)).status).toBe(200);
  });

  it("ignores other callback types and asks Paymob to retry on a database error", async () => {
    const { rpc } = rpcMock({ record_payment_callback: { error: { message: "down" } } });
    expect((await handleWebhook(config, { type: "TOKEN", obj: {} }, null, rpc)).body).toEqual({ result: "ignored_type" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handleWebhook(config, { type: "TRANSACTION", obj }, goodHmac, rpc)).status).toBe(500);
    expect((await handleWebhook(config, "nope", null, rpc)).status).toBe(400);
  });
});
