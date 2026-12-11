import { createHmac } from "node:crypto";

/**
 * Signed upload URLs for the public website (mystudio-web). The browser asks for one URL per photo; this
 * module checks the request, keys the client by a hash of its IP, asks the database whether the client and
 * the upload folder are within their limits (upload_grant, migration 20261211200000) and, if so, signs one
 * path in the private order-uploads bucket. The browser then PUTs the file to Storage itself (with progress).
 */

export const BUCKET = "order-uploads";
export const MAX_UPLOAD_BYTES = 31_457_280; // 30 MB, the bucket's file_size_limit
export const UPLOAD_MIME_TYPES = ["image/jpeg", "image/png", "image/heic", "image/heif", "image/webp"] as const;

const PATH_RE = /^pending\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/]+$/;

export type SignRequest = { path: string; size: number; type: string };

/** The JSON body the website sends ({path, size, type}); null when anything is off. */
export function parseSignRequest(body: unknown): SignRequest | null {
  if (!body || typeof body !== "object") return null;
  const { path, size, type } = body as Record<string, unknown>;
  if (typeof path !== "string" || path.length > 300 || !PATH_RE.test(path)) return null;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_UPLOAD_BYTES) return null;
  if (typeof type !== "string" || !(UPLOAD_MIME_TYPES as readonly string[]).includes(type)) return null;
  return { path, size, type };
}

/**
 * The client's IP as Vercel reports it. Vercel overwrites these headers at its edge, so a browser can't
 * choose them. Locally (next dev) it is the loopback address.
 */
export function clientIp(headers: Headers): string {
  const first = (v: string | null) => v?.split(",")[0]?.trim() || null;
  return (
    first(headers.get("x-vercel-forwarded-for")) ??
    first(headers.get("x-real-ip")) ??
    first(headers.get("x-forwarded-for")) ??
    "unknown"
  );
}

/**
 * What one "client" is: an IPv4 address, or an IPv6 /64 (one home or phone usually owns a whole /64 and can
 * pick any address in it). IPv4-mapped IPv6 counts as the IPv4 address.
 */
export function rateLimitSubject(ip: string): string {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!raw.includes(":")) return raw;
  const [head, tail = ""] = raw.split("::");
  const left = head ? head.split(":") : [];
  const right = raw.includes("::") && tail ? tail.split(":") : [];
  const groups = raw.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  if (groups.length < 4 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return raw;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** HMAC of the client subject, so the database never stores an IP address. 64 hex characters. */
export function clientKey(ip: string, secret: string): string {
  return createHmac("sha256", secret).update(`upload-client:${rateLimitSubject(ip)}`).digest("hex");
}

/** The website's origin from WEBSITE_URL, or null when it isn't a usable URL. */
export function websiteOrigin(websiteUrl: string | undefined): string | null {
  if (!websiteUrl) return null;
  try {
    return new URL(websiteUrl).origin;
  } catch {
    return null;
  }
}

export type GrantResult =
  | { status: "ok" }
  | { status: "exists" }
  | { status: "limited"; scope: "minute" | "hour" | "folder"; reason: string; retry_after: number | null };

export type SignDeps = {
  /** upload_grant(p_client, p_path, p_bytes) through the service-role client. */
  grant: (client: string, path: string, bytes: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  /** Storage createSignedUploadUrl(path) through the service-role client. */
  sign: (path: string) => PromiseLike<{ data: { token: string } | null; error: { message: string } | null }>;
};

export type SignOutcome = { status: number; body: Record<string, unknown> };

/** One sign request after the origin check: validate, check limits, sign. Never throws. */
export async function handleSign(body: unknown, client: string, deps: SignDeps): Promise<SignOutcome> {
  const req = parseSignRequest(body);
  if (!req) return { status: 400, body: { error: "invalid_upload" } };

  let grant: GrantResult;
  try {
    const { data, error } = await deps.grant(client, req.path, req.size);
    if (error) {
      if (/invalid_upload/.test(error.message)) return { status: 400, body: { error: "invalid_upload" } };
      console.error("[uploads/sign] upload_grant failed:", error.message);
      return { status: 503, body: { error: "unavailable" } };
    }
    grant = data as GrantResult;
  } catch (err) {
    console.error("[uploads/sign] upload_grant threw:", err);
    return { status: 503, body: { error: "unavailable" } };
  }

  if (grant?.status === "exists") return { status: 200, body: { status: "exists" } };
  if (grant?.status === "limited") {
    return {
      status: 429,
      body: { error: "rate_limited", scope: grant.scope, reason: grant.reason, retry_after: grant.retry_after },
    };
  }
  if (grant?.status !== "ok") {
    console.error("[uploads/sign] unexpected upload_grant result:", grant);
    return { status: 503, body: { error: "unavailable" } };
  }

  try {
    const { data, error } = await deps.sign(req.path);
    if (error) {
      // Uploaded between the check and the signing (a parallel retry): nothing left to do.
      if (/already exists/i.test(error.message)) return { status: 200, body: { status: "exists" } };
      console.error("[uploads/sign] createSignedUploadUrl failed:", error.message);
      return { status: 503, body: { error: "unavailable" } };
    }
    if (!data?.token) return { status: 503, body: { error: "unavailable" } };
    return { status: 200, body: { status: "ok", path: req.path, token: data.token } };
  } catch (err) {
    console.error("[uploads/sign] createSignedUploadUrl threw:", err);
    return { status: 503, body: { error: "unavailable" } };
  }
}
