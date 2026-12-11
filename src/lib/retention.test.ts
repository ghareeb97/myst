import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETENTION_DAYS,
  groupDueRows,
  packOrders,
  purgedNotice,
  purgeExpiredOrderFiles,
  retentionDays,
  type RetentionClient,
} from "@/lib/retention";

type Row = { order_id: string; code: string; final_at: string; path: string | null };

const row = (order: string, path: string | null): Row => ({
  order_id: order,
  code: `MS-${order.toUpperCase()}`,
  final_at: "2026-09-01T00:00:00Z",
  path,
});

/**
 * A fake service-role client: `due` holds the database's due rows; mark_order_files_purged removes the marked
 * orders from it (like files_purged_at does), and Storage remove deletes from `stored`.
 */
function fakeClient(due: Row[], opts: { stored?: string[]; removeError?: string; failRemoveCall?: number; markError?: string; markNothing?: boolean } = {}) {
  const stored = new Set(opts.stored ?? due.flatMap((r) => (r.path ? [r.path] : [])));
  const calls = { due: [] as Record<string, unknown>[], remove: [] as string[][], mark: [] as Record<string, unknown>[] };
  let removeCalls = 0;
  const client: RetentionClient = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === "retention_due_files") {
        calls.due.push(args);
        const limit = Number(args.p_limit);
        const ids = [...new Set(due.map((r) => r.order_id))].slice(0, limit);
        return { data: due.filter((r) => ids.includes(r.order_id)), error: null };
      }
      if (fn === "mark_order_files_purged") {
        calls.mark.push(args);
        if (opts.markError) return { data: null, error: { message: opts.markError } };
        if (opts.markNothing) return { data: [], error: null };
        const ids = args.p_order_ids as string[];
        due = due.filter((r) => !ids.includes(r.order_id));
        return { data: ids, error: null };
      }
      throw new Error(`unexpected rpc ${fn}`);
    }),
    storage: {
      from: vi.fn(() => ({
        remove: vi.fn(async (paths: string[]) => {
          removeCalls++;
          calls.remove.push(paths);
          if (opts.removeError && (!opts.failRemoveCall || opts.failRemoveCall === removeCalls)) {
            return { data: null, error: { message: opts.removeError } };
          }
          const deleted = paths.filter((p) => stored.delete(p)).map((name) => ({ name }));
          return { data: deleted, error: null };
        }),
      })),
    },
  };
  return { client, calls, stored, due: () => due };
}

describe("retentionDays", () => {
  it("defaults to 90 when unset or empty", () => {
    expect(retentionDays(undefined)).toBe(DEFAULT_RETENTION_DAYS);
    expect(retentionDays("  ")).toBe(90);
  });
  it("reads a whole number of days", () => {
    expect(retentionDays("30")).toBe(30);
    expect(retentionDays(" 180 ")).toBe(180);
  });
  it("falls back to 90 for invalid values instead of deleting early", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const bad of ["0", "-5", "abc", "12.5", "90d"]) expect(retentionDays(bad)).toBe(90);
    expect(warn).toHaveBeenCalledTimes(5);
    warn.mockRestore();
  });
});

describe("purgedNotice", () => {
  it("names the day in the shop's time zone", () => {
    // 23:30 UTC on 10 Dec is already 11 Dec in Cairo.
    expect(purgedNotice("2026-12-10T23:30:00Z")).toBe("Photos deleted on 11 Dec 2026 (retention policy)");
  });
});

describe("groupDueRows / packOrders", () => {
  it("groups paths per order and keeps orders without files", () => {
    const groups = groupDueRows([row("a", "pending/a/1.jpg"), row("a", "pending/a/2.jpg"), row("b", null), row("a", "pending/a/1.jpg")]);
    expect(groups).toEqual([
      { id: "a", code: "MS-A", paths: ["pending/a/1.jpg", "pending/a/2.jpg"] },
      { id: "b", code: "MS-B", paths: [] },
    ]);
  });
  it("packs whole orders up to the path limit", () => {
    const orders = [
      { id: "a", code: "A", paths: ["1", "2", "3"] },
      { id: "b", code: "B", paths: ["4", "5"] },
      { id: "c", code: "C", paths: ["6"] },
      { id: "d", code: "D", paths: ["7", "8", "9", "10", "11", "12"] },
    ];
    expect(packOrders(orders, 5).map((g) => g.map((o) => o.id))).toEqual([["a", "b"], ["c"], ["d"]]);
  });
});

describe("purgeExpiredOrderFiles", () => {
  it("deletes every due file, then marks the orders purged", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg"), row("a", "pending/a/2.jpg"), row("b", null), row("c", "pending/c/1.jpg")]);
    const summary = await purgeExpiredOrderFiles(f.client, 90);

    expect(summary).toEqual({ days: 90, orders: 3, files: 3, removed: 3, codes: ["MS-A", "MS-B", "MS-C"] });
    expect(f.stored.size).toBe(0);
    expect(f.calls.due[0]).toEqual({ p_days: 90, p_limit: 50 });
    expect(f.calls.mark).toEqual([
      { p_order_ids: ["a", "b", "c"], p_days: 90, p_files: { a: 2, b: 0, c: 1 } },
    ]);
    expect(f.client.storage.from).toHaveBeenCalledWith("order-uploads");
  });

  it("passes the configured days to the database", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg")]);
    await purgeExpiredOrderFiles(f.client, 30);
    expect(f.calls.due[0].p_days).toBe(30);
    expect(f.calls.mark[0].p_days).toBe(30);
  });

  it("does nothing when no order is due", async () => {
    const f = fakeClient([]);
    expect(await purgeExpiredOrderFiles(f.client, 90)).toEqual({ days: 90, orders: 0, files: 0, removed: 0, codes: [] });
    expect(f.calls.remove).toHaveLength(0);
    expect(f.calls.mark).toHaveLength(0);
  });

  it("does not call Storage for orders without files", async () => {
    const f = fakeClient([row("a", null)]);
    const summary = await purgeExpiredOrderFiles(f.client, 90);
    expect(f.calls.remove).toHaveLength(0);
    expect(summary.orders).toBe(1);
  });

  it("is safe to rerun: files already gone are not an error", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg"), row("a", "pending/a/gone.jpg")], { stored: ["pending/a/1.jpg"] });
    const summary = await purgeExpiredOrderFiles(f.client, 90);
    expect(summary).toMatchObject({ orders: 1, files: 2, removed: 1 });
    expect(summary.error).toBeUndefined();
  });

  it("removes in bounded calls and caps the work per run", async () => {
    const rows: Row[] = [];
    for (let o = 0; o < 12; o++) for (let p = 0; p < 3; p++) rows.push(row(`o${o}`, `pending/o${o}/${p}.jpg`));
    const f = fakeClient(rows);
    const summary = await purgeExpiredOrderFiles(f.client, 90, { ordersPerBatch: 4, maxBatches: 2, pathsPerRemove: 5 });

    expect(f.calls.due).toHaveLength(2);
    expect(summary.orders).toBe(8);
    expect(f.calls.remove.every((paths) => paths.length <= 5)).toBe(true);
    expect(f.due().map((r) => r.order_id)).toContain("o8"); // left for the next run
  });

  it("does not mark an order whose files could not be deleted", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg"), row("b", "pending/b/1.jpg")], { removeError: "storage down", failRemoveCall: 2 });
    const summary = await purgeExpiredOrderFiles(f.client, 90, { pathsPerRemove: 1 });

    expect(summary.error).toBe("storage remove: storage down");
    expect(summary.codes).toEqual(["MS-A"]);
    expect(f.calls.mark).toEqual([{ p_order_ids: ["a"], p_days: 90, p_files: { a: 1 } }]);
    expect(f.due().map((r) => r.order_id)).toEqual(["b"]);
  });

  it("reports a database error without deleting anything", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg")]);
    vi.mocked(f.client.rpc).mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    const summary = await purgeExpiredOrderFiles(f.client, 90);
    expect(summary.error).toBe("retention_due_files: boom");
    expect(f.calls.remove).toHaveLength(0);
  });

  it("reports a marking error", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg")], { markError: "nope" });
    const summary = await purgeExpiredOrderFiles(f.client, 90);
    expect(summary.error).toBe("mark_order_files_purged: nope");
    expect(summary.orders).toBe(0);
  });

  it("stops instead of looping when the database marks nothing", async () => {
    const f = fakeClient([row("a", "pending/a/1.jpg")], { markNothing: true });
    const summary = await purgeExpiredOrderFiles(f.client, 90, { ordersPerBatch: 1, maxBatches: 4 });
    expect(f.calls.due).toHaveLength(1);
    expect(summary.orders).toBe(0);
  });
});
