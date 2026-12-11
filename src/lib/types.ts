export type Role = "manager" | "supervisor" | "sales";

export type PaymentStatus = "paid" | "partially_paid" | "unpaid";

export type ProductStatus = "active" | "inactive";

export type InvoiceStatus = "confirmed" | "void";

export type OrderStatus = "new" | "in_progress" | "ready" | "delivered" | "cancelled";

export type Order = {
  id: string;
  code: string;
  customer_name: string;
  customer_phone: string;
  delivery_method: "pickup" | "delivery";
  area: string | null;
  address: string | null;
  notes: string | null;
  payment_method: "pay_at_pickup" | "cash_on_delivery";
  status: OrderStatus;
  total: number;
  invoice_id: string | null;
  /** Customer agreed to WhatsApp order updates: true, false (said no) or null (not asked). */
  whatsapp_opt_in?: boolean | null;
  /** Placed from the QR sign in the studio (always pickup, prints only). */
  walk_in?: boolean;
  /** Short number the walk-in customer says at the counter, unique on counter_day (the studio's date, YYYY-MM-DD). */
  counter_code?: string | null;
  counter_day?: string | null;
  /** When the retention policy deleted the order's customer files (null while they are kept). */
  files_purged_at?: string | null;
  created_at: string;
  updated_at: string;
};

export type OrderItemKind = "print" | "gift" | "box" | "wrap";

export type OrderItem = {
  id: string;
  /** box = a gift box (its gifts and wrap point at it through parent_id); wrap = that box's gift wrap. */
  kind: OrderItemKind;
  /** Print size; null for gifts. */
  size_cm: string | null;
  /** Website gift slug (online_gift_products); null for prints. */
  gift_slug: string | null;
  /** Name or phrase the customer wants on the gift. */
  personal_text: string | null;
  quantity: number;
  unit_price: number;
  line_total: number;
  /** Uploaded photo; null for a name-only gift. For a designed gift, the rendered print file. */
  file_path: string | null;
  file_name: string | null;
  /** How the customer built the gift in the website's designer; null for prints and older gift lines. */
  design: GiftDesign | null;
  /** The box row this gift or wrap belongs to; null outside boxes. */
  parent_id?: string | null;
  /** 1..6: the gift's place in its box. */
  box_pos?: number | null;
  /** Box rows only: S/M/L, the website's occasion id, the ready-made box it started from, the card message. */
  box_size?: string | null;
  occasion?: string | null;
  box_name?: string | null;
  card_text?: string | null;
};

/** One original photo placed in a gift design (crop: x/y -1..1 pan, s 1..5 zoom). */
export type GiftDesignPhoto = {
  slot: number;
  path: string;
  file_name: string | null;
  w: number;
  h: number;
  crop: { x: number; y: number; s: number };
};

/** order_items.design, as cleaned and stored by submit_order (clean_gift_design). */
export type GiftDesign = {
  v: 1;
  template: string;
  rev: number;
  layout: string;
  photos: GiftDesignPhoto[];
  text: { font: "cairo" | "amiri" | "ruqaa"; color: string } | null;
};

export type Product = {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  sale_price: number;
  cost_price: number | null;
  current_stock: number;
  low_stock_threshold: number | null;
  status: ProductStatus;
  is_digital: boolean;
};

export type Profile = {
  id: string;
  full_name: string;
  role: Role;
  is_active: boolean;
  email?: string;
};

export type Invoice = {
  id: string;
  invoice_number: string;
  invoice_date: string | null;
  created_at: string;
  created_by: string;
  customer_name: string | null;
  customer_phone: string | null;
  reference_number: string | null;
  subtotal: number;
  discount: number;
  total: number;
  paid_amount: number;
  remaining_amount: number;
  payment_status: PaymentStatus;
  status: InvoiceStatus;
  voided_at: string | null;
  voided_by: string | null;
};
