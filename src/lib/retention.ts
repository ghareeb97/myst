/**
 * Photo retention (Egypt PDPL 151/2020): customer files are deleted RETENTION_DAYS (default 90) after an order is
 * delivered or cancelled. The order record stays; `orders.files_purged_at` records when its files went.
 * Run daily by /api/cron/cleanup-uploads; the rules (which orders, which files) live in the database functions
 * retention_due_files() and mark_order_files_purged() (20261211100000_photo_retention.sql).
 */

import { formatDay } from "@/lib/format";

export const DEFAULT_RETENTION_DAYS = 90;
export const RETENTION_BUCKET = "order-uploads";

/** Orders asked for per database call; at most a few hundred files each (an upload folder holds up to 300). */
const ORDERS_PER_BATCH = 50;
/** Database calls per run, so one run stays well inside the function's time limit; the rest goes next run. */
const MAX_BATCHES = 4;
/** Most paths in one Storage remove call. */
const PATHS_PER_REMOVE = 500;

type Result<T> = { data: T | null; error: { message: string } | null };

/** The parts of the service-role Supabase client the purge uses (kept small so tests can mock it). */
export type RetentionClient = {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<Result<unknown>>;
  storage: {
    from(bucket: string): { remove(paths: string[]): PromiseLike<Result<unknown[]>> };
  };
};

type DueRow = { order_id: string; code: string; final_at: string; path: string | null };

export type PurgeSummary = {
  days: number;
  /** Orders marked purged this run. */
  orders: number;
  /** Paths sent to Storage for deletion (already missing files are no error). */
  files: number;
  /** Objects Storage reports it actually deleted. */
  removed: number;
  /** Order codes marked purged this run, for the logs. */
  codes: string[];
  error?: string;
};

/** RETENTION_DAYS as a whole number of days, at least 1; empty or invalid means the default (90). */
export function retentionDays(value: string | undefined = process.env.RETENTION_DAYS): number {
  const text = value?.trim();
  if (!text) return DEFAULT_RETENTION_DAYS;
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    console.warn(`RETENTION_DAYS="${value}" is not a whole number of days (1 or more); using ${DEFAULT_RETENTION_DAYS}.`);
    return DEFAULT_RETENTION_DAYS;
  }
  return Number(text);
}

type DueOrder = { id: string; code: string; paths: string[] };

/** Rows (one per order and path, path null for an order without files) grouped by order, in the given order. */
export function groupDueRows(rows: DueRow[]): DueOrder[] {
  const byId = new Map<string, DueOrder>();
  for (const row of rows) {
    let order = byId.get(row.order_id);
    if (!order) {
      order = { id: row.order_id, code: row.code, paths: [] };
      byId.set(row.order_id, order);
    }
    if (row.path && !order.paths.includes(row.path)) order.paths.push(row.path);
  }
  return [...byId.values()];
}

/** Whole orders packed into groups of at most `max` paths (an order bigger than that gets a group of its own). */
export function packOrders(orders: DueOrder[], max = PATHS_PER_REMOVE): DueOrder[][] {
  const groups: DueOrder[][] = [];
  let current: DueOrder[] = [];
  let size = 0;
  for (const order of orders) {
    if (current.length && size + order.paths.length > max) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(order);
    size += order.paths.length;
  }
  if (current.length) groups.push(current);
  return groups;
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Deletes the files of orders past the retention period, then marks those orders purged.
 * An order is marked only after all its files were deleted, so a failed run leaves it for the next one;
 * deleting a file that is already gone is not an error, so reruns are safe.
 */
export async function purgeExpiredOrderFiles(
  client: RetentionClient,
  days: number = retentionDays(),
  options: { ordersPerBatch?: number; maxBatches?: number; pathsPerRemove?: number } = {}
): Promise<PurgeSummary> {
  const ordersPerBatch = options.ordersPerBatch ?? ORDERS_PER_BATCH;
  const maxBatches = options.maxBatches ?? MAX_BATCHES;
  const pathsPerRemove = options.pathsPerRemove ?? PATHS_PER_REMOVE;
  const summary: PurgeSummary = { days, orders: 0, files: 0, removed: 0, codes: [] };
  const bucket = client.storage.from(RETENTION_BUCKET);

  for (let batch = 0; batch < maxBatches; batch++) {
    const { data, error } = await client.rpc("retention_due_files", { p_days: days, p_limit: ordersPerBatch });
    if (error) return { ...summary, error: `retention_due_files: ${error.message}` };
    const orders = groupDueRows((data ?? []) as DueRow[]);
    if (!orders.length) break;

    let markedThisBatch = 0;
    for (const group of packOrders(orders, pathsPerRemove)) {
      const paths = group.flatMap((o) => o.paths);
      for (const part of chunk(paths, pathsPerRemove)) {
        const { data: deleted, error: removeError } = await bucket.remove(part);
        if (removeError) return { ...summary, error: `storage remove: ${removeError.message}` };
        summary.removed += deleted?.length ?? 0;
      }
      summary.files += paths.length;

      const files = Object.fromEntries(group.map((o) => [o.id, o.paths.length]));
      const { data: marked, error: markError } = await client.rpc("mark_order_files_purged", {
        p_order_ids: group.map((o) => o.id),
        p_days: days,
        p_files: files,
      });
      if (markError) return { ...summary, error: `mark_order_files_purged: ${markError.message}` };
      const markedIds = new Set((marked ?? []) as string[]);
      markedThisBatch += markedIds.size;
      summary.orders += markedIds.size;
      summary.codes.push(...group.filter((o) => markedIds.has(o.id)).map((o) => o.code));
    }

    // Nothing could be marked: the same orders would come back, so stop instead of looping.
    if (!markedThisBatch || orders.length < ordersPerBatch) break;
  }

  return summary;
}

/** What staff see instead of an order's photos once they were deleted. */
export function purgedNotice(filesPurgedAt: string): string {
  return `Photos deleted on ${formatDay(filesPurgedAt)} (retention policy)`;
}
