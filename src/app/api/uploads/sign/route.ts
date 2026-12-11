import { NextResponse } from "next/server";
import { BUCKET, clientIp, clientKey, handleSign, websiteOrigin } from "@/lib/uploads/sign";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const dynamic = "force-dynamic";

/**
 * Public (no staff login): the website asks here for a signed upload URL, one per photo, before it PUTs the
 * photo to Storage. Rate limited per client IP and per upload folder in the database (upload_grant). Only the
 * website's own origin (WEBSITE_URL) may call it from a browser. Without WEBSITE_URL the route does not exist.
 *
 * Body: {"path":"pending/<uuid>/<file>","size":<bytes>,"type":"image/jpeg"}. The website sends it as
 * text/plain so the browser makes no CORS preflight (one round trip, not two).
 * Answers: 200 {status:"ok",path,token} · 200 {status:"exists"} · 429 {error:"rate_limited",scope,reason,
 * retry_after} · 400 {error:"invalid_upload"} · 403 {error:"origin"} · 503 {error:"unavailable"}.
 */
export async function POST(request: Request) {
  const allowed = websiteOrigin(process.env.WEBSITE_URL);
  if (!allowed) return new NextResponse(null, { status: 404 });

  const origin = request.headers.get("origin");
  if (origin !== allowed) return json({ error: "origin" }, 403, null);

  const secret = process.env.UPLOAD_LIMIT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return json({ error: "unavailable" }, 503, origin);

  const body: unknown = await request
    .text()
    .then((t) => (t.length > 2000 ? null : JSON.parse(t)))
    .catch(() => null);

  const admin = createSupabaseAdminClient();
  const outcome = await handleSign(body, clientKey(clientIp(request.headers), secret), {
    grant: (client, path, bytes) => admin.rpc("upload_grant", { p_client: client, p_path: path, p_bytes: bytes }),
    sign: (path) => admin.storage.from(BUCKET).createSignedUploadUrl(path),
  });
  const res = json(outcome.body, outcome.status, origin);
  const wait = outcome.body.retry_after;
  if (outcome.status === 429 && typeof wait === "number") res.headers.set("Retry-After", String(wait));
  return res;
}

/** A preflight only happens if a browser adds headers the website doesn't send; answer it anyway. */
export function OPTIONS(request: Request) {
  const allowed = websiteOrigin(process.env.WEBSITE_URL);
  const origin = request.headers.get("origin");
  if (!allowed || origin !== allowed) return new NextResponse(null, { status: 403 });
  const res = new NextResponse(null, { status: 204 });
  cors(res, origin);
  res.headers.set("Access-Control-Allow-Methods", "POST");
  res.headers.set("Access-Control-Allow-Headers", "content-type");
  res.headers.set("Access-Control-Max-Age", "86400");
  return res;
}

function json(body: Record<string, unknown>, status: number, origin: string | null) {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (origin) cors(res, origin);
  return res;
}

function cors(res: NextResponse, origin: string) {
  res.headers.set("Access-Control-Allow-Origin", origin);
  res.headers.set("Vary", "Origin");
}
