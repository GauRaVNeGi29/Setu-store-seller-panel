/**
 * The columns of the "Edit selected" grid. Browser-safe: the page and the
 * server read the same list.
 *
 * `free` columns are the four things a seller may change without approval
 * (name, price, MSRP, stock). The others can be added to the grid by the
 * seller; changing one of those on a product that is on sale sends it for
 * approval, exactly as on the product's own page.
 */
export type GridColumn = { key: string; label: string; level: "product" | "variant"; free: boolean; hint?: string };
export const GRID_COLUMNS: GridColumn[] = [
  { key: "type", label: "Product type", level: "product", free: false },
  { key: "tags", label: "Tags", level: "product", free: false, hint: "separated by commas" },
  { key: "hs", label: "HS code", level: "product", free: false },
  { key: "country", label: "Country of origin", level: "product", free: false, hint: "two letters, e.g. IN" },
  { key: "sku", label: "SKU", level: "variant", free: false },
  { key: "barcode", label: "Barcode", level: "variant", free: false },
  { key: "price", label: "Price (₹)", level: "variant", free: true, hint: "a figure, or +10% / -5%" },
  { key: "mrp", label: "MSRP (₹)", level: "variant", free: true, hint: "a figure, or +10% / -5%" },
  { key: "qty", label: "Stock", level: "variant", free: true },
];
export const GRID_DEFAULT = ["price", "mrp", "qty"];
export const GRID_COOKIE = "vp_gridcols";
/** The column keys a cookie or a form names, in the grid's own order; unknown names are dropped. */
export const gridColumns = (raw: string | null | undefined): string[] => {
  const asked = new Set((raw ?? "").split(".").filter(Boolean));
  const known = GRID_COLUMNS.map((c) => c.key).filter((k) => asked.has(k));
  return raw == null ? GRID_DEFAULT : known;
};

/** What "the same for every row" makes of one cell: the value itself, or for a price a percentage on what is there. */
export function filled(column: string, now: string, value: string): string {
  const pct = /^([+-]\d+(?:\.\d+)?)\s*%$/.exec(value);
  if (!pct || (column !== "price" && column !== "mrp")) return value;
  const n = Number(now);
  return now.trim() === "" || !Number.isFinite(n) ? now : (Math.round(n * (100 + Number(pct[1]))) / 100).toFixed(2);
}
