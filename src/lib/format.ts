const DEFAULT_CURRENCY = process.env.APP_CURRENCY ?? "EGP";

export function formatCurrency(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: DEFAULT_CURRENCY
  }).format(value);
}

export function formatDateTime(iso: string): string {
  const timezone = process.env.APP_TIMEZONE ?? "Africa/Cairo";
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone
  }).format(new Date(iso));
}

export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium"
  }).format(new Date(iso));
}

/** Day of a timestamp in the shop's time zone (APP_TIMEZONE), e.g. "11 Dec 2026". */
export function formatDay(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeZone: process.env.APP_TIMEZONE ?? "Africa/Cairo"
  }).format(new Date(iso));
}

/** Format a date string (YYYY-MM-DD) for display */
export function formatDateOnly(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(
    new Date(date + "T00:00:00")
  );
}

/** Return today's date in YYYY-MM-DD format (Cairo timezone) */
export function todayInCairo(): string {
  const now = new Date();
  return now.toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
}
