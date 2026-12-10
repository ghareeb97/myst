import { NextResponse } from "next/server";
import { startPayment, type Rpc } from "@/lib/payments/flow";
import { normalizeOrderCode, paymobConfig } from "@/lib/payments/paymob";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

export const dynamic = "force-dynamic";

/**
 * Public (no staff login): the website's "pay online" button posts a plain HTML form here with the order
 * code. The amount comes from the order in the database. Answers 303 to Paymob's Unified Checkout, or back
 * to the website's tracking page with ?pay=error&reason=… . Without Paymob keys this route does not exist (404).
 */
export async function POST(request: Request) {
  const config = paymobConfig();
  if (!config) return new NextResponse(null, { status: 404 });

  let raw: unknown = null;
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
    raw = body?.code;
  } else {
    const form = await request.formData().catch(() => null);
    raw = form?.get("code");
  }
  const code = normalizeOrderCode(raw);
  if (!code) return NextResponse.redirect(`${config.websiteUrl}/order`, 303);

  const admin = createSupabaseAdminClient();
  const rpc: Rpc = (fn, args) => admin.rpc(fn, args);
  const { redirect } = await startPayment(config, code, rpc);
  return NextResponse.redirect(redirect, 303);
}
