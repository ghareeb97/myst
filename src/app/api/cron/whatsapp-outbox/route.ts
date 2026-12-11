import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/cronAuth";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";
import { getWhatsAppProvider } from "@/lib/whatsapp/provider";
import { drainOutbox } from "@/lib/whatsapp/sender";

/**
 * Sends what's waiting in the WhatsApp outbox: retries after temporary errors and the "we got your order"
 * message for new website orders whose customer agreed to WhatsApp. Runs from vercel.json, and the same drain
 * also runs after each status change. Needs CRON_SECRET (Vercel Cron sends `Authorization: Bearer …`).
 */
export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  }
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createSupabaseAdminClient();
  const provider = getWhatsAppProvider();
  try {
    let received = 0;
    const results: Record<string, number> = {};
    // A few small batches keep the run well inside the function time limit; leftovers go next run.
    for (let batch = 0; batch < 5; batch++) {
      const out = await drainOutbox(admin, provider, { limit: 20, queueReceived: batch === 0 });
      received += out.received;
      const handled = Object.values(out.results);
      for (const s of handled) results[s] = (results[s] ?? 0) + 1;
      if (handled.length < 20) break;
    }
    return NextResponse.json({ ok: true, provider: provider.name, received, results });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
