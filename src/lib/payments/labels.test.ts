import { describe, expect, it } from "vitest";
import { currentPayment, paymentEventText, paymentSourceText, type OrderPayment } from "./labels";

const base: OrderPayment = {
  id: "1",
  attempt: 1,
  provider: "paymob",
  status: "failed",
  amount: 100,
  currency: "EGP",
  intention_id: null,
  provider_order_id: null,
  transaction_id: null,
  source_type: null,
  source_sub_type: null,
  source_pan: null,
  error: null,
  created_at: "",
  updated_at: "",
  paid_at: null,
};

describe("payment labels", () => {
  it("prefers a settled attempt over a newer unfinished one", () => {
    const paid = { ...base, id: "1", attempt: 1, status: "paid" as const };
    const pending = { ...base, id: "2", attempt: 2, status: "pending" as const };
    expect(currentPayment([pending, paid])?.id).toBe("1");
    expect(currentPayment([{ ...base, attempt: 1 }, { ...base, id: "3", attempt: 3, status: "pending" }])?.id).toBe("3");
    expect(currentPayment([])).toBeNull();
  });

  it("describes the payment source", () => {
    expect(paymentSourceText({ source_type: "card", source_sub_type: "MasterCard", source_pan: "2346" })).toBe("Card · MasterCard ···2346");
    expect(paymentSourceText({ source_type: "wallet", source_sub_type: "wallet", source_pan: "01010101010" })).toBe("Wallet · 01010101010");
    expect(paymentSourceText({ source_type: null, source_sub_type: null, source_pan: null })).toBeNull();
  });

  it("writes history lines only for payment events", () => {
    expect(paymentEventText("payment_paid", { amount: 150.5, attempt: 2 })).toContain("Paid online");
    expect(paymentEventText("payment_review", { error: "amount_mismatch" })).toContain("different amount");
    expect(paymentEventText("status", {})).toBeNull();
  });
});
