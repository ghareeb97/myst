import { describe, expect, it, vi } from "vitest";
import { MetaCloudProvider, describeMetaError, metaConfigFromEnv, type MetaConfig } from "@/lib/whatsapp/meta";
import type { OutgoingMessage } from "@/lib/whatsapp/provider";

const message: OutgoingMessage = {
  to: "201012345678",
  template: "order_ready_pickup",
  language: "ar",
  params: ["منى", "MS-ABC12345", "285"],
  buttonParams: ["MS-ABC12345"],
  body: "…",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function provider(fetchImpl: typeof fetch, extra: Partial<MetaConfig> = {}) {
  return new MetaCloudProvider({ accessToken: "TOKEN", phoneNumberId: "1234567890", apiVersion: "v27.0", trackingButton: true, fetchImpl, ...extra });
}

describe("MetaCloudProvider", () => {
  it("posts the template to the phone number's messages endpoint and returns the wamid", async () => {
    const fetchMock = vi.fn(async () => json(200, { messaging_product: "whatsapp", messages: [{ id: "wamid.ABC" }] }));
    const result = await provider(fetchMock as unknown as typeof fetch).send(message);
    expect(result).toEqual({ status: "sent", providerMessageId: "wamid.ABC" });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://graph.facebook.com/v27.0/1234567890/messages");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer TOKEN");
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "+201012345678",
      type: "template",
      template: {
        name: "order_ready_pickup",
        language: { code: "ar" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "منى" },
              { type: "text", text: "MS-ABC12345" },
              { type: "text", text: "285" },
            ],
          },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "MS-ABC12345" }] },
        ],
      },
    });
  });

  it("leaves the button out when the templates have none", () => {
    const body = provider(vi.fn() as unknown as typeof fetch, { trackingButton: false }).requestBody(message);
    expect(body.template.components).toHaveLength(1);
  });

  it("asks for a retry on rate limits and outages", async () => {
    const fetchMock = vi.fn(async () =>
      json(400, { error: { message: "(#130429) Rate limit hit", code: 130429, error_data: { details: "Throughput reached" } } })
    );
    const result = await provider(fetchMock as unknown as typeof fetch).send(message);
    expect(result).toMatchObject({ status: "failed", retryable: true });
    expect(result.status === "failed" && result.error).toContain("130429");

    const down = await provider((async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch).send(message);
    expect(down).toMatchObject({ status: "failed", retryable: true, error: "WhatsApp HTTP 502: HTTP 502" });
  });

  it("gives up on permanent errors with a reason staff can act on", async () => {
    const fetchMock = vi.fn(async () =>
      json(404, { error: { message: "Template name does not exist in the translation", code: 132001, error_data: { details: "x" } } })
    );
    const result = await provider(fetchMock as unknown as typeof fetch).send(message);
    expect(result).toEqual({
      status: "failed",
      retryable: false,
      error: "WhatsApp error 132001: The template isn't approved (or doesn't exist) in this language yet.",
    });
  });

  it("never retries a request that may have reached Meta (timeout, dropped connection)", async () => {
    const timeout = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    const r1 = await provider(timeout as unknown as typeof fetch).send(message);
    expect(r1).toMatchObject({ status: "failed", retryable: false });
    expect(r1.status === "failed" && r1.error).toContain("may or may not");

    const reset = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    };
    expect(await provider(reset as unknown as typeof fetch).send(message)).toMatchObject({ retryable: false });
  });

  it("retries when the connection never opened", async () => {
    const dns = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    };
    expect(await provider(dns as unknown as typeof fetch).send(message)).toMatchObject({ status: "failed", retryable: true });
  });
});

describe("Meta config and errors", () => {
  it("reads the env and defaults version and button", () => {
    expect(metaConfigFromEnv({})).toBeNull();
    expect(metaConfigFromEnv({ WHATSAPP_ACCESS_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "not-a-number" })).toBeNull();
    expect(metaConfigFromEnv({ WHATSAPP_ACCESS_TOKEN: " t ", WHATSAPP_PHONE_NUMBER_ID: "123" })).toEqual({
      accessToken: "t",
      phoneNumberId: "123",
      apiVersion: "v27.0",
      trackingButton: true,
    });
    expect(
      metaConfigFromEnv({ WHATSAPP_ACCESS_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "123", WHATSAPP_API_VERSION: "v28.0", WHATSAPP_TRACKING_BUTTON: "OFF" })
    ).toMatchObject({ apiVersion: "v28.0", trackingButton: false });
  });

  it("uses Meta's details for codes without a staff reason", () => {
    expect(describeMetaError(400, { error: { code: 100, error_data: { details: "Invalid parameter" } } })).toEqual({
      error: "WhatsApp error 100: Invalid parameter",
      retryable: false,
    });
    expect(describeMetaError(429, null).retryable).toBe(true);
  });
});
