import type { SupabaseClient } from "@supabase/supabase-js";
import type { OrderStatus } from "@/lib/types";
import { getWhatsAppProvider, type WhatsAppProvider } from "@/lib/whatsapp/provider";
import { drainOutbox, enqueueStatusMessage } from "@/lib/whatsapp/sender";

export type NotifyOutcome =
  | { status: "none" }
  | { status: "duplicate" }
  /** queued = a temporary error; the sender tries again later. skipped = customer hasn't agreed to WhatsApp. */
  | { status: "sent" | "logged" | "queued" | "skipped" | "failed"; outboxId: string | null };

/**
 * Queue and send the customer's WhatsApp message for an order that just moved to `status`.
 *
 * Runs after update_order_status has committed and never throws: a messaging problem must not undo or
 * block the status change at the counter. The message is stored in whatsapp_outbox first and then sent
 * right away through the outbox sender, so staff see the result in the toast. Temporary errors are retried
 * by later drains (cron, next status change); see sender.ts.
 *
 * `admin` must be the service-role client (the outbox has no insert grant for staff sessions).
 */
export async function notifyOrderStatus(
  admin: SupabaseClient,
  orderId: string,
  status: OrderStatus,
  actorId: string,
  provider: WhatsAppProvider = getWhatsAppProvider()
): Promise<NotifyOutcome> {
  let outboxId: string | null = null;
  try {
    const queued = await enqueueStatusMessage(admin, orderId, status, actorId, provider.name);
    if (queued.status === "none" || queued.status === "duplicate") return queued;
    outboxId = queued.outboxId;
    if (queued.status !== "pending") return { status: queued.status, outboxId };

    const { results } = await drainOutbox(admin, provider, { ids: [outboxId], limit: 1 });
    const next = results[outboxId];
    if (next === "sent" || next === "logged" || next === "failed" || next === "skipped") return { status: next, outboxId };
    if (next === "pending") return { status: "queued", outboxId };
    // Not claimed (another sender has it) or the result couldn't be stored: it's in the outbox either way.
    return { status: "queued", outboxId };
  } catch (err) {
    console.error("[whatsapp] Could not queue the status message:", err instanceof Error ? err.message : err);
    return { status: "failed", outboxId };
  }
}
