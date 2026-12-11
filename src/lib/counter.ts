/**
 * QR at the counter (website PRD §5.8): walk-in orders placed from the QR sign in the studio. Each gets a short
 * counter code (3 digits, unique per studio day) from submit_order; see 20261211300000_counter_walk_in.sql.
 */

const ARABIC_DIGITS = /[٠-٩۰-۹]/g;

/** "٤٨٢" or "۴۸۲" -> "482" (customers read the code off an Arabic page; staff may type it either way). */
export function toLatinDigits(text: string): string {
  return text.replace(ARABIC_DIGITS, (d) => String((d.charCodeAt(0) & 0xf) % 10));
}

/**
 * The studio's calendar day as YYYY-MM-DD, matching studio_today() in the database (settings.timezone,
 * Africa/Cairo by default), so "today's walk-ins" means the same thing in both places.
 */
export function studioDay(now: Date = new Date(), timeZone: string = process.env.APP_TIMEZONE || "Africa/Cairo"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * The studio day as the database sees it (studio_today(), from settings.timezone), so the walk-in queue and
 * counter-code search use the same date submit_order stamped on the order. Falls back to studioDay() if the RPC
 * is unavailable.
 */
export async function databaseStudioDay(supabase: {
  rpc: (fn: "studio_today") => PromiseLike<{ data: unknown; error: unknown }>;
}): Promise<string> {
  const { data, error } = await supabase.rpc("studio_today");
  return !error && typeof data === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data) ? data : studioDay();
}

export type OrderSearch = { kind: "counter"; code: string } | { kind: "text"; text: string } | null;

/**
 * What the Online Orders search box means: 3-4 digits = a counter code from today's walk-ins, anything else =
 * part of an order code, phone or name. Characters that would break a PostgREST filter are dropped.
 */
export function parseOrderSearch(raw: string | undefined | null): OrderSearch {
  const q = toLatinDigits(raw ?? "").trim();
  if (/^[0-9]{3,4}$/.test(q)) return { kind: "counter", code: q };
  const text = q.replace(/[^\p{L}\p{N} \-+]/gu, "").replace(/\s+/g, " ").trim();
  return text ? { kind: "text", text } : null;
}

/**
 * The public website's origin, without a trailing slash: MYSTUDIO_WEBSITE_URL (also used for WhatsApp links),
 * else WEBSITE_URL (online payments), else the website's local dev server outside production; null when unset in
 * production (the sign then says so instead of printing a QR code that leads nowhere).
 */
export function websiteUrl(env: Record<string, string | undefined> = process.env): string | null {
  const url = (env.MYSTUDIO_WEBSITE_URL?.trim() || env.WEBSITE_URL?.trim() || "").replace(/\/+$/, "");
  if (/^https?:\/\/[^\s/]+/.test(url)) return url;
  return env.NODE_ENV === "production" ? null : "http://localhost:3000";
}

/** Where the counter QR code points: the website's walk-in print page. */
export const counterUrl = (origin: string) => `${origin}/counter`;

/** The address printed under the QR code for people who'd rather type it: "mystudioeg.com/counter". */
export const displayUrl = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "");
