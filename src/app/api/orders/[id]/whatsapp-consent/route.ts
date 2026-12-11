import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiUser } from "@/lib/apiAuth";
import { canHandleOrders } from "@/lib/authz";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";

const consentSchema = z.object({ optIn: z.boolean() });

type Context = {
  params: Promise<{ id: string }>;
};

/** Staff record whether the customer agreed to WhatsApp order updates (set_order_whatsapp_opt_in). */
export async function POST(request: Request, context: Context) {
  const auth = await requireApiUser();
  if (!auth.ok) return auth.response;
  if (!canHandleOrders(auth.profile.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await context.params;
  const parsed = consentSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const admin = createSupabaseAdminClient();
  const { data, error } = await admin.rpc("set_order_whatsapp_opt_in", {
    p_order_id: id,
    p_opt_in: parsed.data.optIn,
    p_actor_id: auth.profile.id,
  });
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  return NextResponse.json({ ok: true, optIn: data });
}
