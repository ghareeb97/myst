import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseStatusUpdates, validSignature, verifySubscription } from "@/lib/whatsapp/webhook";

const sign = (body: string, secret: string) => `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

describe("webhook subscription", () => {
  it("echoes the challenge only for the right token", () => {
    const ok = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": "s3cret", "hub.challenge": "1158201444" });
    expect(verifySubscription(ok, "s3cret")).toBe("1158201444");
    expect(verifySubscription(ok, "other")).toBeNull();
    expect(verifySubscription(ok, undefined)).toBeNull();
    expect(verifySubscription(new URLSearchParams({ "hub.mode": "unsubscribe", "hub.verify_token": "s3cret", "hub.challenge": "1" }), "s3cret")).toBeNull();
  });
});

describe("webhook signature", () => {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });

  it("accepts the app secret's HMAC of the raw body", () => {
    expect(validSignature(body, sign(body, "app-secret"), "app-secret")).toBe(true);
  });

  it("rejects a wrong secret, a changed body, or a missing header", () => {
    expect(validSignature(body, sign(body, "other"), "app-secret")).toBe(false);
    expect(validSignature(`${body} `, sign(body, "app-secret"), "app-secret")).toBe(false);
    expect(validSignature(body, null, "app-secret")).toBe(false);
    expect(validSignature(body, "sha1=abc", "app-secret")).toBe(false);
  });
});

describe("parseStatusUpdates", () => {
  it("reads sent, delivered, read and failed statuses with their errors", () => {
    const payload = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "WABA",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "123" },
                statuses: [
                  { id: "wamid.1", status: "delivered", timestamp: "1750263773", recipient_id: "201012345678" },
                  { id: "wamid.2", status: "read", timestamp: "1750263800" },
                  {
                    id: "wamid.3",
                    status: "failed",
                    timestamp: "1750263900",
                    errors: [{ code: 131026, title: "Message undeliverable", error_data: { details: "Unable to deliver message" } }],
                  },
                  { id: "wamid.4", status: "played", timestamp: "1750263900" },
                ],
              },
            },
            { field: "account_update", value: {} },
          ],
        },
      ],
    };
    expect(parseStatusUpdates(payload)).toEqual([
      { providerMessageId: "wamid.1", status: "delivered", at: "2025-06-18T16:22:53.000Z", error: null },
      { providerMessageId: "wamid.2", status: "read", at: "2025-06-18T16:23:20.000Z", error: null },
      { providerMessageId: "wamid.3", status: "failed", at: "2025-06-18T16:25:00.000Z", error: "WhatsApp error 131026: Unable to deliver message" },
    ]);
  });

  it("ignores payloads that aren't WhatsApp status updates", () => {
    expect(parseStatusUpdates(null)).toEqual([]);
    expect(parseStatusUpdates({ object: "page", entry: [] })).toEqual([]);
    expect(parseStatusUpdates({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{}] } }] }] })).toEqual([]);
  });
});
