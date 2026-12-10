import type { OrderStatus } from "@/lib/types";

/**
 * Customer WhatsApp messages for online-order status changes (mystudio-web PRD §5.6).
 *
 * Each message is a WhatsApp Business *template*: the text below must be submitted to Meta word for word
 * (category "Utility", language Arabic "ar") and approved before the API will send it. {{1}}, {{2}}, … are
 * filled from `params` in order. Every template also has a URL button "تابع الطلب" whose link is
 * `<website>/order/{{1}}`, filled with the order code (`buttonParams`). The wording matches the tracking page
 * on the website (استلمنا طلبك · بنجهّزه · جاهز تستلمه / خرج للتوصيل · اتسلّم). See docs/WHATSAPP.md and DEPLOY.md.
 *
 * Template names can be changed with env vars (TEMPLATE_ENV below) if Meta makes us pick other names.
 */
export type MessageEvent = "new" | "in_progress" | "ready" | "delivered" | "cancelled";

export type StatusTemplate = { name: string; text: string };

export const STATUS_TEMPLATES = {
  order_received: {
    name: "order_received",
    text: "أهلاً {{1}}، استلمنا طلبك {{2}} في ماي ستوديو. هنراجعه ونبعتلك رسالة أول ما نبدأ نجهّزه.",
  },
  order_in_progress: {
    name: "order_in_progress",
    text: "أهلاً {{1}}، بنجهّز طلبك {{2}} دلوقتي في ماي ستوديو. هنبعتلك رسالة أول ما يجهز.",
  },
  order_ready_pickup: {
    name: "order_ready_pickup",
    text:
      "أهلاً {{1}}، طلبك {{2}} جاهز تستلمه من ماي ستوديو: 47 شارع عمر لطفي، كامب شيزار، قدام محطة الترام. " +
      "مفتوح من 9:30 ص لـ 10 م. الإجمالي {{3}} ج.م تدفعه وانت بتستلم.",
  },
  order_out_for_delivery: {
    name: "order_out_for_delivery",
    text: "أهلاً {{1}}، طلبك {{2}} خرج للتوصيل. الإجمالي {{3}} ج.م تدفعه عند الاستلام.",
  },
  order_delivered: {
    name: "order_delivered",
    text: "أهلاً {{1}}، طلبك {{2}} اتسلّم. شكراً إنك اخترت ماي ستوديو، مستنيينك تاني.",
  },
  order_cancelled: {
    name: "order_cancelled",
    text: "أهلاً {{1}}، طلبك {{2}} اتلغى. لو عندك أي سؤال رد على الرسالة دي.",
  },
} as const satisfies Record<string, StatusTemplate>;

export type TemplateKey = keyof typeof STATUS_TEMPLATES;

/** Env var that overrides each template's name at Meta. */
export const TEMPLATE_ENV: Record<TemplateKey, string> = {
  order_received: "WHATSAPP_TEMPLATE_RECEIVED",
  order_in_progress: "WHATSAPP_TEMPLATE_IN_PROGRESS",
  order_ready_pickup: "WHATSAPP_TEMPLATE_READY_PICKUP",
  order_out_for_delivery: "WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY",
  order_delivered: "WHATSAPP_TEMPLATE_DELIVERED",
  order_cancelled: "WHATSAPP_TEMPLATE_CANCELLED",
};

/** Template name at Meta: the env override when set (lowercase letters, digits and underscores), else the default. */
export function templateName(key: TemplateKey, env: Record<string, string | undefined> = process.env): string {
  const override = env[TEMPLATE_ENV[key]]?.trim();
  return override && /^[a-z0-9_]{1,512}$/.test(override) ? override : STATUS_TEMPLATES[key].name;
}

/** Template language code at Meta (WHATSAPP_TEMPLATE_LANGUAGE, default "ar"). Must match the approved template. */
export function templateLanguage(env: Record<string, string | undefined> = process.env): string {
  const code = env.WHATSAPP_TEMPLATE_LANGUAGE?.trim();
  return code && /^[a-z]{2,3}(_[A-Z]{2})?$/.test(code) ? code : "ar";
}

/** Order tracking page on the public website, or null when MYSTUDIO_WEBSITE_URL isn't set. */
export function trackingUrl(code: string, env: Record<string, string | undefined> = process.env): string | null {
  const base = env.MYSTUDIO_WEBSITE_URL?.trim().replace(/\/+$/, "");
  if (!base || !/^https?:\/\/[^\s/]+/.test(base)) return null;
  return `${base}/order/${encodeURIComponent(code)}`;
}

export type OrderForMessage = {
  code: string;
  customer_name: string;
  customer_phone: string;
  delivery_method: "pickup" | "delivery";
  total: number;
};

export type StatusMessage = {
  event: MessageEvent;
  template: string;
  language: string;
  /** Body {{1}}, {{2}}, … values. */
  params: string[];
  /** URL button suffix values: the order code. */
  buttonParams: string[];
  /** Rendered body, exactly what the template shows the customer. */
  body: string;
  trackingUrl: string | null;
};

/** Fill {{n}} slots (1-based) with params; unknown slots are left as they are. */
export function renderTemplate(text: string, params: string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (slot, n: string) => params[Number(n) - 1] ?? slot);
}

/** 285 -> "285", 87.5 -> "87.50": whole pounds without decimals, like the website. */
export function formatAmount(total: number): string {
  return Number.isInteger(total) ? String(total) : total.toFixed(2);
}

/** First name only: friendlier, and keeps a long full name from crowding the message. */
export function firstName(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] || fullName.trim();
}

/**
 * Egyptian mobile number in international form without "+" (what wa.me expects; the Meta provider adds the
 * "+"), or null if it isn't one. Accepts the forms submit_order stores (01xxxxxxxxx) and a few messy ones.
 */
export function toWhatsAppNumber(phone: string): string | null {
  const ascii = phone.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  let digits = ascii.replace(/\D/g, "");
  if (digits.startsWith("0020")) digits = digits.slice(2);
  if (/^01[0125]\d{8}$/.test(digits)) return `2${digits}`;
  if (/^201[0125]\d{8}$/.test(digits)) return digits;
  return null;
}

/** The message for an order that just moved to `status` (or was just placed: "new"), or null when there is none. */
export function statusMessage(
  order: OrderForMessage,
  status: OrderStatus,
  env: Record<string, string | undefined> = process.env
): StatusMessage | null {
  const name = firstName(order.customer_name);
  const amount = formatAmount(order.total);
  let key: TemplateKey;
  let params: string[];

  switch (status) {
    case "new":
      key = "order_received";
      params = [name, order.code];
      break;
    case "in_progress":
      key = "order_in_progress";
      params = [name, order.code];
      break;
    case "ready":
      key = order.delivery_method === "delivery" ? "order_out_for_delivery" : "order_ready_pickup";
      params = [name, order.code, amount];
      break;
    case "delivered":
      key = "order_delivered";
      params = [name, order.code];
      break;
    case "cancelled":
      key = "order_cancelled";
      params = [name, order.code];
      break;
    default:
      return null;
  }

  return {
    event: status,
    template: templateName(key, env),
    language: templateLanguage(env),
    params,
    buttonParams: [order.code],
    body: renderTemplate(STATUS_TEMPLATES[key].text, params),
    trackingUrl: trackingUrl(order.code, env),
  };
}

/** The text staff send by hand: the template body plus the tracking link the template's button would open. */
export function manualText(body: string, link: string | null): string {
  return link ? `${body}\nتابع طلبك: ${link}` : body;
}

/** wa.me link that opens WhatsApp with the message ready to send, for staff to send by hand. */
export function manualSendLink(toPhone: string, body: string): string {
  return `https://wa.me/${toPhone}?text=${encodeURIComponent(body)}`;
}
