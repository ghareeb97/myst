import { formatCurrency } from "@/lib/format";

export type PaymentStatus = "starting" | "pending" | "paid" | "failed" | "review" | "refunded";

/** One online payment attempt as staff may read it (order_payments without the client secret). */
export type OrderPayment = {
  id: string;
  attempt: number;
  provider: string;
  status: PaymentStatus;
  amount: number;
  currency: string;
  intention_id: string | null;
  provider_order_id: string | null;
  transaction_id: string | null;
  source_type: string | null;
  source_sub_type: string | null;
  source_pan: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
};

export const ORDER_PAYMENT_COLUMNS =
  "id, attempt, provider, status, amount, currency, intention_id, provider_order_id, transaction_id, source_type, source_sub_type, source_pan, error, created_at, updated_at, paid_at";

const STATUS_LABEL: Record<PaymentStatus, string> = {
  starting: "Starting",
  pending: "Waiting for Paymob",
  paid: "Paid online",
  failed: "Failed",
  review: "Needs review",
  refunded: "Refunded",
};

export function paymentStatusLabel(status: PaymentStatus): string {
  return STATUS_LABEL[status] ?? status;
}

export function paymentStatusChip(status: PaymentStatus): string {
  if (status === "paid") return "chip success";
  if (status === "review") return "chip danger";
  if (status === "failed") return "chip warning";
  if (status === "refunded") return "chip";
  return "chip accent";
}

const ERROR_LABEL: Record<string, string> = {
  amount_mismatch: "Paymob reported a different amount than the order: check the Paymob dashboard before handing over.",
  duplicate_payment: "This order was already paid by another attempt: refund one of them in the Paymob dashboard.",
  declined: "Declined by the bank or wallet.",
};

export function paymentErrorText(error: string | null): string | null {
  if (!error) return null;
  return ERROR_LABEL[error] ?? error;
}

/** e.g. "Card · MasterCard ···2346" or "Wallet · 01010101010". */
export function paymentSourceText(p: Pick<OrderPayment, "source_type" | "source_sub_type" | "source_pan">): string | null {
  if (!p.source_type) return null;
  const type = p.source_type.charAt(0).toUpperCase() + p.source_type.slice(1);
  const sub = p.source_sub_type && p.source_sub_type.toLowerCase() !== p.source_type.toLowerCase() ? ` · ${p.source_sub_type}` : "";
  const pan = p.source_pan ? (p.source_type === "card" ? ` ···${p.source_pan.slice(-4)}` : ` · ${p.source_pan}`) : "";
  return `${type}${sub}${pan}`;
}

/** The attempt that decides the order's online payment state: a settled one wins over a newer unfinished one. */
export function currentPayment(payments: OrderPayment[]): OrderPayment | null {
  const settled = (p: OrderPayment) => p.status === "paid" || p.status === "review" || p.status === "refunded";
  return [...payments].sort((a, b) => Number(settled(b)) - Number(settled(a)) || b.attempt - a.attempt)[0] ?? null;
}

/** History lines for the payment_* order events; null for other actions. */
export function paymentEventText(action: string, d: Record<string, unknown>): string | null {
  if (!action.startsWith("payment_")) return null;
  const amount = formatCurrency(Number(d.amount ?? 0));
  const attempt = d.attempt ? ` (attempt ${String(d.attempt)})` : "";
  switch (action) {
    case "payment_started":
      return `Customer started paying online, ${amount}${attempt}`;
    case "payment_pending":
      return `Online payment pending at Paymob${attempt}`;
    case "payment_paid":
      return `Paid online, ${amount}${attempt}`;
    case "payment_failed":
      return `Online payment failed${attempt}`;
    case "payment_review":
      return `Online payment needs review${attempt}: ${paymentErrorText(String(d.error ?? "")) ?? ""}`;
    case "payment_refunded":
      return `Online payment refunded or voided${attempt}`;
    default:
      return null;
  }
}
