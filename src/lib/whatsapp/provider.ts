import { MetaCloudProvider, metaConfigFromEnv } from "@/lib/whatsapp/meta";

/**
 * The seam between the outbox and whoever actually delivers WhatsApp messages.
 *
 * WHATSAPP_PROVIDER picks one:
 * - unset / "log" (default): sends nothing, logs a masked line; staff send by hand from the order page.
 * - "meta": WhatsApp Business Cloud API (src/lib/whatsapp/meta.ts). Needs WHATSAPP_ACCESS_TOKEN and
 *   WHATSAPP_PHONE_NUMBER_ID; without them it falls back to log-only with a warning.
 * See docs/WHATSAPP.md and DEPLOY.md.
 */
export type OutgoingMessage = {
  /** International number without "+", e.g. 201012345678. */
  to: string;
  template: string;
  language: string;
  params: string[];
  /** URL button suffix values (the order code). */
  buttonParams?: string[];
  /** Rendered text, for providers or logs that want it. Templates are sent by name + params. */
  body: string;
};

export type SendResult =
  | { status: "sent"; providerMessageId: string | null }
  | { status: "logged" }
  /** `retryable`: a temporary problem where the provider surely did not send it (rate limit, outage). */
  | { status: "failed"; error: string; retryable?: boolean };

export interface WhatsAppProvider {
  readonly name: string;
  send(message: OutgoingMessage): Promise<SendResult>;
}

/** 201012345678 -> 2010•••••678, so server logs don't collect full customer numbers. */
export function maskPhone(phone: string): string {
  if (phone.length <= 7) return "•".repeat(phone.length);
  return `${phone.slice(0, 4)}${"•".repeat(phone.length - 7)}${phone.slice(-3)}`;
}

/** Sends nothing. The outbox row ends as "logged" and staff can send the text by hand from the order page. */
export class LogOnlyProvider implements WhatsAppProvider {
  readonly name = "log";

  constructor(private readonly log: (line: string) => void = (line) => console.info(line)) {}

  async send(message: OutgoingMessage): Promise<SendResult> {
    this.log(`[whatsapp:log-only] ${message.template} -> ${maskPhone(message.to)} (not sent: no provider configured)`);
    return { status: "logged" };
  }
}

/**
 * Provider from WHATSAPP_PROVIDER. Unset or "log" gives the log-only provider. An unknown value, or "meta"
 * without its credentials, also falls back to log-only (with a warning) so a typo can never break status
 * changes at the counter.
 */
export function getWhatsAppProvider(env: Record<string, string | undefined> = process.env): WhatsAppProvider {
  const choice = (env.WHATSAPP_PROVIDER ?? "log").trim().toLowerCase();
  if (choice === "meta") {
    const config = metaConfigFromEnv(env);
    if (config) return new MetaCloudProvider(config);
    console.warn("[whatsapp] WHATSAPP_PROVIDER=meta but WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID is missing; messages will be logged, not sent.");
  } else if (choice !== "log" && choice !== "") {
    console.warn(`[whatsapp] Unknown WHATSAPP_PROVIDER "${choice}"; messages will be logged, not sent.`);
  }
  return new LogOnlyProvider();
}
