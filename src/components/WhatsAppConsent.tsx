"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/Toast";

const STATE_TEXT: Record<"yes" | "no" | "unknown", string> = {
  yes: "Customer agreed to WhatsApp updates. Messages are sent automatically.",
  no: "Customer said no to WhatsApp updates. Nothing is sent automatically.",
  unknown: "Not asked yet: nothing is sent automatically. Ask the customer before turning it on.",
};

/** Whether the server may message this customer on WhatsApp (orders.whatsapp_opt_in), with one button to change it. */
export function WhatsAppConsent({ orderId, optIn, canEdit }: { orderId: string; optIn: boolean | null; canEdit: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const state = optIn === true ? "yes" : optIn === false ? "no" : "unknown";
  const next = optIn !== true;

  async function save() {
    setSaving(true);
    try {
      const response = await fetch(`/api/orders/${orderId}/whatsapp-consent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optIn: next }),
      });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Request failed.");
      toast.success(next ? "WhatsApp updates on for this customer." : "WhatsApp updates off for this customer.");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Unexpected error.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="order-actions" style={{ alignItems: "center" }}>
      <p className="help-text" style={{ margin: 0, flex: "1 1 16rem" }}>
        {STATE_TEXT[state]}
      </p>
      {canEdit ? (
        <button type="button" className="btn sm ghost" disabled={saving} onClick={save}>
          {saving ? "Saving..." : next ? "Customer agreed" : "Stop WhatsApp updates"}
        </button>
      ) : null}
    </div>
  );
}
