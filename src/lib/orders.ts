import type { GiftDesign, GiftDesignPhoto, OrderItemKind, OrderStatus } from "@/lib/types";

export const ORDER_STATUSES: OrderStatus[] = ["new", "in_progress", "ready", "delivered", "cancelled"];

const FLOW: OrderStatus[] = ["new", "in_progress", "ready", "delivered"];

export function orderStatusLabel(status: OrderStatus, deliveryMethod?: "pickup" | "delivery"): string {
  switch (status) {
    case "new":
      return "New";
    case "in_progress":
      return "In progress";
    case "ready":
      return deliveryMethod === "delivery" ? "Out for delivery" : "Ready for pickup";
    case "delivered":
      return "Delivered";
    case "cancelled":
      return "Cancelled";
  }
}

export function orderStatusChip(status: OrderStatus): string {
  if (status === "new") return "chip accent";
  if (status === "ready") return "chip warning";
  if (status === "delivered") return "chip success";
  if (status === "cancelled") return "chip danger";
  return "chip";
}

/**
 * Statuses an order can move to, mirroring update_order_status in the database:
 * forward only (skipping allowed), cancel any time before delivery.
 */
export function nextStatuses(current: OrderStatus): OrderStatus[] {
  if (current === "delivered" || current === "cancelled") return [];
  const idx = FLOW.indexOf(current);
  return [...FLOW.slice(idx + 1), "cancelled"];
}

/** File name inside the zip: 01_10x15_x2_beach.jpg, so production can sort and see size and copies. */
export function zipEntryName(index: number | string, sizeCm: string, quantity: number, fileName: string | null, path: string): string {
  const base = (fileName ?? path.split("/").pop() ?? "photo").replace(/[\\/:*?"<>|]+/g, "_");
  return `${lineNo(index)}_${sizeCm}_x${quantity}_${base}`;
}

type ItemCount = { kind?: OrderItemKind | null; quantity: number; parent_id?: string | null };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 photos (5 prints) · 2 gifts · 1 box (3 gifts)" for the orders list; kinds the order doesn't have are left out. */
export function summarizeOrderItems(items: ItemCount[]): string {
  const prints = items.filter((i) => (i.kind ?? "print") === "print");
  const giftPieces = items.filter((i) => i.kind === "gift" && !i.parent_id).reduce((s, i) => s + i.quantity, 0);
  const boxes = items.filter((i) => i.kind === "box").length;
  const boxGifts = items.filter((i) => i.kind === "gift" && i.parent_id).length;
  const parts: string[] = [];
  if (prints.length || (!giftPieces && !boxes)) {
    const copies = prints.reduce((s, i) => s + i.quantity, 0);
    parts.push(`${plural(prints.length, "photo", "photos")} (${plural(copies, "print", "prints")})`);
  }
  if (giftPieces) parts.push(plural(giftPieces, "gift", "gifts"));
  if (boxes) parts.push(`${plural(boxes, "box", "boxes")} (${plural(boxGifts, "gift", "gifts")})`);
  return parts.join(" · ");
}

const SIZE_LABELS: Record<string, string> = { S: "small", M: "medium", L: "large" };

/** "mothers-day-2027" -> "Mothers day 2027" (the website's occasion ids are readable slugs). */
export function occasionLabel(occasion: string | null | undefined): string {
  if (!occasion) return "";
  const words = occasion.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Gift box M (medium)" */
export function boxLabel(item: { box_size?: string | null }): string {
  const size = item.box_size ?? "";
  return `Gift box ${size}${SIZE_LABELS[size] ? ` (${SIZE_LABELS[size]})` : ""}`;
}

/** A box with its wrap and gifts, or any other line on its own. */
export type OrderLineGroup<T> = { line: T; no: number; wrap: T | null; gifts: T[] };

/**
 * Order lines as the customer built them: every top-level line numbered 1, 2, 3…, and each box carrying its wrap
 * and its gifts (by box_pos). Rows that point at a missing box are shown as top-level lines rather than dropped.
 */
export function groupOrderLines<T extends { id: string; kind: OrderItemKind; parent_id?: string | null; box_pos?: number | null }>(
  items: T[]
): OrderLineGroup<T>[] {
  const boxIds = new Set(items.filter((i) => i.kind === "box").map((i) => i.id));
  const groups: OrderLineGroup<T>[] = [];
  const byBox = new Map<string, OrderLineGroup<T>>();
  for (const item of items) {
    if (item.parent_id && boxIds.has(item.parent_id)) continue;
    const group: OrderLineGroup<T> = { line: item, no: groups.length + 1, wrap: null, gifts: [] };
    groups.push(group);
    if (item.kind === "box") byBox.set(item.id, group);
  }
  for (const item of items) {
    const group = item.parent_id ? byBox.get(item.parent_id) : undefined;
    if (!group) continue;
    if (item.kind === "wrap") group.wrap = item;
    else group.gifts.push(item);
  }
  for (const g of byBox.values()) g.gifts.sort((a, b) => (a.box_pos ?? 0) - (b.box_pos ?? 0));
  return groups;
}

/** What a line is, for staff: "Print 10 × 15 cm" or the gift's product name. */
export function orderItemLabel(
  item: { kind?: OrderItemKind | null; size_cm: string | null; gift_slug?: string | null; box_size?: string | null },
  productName?: string | null
): string {
  if (item.kind === "gift") return productName ?? item.gift_slug ?? "Gift";
  if (item.kind === "box") return boxLabel(item);
  if (item.kind === "wrap") return "Gift wrap";
  return `Print ${(item.size_cm ?? "").replace("x", " × ")} cm`;
}

/** The middle part of a zip entry name: the print size, or gift-<slug> for gifts. */
export const zipItemTag = (item: { kind?: OrderItemKind | null; size_cm: string | null; gift_slug?: string | null }) =>
  item.kind === "gift" ? `gift-${item.gift_slug ?? "item"}` : (item.size_cm ?? "print");

const FONT_LABELS: Record<string, string> = { cairo: "Cairo", amiri: "Amiri", ruqaa: "Ruqaa" };

/** "quad · Amiri · #7d582b · white-mug r1": layout, text font and color (when there is text), template and revision. */
export function designSummary(design: GiftDesign | null | undefined): string {
  if (!design) return "";
  const parts: string[] = [design.layout];
  if (design.text) parts.push(FONT_LABELS[design.text.font] ?? design.text.font, design.text.color);
  parts.push(`${design.template} r${design.rev}`);
  return parts.join(" · ");
}

/** The customer's original photos in a design, in slot order. */
export function designPhotos(design: GiftDesign | null | undefined): GiftDesignPhoto[] {
  return [...(design?.photos ?? [])].sort((a, b) => a.slot - b.slot);
}

/** How many zip entries use each stored file (a print photo appears once per size; design originals count too). */
export function countFileUses(items: { file_path: string | null; design?: GiftDesign | null }[]): Map<string, number> {
  const uses = new Map<string, number>();
  for (const item of items) {
    if (!item.file_path) continue;
    for (const path of [item.file_path, ...designPhotos(item.design).map((p) => p.path)]) {
      uses.set(path, (uses.get(path) ?? 0) + 1);
    }
  }
  return uses;
}

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "_");
/** "01" for index 0; a string (a box gift's "02-3") is used as it is. */
function lineNo(index: number | string): string {
  return typeof index === "string" ? index : String(index + 1).padStart(2, "0");
}

/** Number of a gift inside a box, for zip names and staff lists: box line 2, gift 3 -> "02-3". */
export const boxGiftNo = (boxNo: number, pos: number) => `${String(boxNo).padStart(2, "0")}-${pos}`;

/** Zip entry for a designed gift's rendered print file: 01_gift-white-mug_x2_design.jpg. */
export function zipDesignName(index: number | string, tag: string, quantity: number, path: string): string {
  const ext = /\.([a-z0-9]{1,5})$/i.exec(path)?.[1]?.toLowerCase() ?? "jpg";
  return `${lineNo(index)}_${tag}_x${quantity}_design.${ext}`;
}

/** Zip entry for an original photo of a design: 01_gift-white-mug_original-2_beach.jpg (K = slot + 1). */
export function zipOriginalName(index: number | string, tag: string, slot: number, fileName: string | null, path: string): string {
  const base = safeName(fileName ?? path.split("/").pop() ?? "photo");
  return `${lineNo(index)}_${tag}_original-${slot + 1}_${base}`;
}
