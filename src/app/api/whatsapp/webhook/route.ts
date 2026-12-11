import { NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";
import { parseStatusUpdates, validSignature, verifySubscription } from "@/lib/whatsapp/webhook";

/**
 * Meta WhatsApp Cloud API webhook: delivery and read receipts for the customer messages we sent.
 * Configure it in the Meta app (WhatsApp > Configuration) with callback URL <myst>/api/whatsapp/webhook,
 * verify token = WHATSAPP_WEBHOOK_VERIFY_TOKEN, and subscribe to the "messages" field. See DEPLOY.md.
 */
export async function GET(request: Request) {
  const challenge = verifySubscription(new URL(request.url).searchParams, process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN);
  if (!challenge) return new NextResponse("Forbidden", { status: 403 });
  return new NextResponse(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
}

export async function POST(request: Request) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) return NextResponse.json({ error: "WHATSAPP_APP_SECRET is not configured" }, { status: 503 });

  const raw = await request.text();
  if (!validSignature(raw, request.headers.get("x-hub-signature-256"), secret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const updates = parseStatusUpdates(payload);
  if (!updates.length) return NextResponse.json({ ok: true, applied: 0 });

  const admin = createSupabaseAdminClient();
  let applied = 0;
  for (const u of updates) {
    const { data, error } = await admin.rpc("whatsapp_apply_status", {
      p_provider_message_id: u.providerMessageId,
      p_status: u.status,
      p_at: u.at,
      p_error: u.error,
    });
    // A database error answers 500 so Meta sends the webhook again later; applying a status twice is harmless.
    if (error) return NextResponse.json({ error: error.message, applied }, { status: 500 });
    if (data) applied += 1;
  }
  return NextResponse.json({ ok: true, applied });
}
