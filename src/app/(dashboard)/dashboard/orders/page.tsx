import Link from "next/link";
import type { Route } from "next";
import { AutoRefresh } from "@/components/AutoRefresh";
import { requireAuth } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabaseServer";
import { databaseStudioDay, parseOrderSearch } from "@/lib/counter";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { ORDER_STATUSES, orderStatusChip, orderStatusLabel, summarizeOrderItems } from "@/lib/orders";
import type { OrderStatus } from "@/lib/types";

type OrdersPageProps = {
  searchParams: Promise<{ status?: string; q?: string }>;
};

const OPEN: OrderStatus[] = ["new", "in_progress", "ready"];

/** "14:05" in the studio's time zone: walk-ins are all from today, so the time is what matters. */
function timeOfDay(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: process.env.APP_TIMEZONE || "Africa/Cairo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

export default async function OrdersPage({ searchParams }: OrdersPageProps) {
  await requireAuth();
  const sp = await searchParams;
  const search = parseOrderSearch(sp.q);
  const filter =
    sp.status === "walkin" ? "walkin" : ORDER_STATUSES.includes(sp.status as OrderStatus) ? (sp.status as OrderStatus) : "open";
  // Today's open walk-ins, oldest first (the queue at the counter); a counter-code search looks there too.
  const queue = !search && filter === "walkin";

  const supabase = await createSupabaseServerClient();
  const today = await databaseStudioDay(supabase);
  let query = supabase
    .from("orders")
    .select(
      "id, code, customer_name, customer_phone, delivery_method, status, total, invoice_id, created_at, walk_in, counter_code, counter_day, order_items(kind, quantity, parent_id)"
    )
    .order("created_at", { ascending: queue })
    .limit(300);

  if (search) {
    // Digits only may also be part of an order code or phone, so a counter number matches those too.
    const text = search.kind === "counter" ? search.code : search.text;
    const like = `"*${text}*"`;
    const counter =
      search.kind === "counter" ? `and(walk_in.eq.true,counter_day.eq.${today},counter_code.eq.${search.code}),` : "";
    query = query.or(`${counter}code.ilike.${like},customer_phone.ilike.${like},customer_name.ilike.${like}`);
  } else if (queue) {
    query = query.eq("walk_in", true).eq("counter_day", today).in("status", OPEN);
  } else {
    query = filter === "open" ? query.in("status", OPEN) : query.eq("status", filter);
  }

  const { data: orders } = await query;
  const showCounter = queue || (search?.kind === "counter" && (orders ?? []).some((o) => o.walk_in && o.counter_day === today));

  const tabs: { key: string; label: string }[] = [
    { key: "open", label: "Open" },
    { key: "walkin", label: "Walk-in today" },
    ...ORDER_STATUSES.map((s) => ({ key: s, label: orderStatusLabel(s) })),
  ];

  return (
    <div className="page">
      {queue ? <AutoRefresh seconds={20} /> : null}
      <section className="page-head reveal">
        <div>
          <h1>Online Orders</h1>
          <p className="page-subtitle">
            {queue
              ? "Customers who ordered from the QR code in the studio today. Oldest first; ask for their number."
              : "Print and gift orders placed on the website. Newest first."}
          </p>
        </div>
        <Link className="btn ghost" href={"/dashboard/orders/counter-sign" as Route}>
          Counter QR sign
        </Link>
      </section>

      <section className="card stack reveal">
        <form className="search-form" method="get" role="search">
          <label htmlFor="order-search">Find an order</label>
          <div className="search-row">
            <input
              id="order-search"
              name="q"
              defaultValue={sp.q ?? ""}
              placeholder="Counter number (e.g. 482), order code, phone or name"
              autoComplete="off"
              inputMode="search"
            />
            <button className="btn" type="submit">
              Search
            </button>
            {sp.q ? (
              <Link className="btn ghost" href={"/dashboard/orders" as Route}>
                Clear
              </Link>
            ) : null}
          </div>
        </form>
      </section>

      {search ? (
        <p className="muted reveal">
          {search.kind === "counter"
            ? `Today's walk-in number ${search.code}, and orders whose code or phone contains it. Any status.`
            : `Orders whose code, phone or name contains "${search.text}", any status.`}
        </p>
      ) : (
        <nav className="filter-chips reveal" aria-label="Filter orders">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={(t.key === "open" ? "/dashboard/orders" : `/dashboard/orders?status=${t.key}`) as Route}
              className={`chip${filter === t.key ? " accent is-current" : ""}`}
              aria-current={filter === t.key ? "page" : undefined}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      )}

      <section className="card stack reveal">
        <div className="table-wrap">
          <table className="responsive-table">
            <thead>
              <tr>
                {showCounter ? <th>Number</th> : null}
                <th>Order</th>
                <th>Placed</th>
                <th>Customer</th>
                <th>Phone</th>
                <th>Items</th>
                <th>Total</th>
                <th>Method</th>
                <th>Status</th>
                <th>Invoice</th>
              </tr>
            </thead>
            <tbody>
              {(orders ?? []).map((o) => {
                const todaysCode = o.walk_in && o.counter_day === today ? o.counter_code : null;
                return (
                  <tr key={o.id}>
                    {showCounter ? (
                      <td data-label="Number">
                        <Link href={`/dashboard/orders/${o.id}` as Route} className="counter-code" dir="ltr">
                          {todaysCode ?? "-"}
                        </Link>
                      </td>
                    ) : null}
                    <td data-label="Order">
                      <Link href={`/dashboard/orders/${o.id}` as Route}>{o.code}</Link>
                      {!showCounter && o.walk_in ? (
                        <>
                          {" "}
                          <span className="chip accent">Walk-in{todaysCode ? ` ${todaysCode}` : ""}</span>
                        </>
                      ) : null}
                    </td>
                    <td data-label="Placed">{queue ? timeOfDay(o.created_at) : formatDateTime(o.created_at)}</td>
                    <td data-label="Customer">{o.customer_name}</td>
                    <td data-label="Phone">
                      <a href={`tel:${o.customer_phone}`}>{o.customer_phone}</a>
                    </td>
                    <td data-label="Items">{summarizeOrderItems(o.order_items ?? [])}</td>
                    <td data-label="Total">{formatCurrency(o.total)}</td>
                    <td data-label="Method">
                      {o.walk_in ? "Walk-in pickup" : o.delivery_method === "delivery" ? "Delivery" : "Pickup"}
                    </td>
                    <td data-label="Status">
                      <span className={orderStatusChip(o.status)}>{orderStatusLabel(o.status, o.delivery_method)}</span>
                    </td>
                    <td data-label="Invoice">{o.invoice_id ? <span className="chip success">Invoiced</span> : "-"}</td>
                  </tr>
                );
              })}
              {orders?.length === 0 ? (
                <tr>
                  <td colSpan={showCounter ? 10 : 9}>
                    <div className="empty-state">
                      {queue ? "No walk-in orders waiting. They appear here as soon as a customer sends one." : "No orders here."}
                    </div>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
