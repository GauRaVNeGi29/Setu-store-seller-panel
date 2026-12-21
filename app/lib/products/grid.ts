/**
 * The columns of the bulk editor ("Edit selected"). Browser-safe: the page
 * and the server read the same list.
 *
 * `free` columns are the things a seller may change without approval (price,
 * MSRP, stock; the name is always on the sheet and is free too). A change in
 * any other column goes through the product page's own rule: a product that
 * is on sale is sent for approval.
 */
export type GridKind = "text" | "money" | "int" | "check" | "type";
export type GridColumn = { key: string; label: string; level: "product" | "variant"; free: boolean; kind: GridKind; hint?: string };
export const GRID_COLUMNS: GridColumn[] = [
  { key: "type", label: "Product type", level: "product", free: false, kind: "type" },
  { key: "tags", label: "Tags", level: "product", free: false, kind: "text", hint: "separated by commas" },
  { key: "seot", label: "SEO title", level: "product", free: false, kind: "text" },
  { key: "seod", label: "SEO description", level: "product", free: false, kind: "text" },
  { key: "hs", label: "HS code", level: "product", free: false, kind: "text" },
  { key: "country", label: "Country of origin", level: "product", free: false, kind: "text", hint: "two letters, e.g. IN" },
  { key: "track", label: "Track quantity", level: "product", free: false, kind: "check" },
  { key: "oversell", label: "Continue selling when out of stock", level: "product", free: false, kind: "check" },
  { key: "tax", label: "Charge tax", level: "product", free: false, kind: "check" },
  { key: "ship", label: "Physical product", level: "product", free: false, kind: "check" },
  { key: "sku", label: "SKU", level: "variant", free: false, kind: "text" },
  { key: "barcode", label: "Barcode", level: "variant", free: false, kind: "text" },
  { key: "price", label: "Price", level: "variant", free: true, kind: "money", hint: "a figure, or +10% / -5%" },
  { key: "mrp", label: "MSRP", level: "variant", free: true, kind: "money", hint: "a figure, or +10% / -5%" },
  { key: "qty", label: "Stock", level: "variant", free: true, kind: "int" },
];
export const GRID_DEFAULT = ["price", "mrp", "qty"];
export const GRID_COOKIE = "vp_gridcols";
/** The column keys a cookie or a form names, in the sheet's own order; unknown names are dropped. */
export const gridColumns = (raw: string | null | undefined): string[] => {
  const asked = new Set((raw ?? "").split(".").filter(Boolean));
  const known = GRID_COLUMNS.map((c) => c.key).filter((k) => asked.has(k));
  return raw == null ? GRID_DEFAULT : known;
};

/** What "the same for every line" makes of one cell: the value itself, or for a price a percentage on what is there. */
export function filled(column: string, now: string, value: string): string {
  const pct = /^([+-]\d+(?:\.\d+)?)\s*%$/.exec(value);
  if (!pct || (column !== "price" && column !== "mrp")) return value;
  const n = Number(now);
  return now.trim() === "" || !Number.isFinite(n) ? now : (Math.round(n * (100 + Number(pct[1]))) / 100).toFixed(2);
}
