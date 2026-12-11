import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
vi.mock("@/lib/supabaseAdmin", () => ({ createSupabaseAdminClient: () => ({ rpc }) }));

const { GET, POST } = await import("@/app/api/whatsapp/webhook/route");

const SECRET = "app-secret";
const body = JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "wamid.1", status: "read", timestamp: "1750263800" }] } }] }],
});
const signed = (raw: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const post = (raw: string, signature: string | null) =>
  new Request("https://myst.example/api/whatsapp/webhook", {
    method: "POST",
    body: raw,
    headers: signature ? { "X-Hub-Signature-256": signature } : {},
  });

beforeEach(() => {
  vi.stubEnv("WHATSAPP_APP_SECRET", SECRET);
  vi.stubEnv("WHATSAPP_WEBHOOK_VERIFY_TOKEN", "verify-me");
  rpc.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/whatsapp/webhook", () => {
  it("answers Meta's subscription check", async () => {
    const ok = await GET(new Request("https://myst.example/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42"));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("42");
    const bad = await GET(new Request("https://myst.example/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42"));
    expect(bad.status).toBe(403);
  });

  it("refuses unsigned or wrongly signed calls without touching the database", async () => {
    expect((await POST(post(body, null))).status).toBe(401);
    expect((await POST(post(body, signed(body, "other")))).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("applies each status by message id", async () => {
    rpc.mockResolvedValue({ data: "read", error: null });
    const res = await POST(post(body, signed(body)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, applied: 1 });
    expect(rpc).toHaveBeenCalledWith("whatsapp_apply_status", {
      p_provider_message_id: "wamid.1",
      p_status: "read",
      p_at: "2025-06-18T16:23:20.000Z",
      p_error: null,
    });
  });

  it("answers 500 on a database error so Meta retries", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "db down" } });
    expect((await POST(post(body, signed(body)))).status).toBe(500);
  });

  it("refuses to run without the app secret", async () => {
    vi.stubEnv("WHATSAPP_APP_SECRET", "");
    expect((await POST(post(body, signed(body)))).status).toBe(503);
  });
});
