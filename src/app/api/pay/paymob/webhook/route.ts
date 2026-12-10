import { NextResponse } from "next/server";
import { handleWebhook, type Rpc } from "@/lib/payments/flow";
import { paymobConfig } from "@/lib/payments/paymob";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const dynamic = "force-dynamic";

/**
 * Paymob's "transaction processed" callback (server to server). Set as notification_url on every intention.
 * Verified with HMAC-SHA512 over the documented fields before anything is written; recording is idempotent,
 * so Paymob's retries are harmless. Without Paymob keys this route does not exist (404).
 */
export async function POST(request: Request) {
  const config = paymobConfig();
  if (!config) return new NextResponse(null, { status: 404 });

  const payload = await request.json().catch(() => null);
  const hmac = new URL(request.url).searchParams.get("hmac");
  const admin = createSupabaseAdminClient();
  const rpc: Rpc = (fn, args) => admin.rpc(fn, args);
  const { status, body } = await handleWebhook(config, payload, hmac, rpc);
  return NextResponse.json(body, { status });
}
