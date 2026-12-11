import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { notifyOrderStatus } from "@/lib/whatsapp/notify";
import type { SendResult, WhatsAppProvider } from "@/lib/whatsapp/provider";
import { drainOutbox, maxAttemptsFromEnv } from "@/lib/whatsapp/sender";

type Row = Record<string, unknown> & { id: string };

/**
 * Just enough of the Supabase client for the sender: in-memory orders and outbox, and simplified versions of
 * the outbox RPCs (the real ones are covered by supabase/tests/whatsapp_sending_test.sql).
 */
function fakeAdmin(orders: Record<string, Record<string, unknown>>) {
  const outbox: Row[] = [];
  let tokens = 0;
  const client = {
    from(table: string) {
      if (table === "orders") {
        return {
          select: () => ({
            eq: (_c: string, id: string) => ({
              single: async () => ({ data: orders[id] ?? null, error: orders[id] ? null : { message: "not found" } }),
            }),
          }),
        };
      }
      return {
        upsert(row: Record<string, unknown>) {
          return {
            select: async () => {
              if (outbox.some((r) => r.order_id === row.order_id && r.event === row.event)) return { data: [], error: null };
              const saved: Row = { id: `row-${outbox.length + 1}`, attempts: 0, ...row };
              outbox.push(saved);
              return { data: [{ id: saved.id }], error: null };
            },
          };
        },
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === "whatsapp_orders_needing_received_message") {
        const ids = Object.entries(orders)
          .filter(([id, o]) => o.status === "new" && o.whatsapp_opt_in === true && !outbox.some((r) => r.order_id === id && r.event === "new"))
          .map(([id]) => id);
        return { data: ids, error: null };
      }
      if (fn === "whatsapp_claim_outbox") {
        const ids = args.p_ids as string[] | null;
        const due = outbox.filter((r) => r.status === "pending" && (!ids || ids.includes(r.id))).slice(0, Number(args.p_limit));
        for (const r of due) Object.assign(r, { status: "sending", claim_token: `t${++tokens}`, attempts: Number(r.attempts) + 1 });
        return { data: due.map((r) => ({ ...r })), error: null };
      }
      if (fn === "whatsapp_record_attempt") {
        const r = outbox.find((x) => x.id === args.p_id && x.status === "sending" && x.claim_token === args.p_claim_token);
        if (!r) return { data: null, error: null };
        let status = String(args.p_outcome);
        if (status === "retry") status = Number(r.attempts) >= Number(args.p_max_attempts) ? "failed" : "pending";
        Object.assign(r, { status, claim_token: null, provider_message_id: args.p_provider_message_id, error: args.p_error });
        return { data: status, error: null };
      }
      throw new Error(`unexpected rpc ${fn}`);
    },
  };
  return { admin: client as unknown as SupabaseClient, outbox };
}

const order = (extra: Record<string, unknown> = {}) => ({
  code: "MS-TEST0001",
  customer_name: "منى أحمد",
  customer_phone: "01012345678",
  delivery_method: "pickup",
  total: "300.00",
  whatsapp_opt_in: true,
  status: "in_progress",
  ...extra,
});

function provider(...results: (SendResult | Error)[]): WhatsAppProvider & { sent: string[] } {
  return {
    name: "test",
    sent: [],
    async send(m) {
      this.sent.push(`${m.template}:${m.to}:${m.buttonParams?.join(",")}`);
      const r = results.shift() ?? { status: "sent", providerMessageId: `wamid.${this.sent.length}` };
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

describe("notifyOrderStatus", () => {
  it("queues the message, sends it once and records the provider id", async () => {
    const { admin, outbox } = fakeAdmin({ o1: order() });
    const p = provider({ status: "sent", providerMessageId: "wamid.A" });
    expect(await notifyOrderStatus(admin, "o1", "ready", "staff1", p)).toEqual({ status: "sent", outboxId: "row-1" });
    expect(outbox[0]).toMatchObject({
      event: "ready",
      to_phone: "201012345678",
      template: "order_ready_pickup",
      button_params: ["MS-TEST0001"],
      status: "sent",
      provider_message_id: "wamid.A",
      attempts: 1,
    });
    expect(String(outbox[0].body)).toContain("300 ج.م");
    expect(p.sent).toEqual(["order_ready_pickup:201012345678:MS-TEST0001"]);

    // Same event again (double click, retried request): no second message.
    expect(await notifyOrderStatus(admin, "o1", "ready", "staff1", p)).toEqual({ status: "duplicate" });
    expect(p.sent).toHaveLength(1);
  });

  it("skips customers who haven't agreed to WhatsApp, without calling the provider", async () => {
    for (const optIn of [null, false]) {
      const { admin, outbox } = fakeAdmin({ o1: order({ whatsapp_opt_in: optIn }) });
      const p = provider();
      expect((await notifyOrderStatus(admin, "o1", "in_progress", "staff1", p)).status).toBe("skipped");
      expect(p.sent).toHaveLength(0);
      expect(outbox[0]).toMatchObject({ status: "skipped", error: "Customer has not agreed to WhatsApp messages." });
    }
  });

  it("marks an unusable phone as failed without calling the provider", async () => {
    const { admin, outbox } = fakeAdmin({ o1: order({ customer_phone: "035913259" }) });
    const p = provider();
    expect((await notifyOrderStatus(admin, "o1", "in_progress", "staff1", p)).status).toBe("failed");
    expect(p.sent).toHaveLength(0);
    expect(outbox[0]).toMatchObject({ status: "failed", to_phone: "035913259" });
  });

  it("reports queued after a temporary error, failed after a permanent one", async () => {
    const a = fakeAdmin({ o1: order() });
    const busy = provider({ status: "failed", error: "rate limit", retryable: true });
    expect(await notifyOrderStatus(a.admin, "o1", "delivered", "staff1", busy)).toEqual({ status: "queued", outboxId: "row-1" });
    expect(a.outbox[0]).toMatchObject({ status: "pending", error: "rate limit" });

    const b = fakeAdmin({ o1: order() });
    const bad = provider({ status: "failed", error: "template missing", retryable: false });
    expect((await notifyOrderStatus(b.admin, "o1", "delivered", "staff1", bad)).status).toBe("failed");
    expect(b.outbox[0]).toMatchObject({ status: "failed", error: "template missing" });
  });

  it("never throws: a throwing provider and a missing order come back as failed", async () => {
    const { admin, outbox } = fakeAdmin({ o1: order() });
    expect((await notifyOrderStatus(admin, "o1", "cancelled", "staff1", provider(new Error("boom")))).status).toBe("failed");
    expect(outbox[0]).toMatchObject({ status: "failed", error: "boom" });

    const missing = fakeAdmin({});
    expect(await notifyOrderStatus(missing.admin, "x", "ready", "staff1", provider())).toEqual({ status: "failed", outboxId: null });
  });

  it("log-only rows end as logged", async () => {
    const { admin, outbox } = fakeAdmin({ o1: order() });
    expect((await notifyOrderStatus(admin, "o1", "in_progress", "staff1", provider({ status: "logged" }))).status).toBe("logged");
    expect(outbox[0].status).toBe("logged");
  });
});

describe("drainOutbox", () => {
  it("queues received messages for new orders that agreed, then sends what's due", async () => {
    const { admin, outbox } = fakeAdmin({
      n1: order({ status: "new", code: "MS-NEW00001" }),
      n2: order({ status: "new", code: "MS-NEW00002", whatsapp_opt_in: null }),
    });
    const p = provider();
    const out = await drainOutbox(admin, p, { queueReceived: true, maxAttempts: 3, env: {} });
    expect(out.received).toBe(1);
    expect(Object.values(out.results)).toEqual(["sent"]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ order_id: "n1", event: "new", template: "order_received", created_by: null });

    // Nothing left: a second run sends nothing.
    expect((await drainOutbox(admin, p, { queueReceived: true, env: {} })).results).toEqual({});
    expect(p.sent).toHaveLength(1);
  });

  it("retries temporary errors until max attempts, then gives up", async () => {
    const { admin, outbox } = fakeAdmin({ o1: order() });
    const retry = { status: "failed" as const, error: "rate limit", retryable: true };
    const p = provider(retry, retry, retry);
    await notifyOrderStatus(admin, "o1", "in_progress", "staff1", p);
    expect(outbox[0].status).toBe("pending");
    await drainOutbox(admin, p, { maxAttempts: 3, env: {} });
    expect(outbox[0]).toMatchObject({ status: "pending", attempts: 2 });
    await drainOutbox(admin, p, { maxAttempts: 3, env: {} });
    expect(outbox[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect(p.sent).toHaveLength(3);
  });

  it("reads WHATSAPP_MAX_ATTEMPTS within limits", () => {
    expect(maxAttemptsFromEnv({})).toBe(5);
    expect(maxAttemptsFromEnv({ WHATSAPP_MAX_ATTEMPTS: "8" })).toBe(8);
    expect(maxAttemptsFromEnv({ WHATSAPP_MAX_ATTEMPTS: "0" })).toBe(5);
    expect(maxAttemptsFromEnv({ WHATSAPP_MAX_ATTEMPTS: "lots" })).toBe(5);
  });
});
