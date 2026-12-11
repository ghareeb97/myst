import { formatDateTime } from "@/lib/format";
import { manualSendLink, manualText, type MessageEvent } from "@/lib/whatsapp/messages";
import { WhatsAppConsent } from "@/components/WhatsAppConsent";

export type OutboxStatus = "pending" | "sending" | "sent" | "delivered" | "read" | "failed" | "logged" | "skipped";

export type OutboxRow = {
  id: string;
  event: MessageEvent;
  to_phone: string;
  body: string;
  tracking_url: string | null;
  status: OutboxStatus;
  error: string | null;
  attempts: number;
  next_attempt_at: string | null;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
};

const EVENT_LABEL: Record<MessageEvent, { pickup: string; delivery: string }> = {
  new: { pickup: "Order received", delivery: "Order received" },
  in_progress: { pickup: "In progress", delivery: "In progress" },
  ready: { pickup: "Ready for pickup", delivery: "Out for delivery" },
  delivered: { pickup: "Delivered", delivery: "Delivered" },
  cancelled: { pickup: "Cancelled", delivery: "Cancelled" },
};

const STATUS_CHIP: Record<OutboxStatus, { className: string; label: string }> = {
  pending: { className: "chip", label: "Queued" },
  sending: { className: "chip", label: "Sending" },
  sent: { className: "chip accent", label: "Sent" },
  delivered: { className: "chip success", label: "Delivered" },
  read: { className: "chip success", label: "Read" },
  failed: { className: "chip danger", label: "Failed" },
  logged: { className: "chip warning", label: "Not sent: WhatsApp not connected" },
  skipped: { className: "chip warning", label: "Not sent: no WhatsApp consent" },
};

/** The time that goes with the row's state: read, delivered, sent, failed or queued. */
function stateTime(m: OutboxRow): string {
  return m.read_at ?? m.delivered_at ?? m.sent_at ?? m.failed_at ?? m.created_at;
}

/**
 * The WhatsApp messages this order produced and where each one stands (queued, sent, delivered, read, failed
 * with the reason). Rows that didn't go out automatically (failed, not connected, no consent) keep a
 * "Send on WhatsApp" button that opens WhatsApp with the same Arabic text, for sending by hand.
 */
export function CustomerMessages({
  orderId,
  rows,
  deliveryMethod,
  optIn,
  canEdit,
}: {
  orderId: string;
  rows: OutboxRow[];
  deliveryMethod: "pickup" | "delivery";
  optIn: boolean | null;
  canEdit: boolean;
}) {
  return (
    <section className="card stack reveal">
      <h2>Customer messages</h2>
      <WhatsAppConsent orderId={orderId} optIn={optIn} canEdit={canEdit} />
      {rows.length === 0 ? (
        <p className="help-text">
          The customer gets a WhatsApp message when you mark the order in progress, ready, delivered or cancelled.
        </p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {rows.map((m) => {
            const chip = STATUS_CHIP[m.status] ?? { className: "chip", label: m.status };
            const canSendByHand =
              (m.status === "logged" || m.status === "failed" || m.status === "skipped") && /^\d{8,15}$/.test(m.to_phone);
            const retrying = m.status === "pending" && m.attempts > 0;
            return (
              <li key={m.id} className="stack" style={{ gap: 6 }}>
                <div className="order-actions" style={{ alignItems: "center" }}>
                  <strong>{EVENT_LABEL[m.event]?.[deliveryMethod] ?? m.event}</strong>
                  <span className={chip.className}>{chip.label}</span>
                  <span className="muted" style={{ fontSize: "0.85rem" }}>
                    {formatDateTime(stateTime(m))}
                  </span>
                </div>
                <p className="help-text" dir="rtl" lang="ar" style={{ margin: 0 }}>
                  {m.body}
                </p>
                {retrying ? (
                  <p className="help-text" style={{ margin: 0 }}>
                    Try {m.attempts} didn&apos;t go through{m.error ? ` (${m.error})` : ""}. Trying again
                    {m.next_attempt_at ? ` after ${formatDateTime(m.next_attempt_at)}` : " soon"}.
                  </p>
                ) : null}
                {m.status === "failed" && m.error ? (
                  <p className="help-text" role="note" style={{ margin: 0, color: "var(--danger-500)" }}>
                    {m.error}
                  </p>
                ) : null}
                {canSendByHand ? (
                  <a
                    className="btn sm"
                    style={{ alignSelf: "flex-start" }}
                    href={manualSendLink(m.to_phone, manualText(m.body, m.tracking_url))}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Send on WhatsApp
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
