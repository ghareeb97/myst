import type { OutgoingMessage, SendResult, WhatsAppProvider } from "@/lib/whatsapp/provider";

/**
 * WhatsApp Business Cloud API (Meta), used when WHATSAPP_PROVIDER=meta.
 *
 * Sends approved template messages:
 *   POST https://graph.facebook.com/<version>/<phone number id>/messages
 *   { messaging_product: "whatsapp", to: "+20…", type: "template",
 *     template: { name, language: { code }, components: [body parameters, URL button parameter] } }
 * The response's messages[0].id ("wamid.…") is stored on the outbox row; the webhook
 * (/api/whatsapp/webhook) later reports delivered / read / failed for that id.
 *
 * Errors are sorted into "retry later" (Meta surely did not send it: rate limits, temporary outages) and
 * "give up" (bad template, expired token, not a WhatsApp number, …). A request that got no answer (timeout,
 * connection dropped) is NOT retried: Meta may have sent it, and the customer must never get it twice.
 */
export type MetaConfig = {
  accessToken: string;
  phoneNumberId: string;
  apiVersion: string;
  /** Whether the approved templates have the "تابع الطلب" URL button (sent the order code as its suffix). */
  trackingButton: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export const DEFAULT_META_API_VERSION = "v27.0";

export function metaConfigFromEnv(env: Record<string, string | undefined>): MetaConfig | null {
  const accessToken = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!accessToken || !phoneNumberId || !/^\d+$/.test(phoneNumberId)) return null;
  const version = env.WHATSAPP_API_VERSION?.trim();
  return {
    accessToken,
    phoneNumberId,
    apiVersion: version && /^v\d+\.\d+$/.test(version) ? version : DEFAULT_META_API_VERSION,
    trackingButton: (env.WHATSAPP_TRACKING_BUTTON ?? "on").trim().toLowerCase() !== "off",
  };
}

/** Meta error codes that mean "not sent, try again later" (rate limits and temporary outages). */
const RETRYABLE_CODES = new Set([
  1, // unknown API error
  2, // temporary downtime or overload
  4, // app API call rate limit
  80007, // WhatsApp Business Account rate limit
  130429, // Cloud API throughput reached
  131000, // something went wrong, try again
  131016, // service temporarily unavailable
  131056, // too many messages to the same customer in a short time
  131057, // business account in maintenance mode
  133004, // server temporarily unavailable
]);

/** Plain-English reasons for the permanent errors staff are most likely to see. */
const STAFF_REASONS: Record<number, string> = {
  0: "WhatsApp rejected the access token. Ask the owner to check WHATSAPP_ACCESS_TOKEN.",
  190: "The WhatsApp access token has expired. Ask the owner to create a new one.",
  131026: "This number can't receive WhatsApp messages (no WhatsApp, or an old app).",
  131030: "This number isn't on the test recipients list of the WhatsApp test number.",
  131047: "WhatsApp only allows a template message here.",
  131048: "WhatsApp is limiting messages from our number (quality). Check WhatsApp Manager.",
  131049: "WhatsApp held the message back to protect engagement. Send it by hand if needed.",
  131050: "The customer has stopped messages from businesses.",
  130403: "We have blocked this customer on WhatsApp.",
  132000: "The template's number of values doesn't match the approved template.",
  132001: "The template isn't approved (or doesn't exist) in this language yet.",
  132007: "Meta says the template breaks its policy.",
  132012: "A template value isn't in the format the approved template expects.",
  132015: "Meta paused the template for low quality. Edit and resubmit it.",
  132016: "Meta disabled the template. A new template is needed.",
};

type MetaErrorBody = {
  error?: { message?: string; code?: number; error_data?: { details?: string } };
};

export function describeMetaError(httpStatus: number, body: MetaErrorBody | null): { error: string; retryable: boolean } {
  const code = body?.error?.code;
  const details = body?.error?.error_data?.details ?? body?.error?.message ?? `HTTP ${httpStatus}`;
  const retryable = code !== undefined ? RETRYABLE_CODES.has(code) : httpStatus === 429 || httpStatus >= 500;
  const reason = code !== undefined ? STAFF_REASONS[code] : undefined;
  const label = code !== undefined ? `WhatsApp error ${code}` : `WhatsApp HTTP ${httpStatus}`;
  return { error: `${label}: ${reason ?? details}`.slice(0, 500), retryable };
}

/** Network errors where the connection never opened, so nothing reached Meta and a retry is safe. */
const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

function networkError(err: unknown): SendResult {
  const cause = (err as { cause?: { code?: string } } | null)?.cause?.code;
  if (cause && NEVER_CONNECTED.has(cause)) {
    return { status: "failed", error: `Could not reach WhatsApp (${cause}).`, retryable: true };
  }
  const name = err instanceof Error ? err.name : "";
  const why = name === "TimeoutError" || name === "AbortError" ? "No answer from WhatsApp in time" : "The connection to WhatsApp broke";
  return {
    status: "failed",
    error: `${why}, so it may or may not have been delivered. Check the chat before sending by hand.`,
    retryable: false,
  };
}

export class MetaCloudProvider implements WhatsAppProvider {
  readonly name = "meta";

  constructor(private readonly config: MetaConfig) {}

  /** The JSON body Meta expects for one template message. */
  requestBody(message: OutgoingMessage) {
    const components: Record<string, unknown>[] = [];
    if (message.params.length) {
      components.push({ type: "body", parameters: message.params.map((text) => ({ type: "text", text })) });
    }
    if (this.config.trackingButton && message.buttonParams?.length) {
      components.push({
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: encodeURIComponent(message.buttonParams[0]) }],
      });
    }
    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      // With "+", Meta reads the number as international; without it Meta may prepend our own country code.
      to: `+${message.to}`,
      type: "template",
      template: { name: message.template, language: { code: message.language }, ...(components.length ? { components } : {}) },
    };
  }

  async send(message: OutgoingMessage): Promise<SendResult> {
    const { apiVersion, phoneNumberId, accessToken, timeoutMs = 10_000, fetchImpl = fetch } = this.config;
    let response: Response;
    try {
      response = await fetchImpl(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(this.requestBody(message)),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
    } catch (err) {
      return networkError(err);
    }

    const body = (await response.json().catch(() => null)) as (MetaErrorBody & { messages?: { id?: string }[] }) | null;
    if (response.ok) {
      const id = body?.messages?.[0]?.id ?? null;
      return { status: "sent", providerMessageId: id };
    }
    return { status: "failed", ...describeMetaError(response.status, body) };
  }
}
