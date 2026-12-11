import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Meta WhatsApp webhook helpers (delivery / read statuses for the messages we sent).
 *
 * - Subscription check: Meta calls GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=… and expects the
 *   challenge back when the token matches WHATSAPP_WEBHOOK_VERIFY_TOKEN.
 * - Every POST carries X-Hub-Signature-256: "sha256=" + hex HMAC-SHA256 of the raw body with the app secret
 *   (WHATSAPP_APP_SECRET). Anything without a valid signature is refused before it is parsed.
 */

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The challenge to echo back, or null when the subscription request isn't ours. */
export function verifySubscription(params: URLSearchParams, verifyToken: string | undefined): string | null {
  if (!verifyToken) return null;
  const challenge = params.get("hub.challenge");
  if (params.get("hub.mode") !== "subscribe" || !challenge) return null;
  return safeEqual(params.get("hub.verify_token") ?? "", verifyToken) ? challenge : null;
}

export function validSignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex")}`;
  return safeEqual(header.toLowerCase(), expected);
}

export type StatusUpdate = {
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  at: string;
  error: string | null;
};

type WebhookError = { code?: number; title?: string; message?: string; error_data?: { details?: string } };
type WebhookStatus = { id?: string; status?: string; timestamp?: string; errors?: WebhookError[] };
type WebhookPayload = {
  object?: string;
  entry?: { changes?: { field?: string; value?: { statuses?: WebhookStatus[] } }[] }[];
};

const KNOWN = new Set(["sent", "delivered", "read", "failed"]);

/** The message status updates in one webhook call; other fields (incoming messages, …) are ignored. */
export function parseStatusUpdates(payload: unknown): StatusUpdate[] {
  const p = payload as WebhookPayload | null;
  if (!p || p.object !== "whatsapp_business_account" || !Array.isArray(p.entry)) return [];
  const updates: StatusUpdate[] = [];
  for (const entry of p.entry) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "messages") continue;
      for (const s of change.value?.statuses ?? []) {
        if (!s?.id || !s.status || !KNOWN.has(s.status)) continue;
        const seconds = Number(s.timestamp);
        const e = s.errors?.[0];
        updates.push({
          providerMessageId: s.id,
          status: s.status as StatusUpdate["status"],
          at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : new Date().toISOString(),
          error: e ? `WhatsApp error ${e.code ?? "?"}: ${e.error_data?.details ?? e.message ?? e.title ?? "not delivered"}`.slice(0, 500) : null,
        });
      }
    }
  }
  return updates;
}
