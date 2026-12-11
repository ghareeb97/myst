import type { SupabaseClient } from "@supabase/supabase-js";
import type { OrderStatus } from "@/lib/types";
import { statusMessage, toWhatsAppNumber, type OrderForMessage } from "@/lib/whatsapp/messages";
import type { WhatsAppProvider } from "@/lib/whatsapp/provider";

/**
 * Outbox sender. Every customer message goes through two steps:
 *
 * 1. enqueueStatusMessage stores it in whatsapp_outbox (one row per order and event, so a double click or a
 *    retried request never queues it twice). It is 'pending', or 'skipped' when the customer hasn't agreed to
 *    WhatsApp, or 'failed' when the phone isn't a mobile number.
 * 2. drainOutbox claims due 'pending' rows with whatsapp_claim_outbox (each row goes to exactly one sender,
 *    even when the cron and a status change run at the same time), sends them, and reports each result with
 *    whatsapp_record_attempt: sent, logged, retry later (backoff, gives up after `maxAttempts`), or failed.
 *
 * The database decides consent, backoff and give-up; this file only talks to the provider.
 * `admin` must be the service-role client.
 */

export const DEFAULT_MAX_ATTEMPTS = 5;

export function maxAttemptsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.WHATSAPP_MAX_ATTEMPTS);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : DEFAULT_MAX_ATTEMPTS;
}

export type EnqueueOutcome =
  | { status: "none" }
  | { status: "duplicate" }
  | { status: "pending" | "skipped" | "failed"; outboxId: string };

export async function enqueueStatusMessage(
  admin: SupabaseClient,
  orderId: string,
  status: OrderStatus,
  actorId: string | null,
  providerName: string,
  env: Record<string, string | undefined> = process.env
): Promise<EnqueueOutcome> {
  const { data: order, error: orderError } = await admin
    .from("orders")
    .select("code, customer_name, customer_phone, delivery_method, total, whatsapp_opt_in")
    .eq("id", orderId)
    .single();
  if (orderError || !order) throw new Error(orderError?.message ?? "Order not found.");

  const message = statusMessage({ ...(order as OrderForMessage), total: Number(order.total) }, status, env);
  if (!message) return { status: "none" };

  const to = toWhatsAppNumber(order.customer_phone);
  const rowStatus = !to ? "failed" : order.whatsapp_opt_in === true ? "pending" : "skipped";
  const error =
    rowStatus === "failed"
      ? "Customer phone is not an Egyptian mobile number."
      : rowStatus === "skipped"
        ? "Customer has not agreed to WhatsApp messages."
        : null;

  const { data: inserted, error: insertError } = await admin
    .from("whatsapp_outbox")
    .upsert(
      {
        order_id: orderId,
        event: message.event,
        // An unusable number is kept as typed (the row is marked failed) so staff can see why.
        to_phone: to ?? (String(order.customer_phone).slice(0, 32) || "?"),
        template: message.template,
        language: message.language,
        params: message.params,
        button_params: message.buttonParams,
        tracking_url: message.trackingUrl,
        body: message.body,
        status: rowStatus,
        error,
        failed_at: rowStatus === "failed" ? new Date().toISOString() : null,
        provider: providerName,
        created_by: actorId,
      },
      { onConflict: "order_id,event", ignoreDuplicates: true }
    )
    .select("id");
  if (insertError) throw new Error(insertError.message);
  const outboxId = inserted?.[0]?.id as string | undefined;
  if (!outboxId) return { status: "duplicate" };
  return { status: rowStatus, outboxId };
}

type ClaimedRow = {
  id: string;
  claim_token: string;
  to_phone: string;
  template: string;
  language: string;
  params: unknown;
  button_params: unknown;
  body: string;
};

const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Final or next state of each row a drain handled: sent, logged, pending (retry later) or failed. */
export type DrainResult = {
  received: number;
  results: Record<string, string>;
};

export async function drainOutbox(
  admin: SupabaseClient,
  provider: WhatsAppProvider,
  options: { ids?: string[]; limit?: number; maxAttempts?: number; queueReceived?: boolean; env?: Record<string, string | undefined> } = {}
): Promise<DrainResult> {
  const { ids, limit = 20, maxAttempts = maxAttemptsFromEnv(options.env), queueReceived = false, env = process.env } = options;
  let received = 0;

  // "We got your order" messages: orders placed on the website don't pass through this server, so the
  // sender queues them here for customers who agreed to WhatsApp.
  if (queueReceived) {
    const { data: orderIds, error } = await admin.rpc("whatsapp_orders_needing_received_message", { p_limit: limit });
    if (error) throw new Error(error.message);
    for (const orderId of (orderIds ?? []) as string[]) {
      const out = await enqueueStatusMessage(admin, orderId, "new", null, provider.name, env);
      if (out.status === "pending") received += 1;
    }
  }

  const { data: claimed, error: claimError } = await admin.rpc("whatsapp_claim_outbox", {
    p_limit: limit,
    p_ids: ids ?? null,
  });
  if (claimError) throw new Error(claimError.message);

  const results: Record<string, string> = {};
  for (const row of (claimed ?? []) as ClaimedRow[]) {
    const result = await provider
      .send({
        to: row.to_phone,
        template: row.template,
        language: row.language,
        params: asStrings(row.params),
        buttonParams: asStrings(row.button_params),
        body: row.body,
      })
      // A provider that throws is a bug or an unknown failure: don't retry, staff can check and send by hand.
      .catch((err: unknown) => ({ status: "failed" as const, error: err instanceof Error ? err.message : String(err), retryable: false }));

    const outcome = result.status === "failed" ? (result.retryable ? "retry" : "failed") : result.status;
    const { data: next, error: recordError } = await admin.rpc("whatsapp_record_attempt", {
      p_id: row.id,
      p_claim_token: row.claim_token,
      p_outcome: outcome,
      p_provider: provider.name,
      p_provider_message_id: result.status === "sent" ? result.providerMessageId : null,
      p_error: result.status === "failed" ? result.error : null,
      p_max_attempts: maxAttempts,
    });
    if (recordError) {
      // The row stays 'sending' and is marked failed ("may or may not have gone out") when its lease ends.
      console.error("[whatsapp] Could not record the send result:", recordError.message);
      results[row.id] = "sending";
      continue;
    }
    results[row.id] = (next as string | null) ?? "unknown";
  }

  return { received, results };
}
