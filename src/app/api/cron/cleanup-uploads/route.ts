import { NextResponse } from "next/server";
import { cronAuthorized } from "@/lib/cronAuth";
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin";
import { purgeExpiredOrderFiles, retentionDays, type RetentionClient } from "@/lib/retention";

/**
 * Daily Storage cleanup (vercel.json):
 * 1. Deletes website uploads that no order uses after 24 hours: photos removed before submitting,
 *    abandoned orders and junk uploads through the public anon key.
 * 2. Photo retention: deletes the files of orders delivered or cancelled at least RETENTION_DAYS (default 90)
 *    ago and marks those orders purged (orders.files_purged_at). The order records stay.
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`; without CRON_SECRET set this route refuses to run.
 */
export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  }
  if (!cronAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createSupabaseAdminClient();
  const errors: string[] = [];
  let removed = 0;

  // A few batches per run keeps the function well inside its time limit; leftovers go next run.
  for (let batch = 0; batch < 5; batch++) {
    const { data: paths, error } = await admin.rpc("orphan_upload_paths", {
      p_older_than: "24 hours",
      p_limit: 500
    });
    if (error) {
      errors.push(`orphan_upload_paths: ${error.message}`);
      break;
    }
    const list = (paths ?? []) as string[];
    if (!list.length) break;

    const { error: removeError } = await admin.storage.from("order-uploads").remove(list);
    if (removeError) {
      errors.push(`orphan remove: ${removeError.message}`);
      break;
    }
    removed += list.length;
    if (list.length < 500) break;
  }

  // Retention runs even when the orphan step failed: the two are independent.
  const retention = await purgeExpiredOrderFiles(admin as unknown as RetentionClient, retentionDays());
  if (retention.error) errors.push(retention.error);

  console.info(
    `cleanup-uploads: ${removed} orphan uploads removed; retention ${retention.days} days: ` +
      `${retention.orders} orders purged (${retention.files} files, ${retention.removed} deleted)` +
      (retention.codes.length ? ` [${retention.codes.join(", ")}]` : "") +
      (errors.length ? `; errors: ${errors.join(" | ")}` : "")
  );

  const body = {
    ok: !errors.length,
    removed,
    retention: { days: retention.days, orders: retention.orders, files: retention.files, removed: retention.removed },
    ...(errors.length ? { errors } : {})
  };
  return NextResponse.json(body, { status: errors.length ? 500 : 200 });
}
