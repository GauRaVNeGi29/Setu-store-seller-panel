import { MARKET_STATUS_LABEL, type MarketStatus, type ProductContent, type ShopifyStatus } from "./rules";

/**
 * Products as a CSV file in Shopify's own product layout: the column names
 * of Shopify's current product CSV (help.shopify.com, "Using CSV files to
 * import and export products", read 17 Dec 2026), one row per variant, and
 * one more row for each picture beyond the variants. A file written here can
 * be opened in Excel and read back by the panel's import.
 *
 * Four columns are added at the end, which Shopify's layout has no place
 * for: HS code, Country of origin, Marketplace status, Disapproval reason.
 */

export const SHOPIFY_COLUMNS = [
  "Title", "URL handle", "Description", "Vendor", "Product category", "Type", "Tags", "Published on online store", "Status",
  "SKU", "Barcodes", "Option1 name", "Option1 value", "Option2 name", "Option2 value", "Option3 name", "Option3 value",
  "Price", "Compare-at price", "Cost per item", "Charge tax", "Inventory tracker", "Inventory quantity", "Continue selling when out of stock",
  "Weight value (grams)", "Weight unit for display", "Requires shipping", "Fulfillment service",
  "Product image URL", "Image position", "Image alt text", "Variant image URL", "Gift card", "SEO title", "SEO description",
] as const;
export const EXTRA_COLUMNS = ["HS code", "Country of origin", "Marketplace status", "Disapproval reason"] as const;
export const EXPORT_COLUMNS = [...SHOPIFY_COLUMNS, ...EXTRA_COLUMNS] as const;
export type ExportColumn = (typeof EXPORT_COLUMNS)[number];
export type CsvRow = Partial<Record<ExportColumn, string>>;

/** Columns holding words someone typed. Only these are guarded against spreadsheet formulas. */
const TEXT_COLUMNS = new Set<ExportColumn>([
  "Title", "URL handle", "Description", "Vendor", "Product category", "Type", "Tags", "SKU", "Barcodes",
  "Option1 name", "Option1 value", "Option2 name", "Option2 value", "Option3 name", "Option3 value",
  "Image alt text", "SEO title", "SEO description", "HS code", "Disapproval reason",
]);

const GRAMS: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.349523125, POUNDS: 453.59237 };
const UNIT: Record<string, string> = { GRAMS: "g", KILOGRAMS: "kg", OUNCES: "oz", POUNDS: "lb" };
const round = (n: number) => String(Math.round(n * 1000) / 1000);

export type ExportMeta = { vendor: string; shopifyStatus: ShopifyStatus; published: boolean; marketStatus: MarketStatus; reason?: string | null };

/** The rows of one product: its first row carries the product's own fields; the rest carry only the handle and what differs. */
export function productRows(c: ProductContent, m: ExportMeta): CsvRow[] {
  const handle = c.handle ?? "";
  const pictures = c.media.filter((x) => (x.kind ?? "IMAGE") === "IMAGE" && x.url);
  const urlOf = new Map(c.media.filter((x) => x.id && x.url).map((x) => [x.id as string, x.url as string]));
  const rows: CsvRow[] = [];

  c.variants.forEach((v, i) => {
    const row: CsvRow = { "URL handle": handle };
    if (i === 0) {
      Object.assign(row, {
        Title: c.title, Description: c.descriptionHtml, Vendor: m.vendor, "Product category": c.categoryName ?? "", Type: c.productType,
        Tags: c.tags.join(", "), "Published on online store": m.published ? "true" : "false", Status: m.shopifyStatus.toLowerCase(),
        "Gift card": "false", "SEO title": c.seoTitle ?? "", "SEO description": c.seoDescription ?? "",
        "Marketplace status": MARKET_STATUS_LABEL[m.marketStatus], "Disapproval reason": m.marketStatus === "disapproved" ? m.reason ?? "" : "",
      } satisfies CsvRow);
    }
    c.options.forEach((o, k) => {
      if (k > 2) return;
      // Option names are written on the product's first row only, as Shopify's export does.
      if (i === 0) row[`Option${k + 1} name` as ExportColumn] = o.name;
      row[`Option${k + 1} value` as ExportColumn] = v.options[k] ?? "";
    });
    const tracked = v.tracked ?? true;
    Object.assign(row, {
      SKU: v.sku ?? "", Barcodes: v.barcode ?? "", Price: v.price, "Compare-at price": v.compareAtPrice ?? "", "Cost per item": v.cost ?? "",
      "Charge tax": (v.taxable ?? true) ? "true" : "false", "Inventory tracker": tracked ? "shopify" : "",
      "Inventory quantity": tracked && v.quantity !== null && v.quantity !== undefined ? String(v.quantity) : "",
      "Continue selling when out of stock": v.inventoryPolicy === "CONTINUE" ? "continue" : "deny",
      "Weight value (grams)": v.weight !== null && v.weight !== undefined ? round(v.weight * (GRAMS[v.weightUnit ?? "GRAMS"] ?? 1)) : "",
      "Weight unit for display": UNIT[v.weightUnit ?? "GRAMS"] ?? "g",
      "Requires shipping": (v.requiresShipping ?? true) ? "true" : "false", "Fulfillment service": "manual",
      "Variant image URL": v.mediaId ? urlOf.get(v.mediaId) ?? "" : "",
      "HS code": v.hsCode ?? "", "Country of origin": v.countryOfOrigin ?? "",
    } satisfies CsvRow);
    rows.push(row);
  });

  // Pictures ride along on the rows in order; any beyond the last variant get a row of their own.
  pictures.forEach((pic, i) => {
    const row = rows[i] ?? (rows[rows.push({ "URL handle": handle }) - 1]);
    row["Product image URL"] = pic.url ?? "";
    row["Image position"] = String(i + 1);
    row["Image alt text"] = pic.alt ?? "";
  });
  return rows;
}

/**
 * One cell. Words that a spreadsheet would run as a formula (starting with
 * = + - @, a tab or a line break) get a leading apostrophe, which Excel and
 * Sheets show as plain text; the panel's import takes it off again.
 */
export function cell(value: string, text: boolean): string {
  const safe = text && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const BOM = "\uFEFF"; // tells Excel the file is UTF-8
export const csvLine = (row: CsvRow) => EXPORT_COLUMNS.map((col) => cell(row[col] ?? "", TEXT_COLUMNS.has(col))).join(",") + "\r\n";
export const csvHeader = () => BOM + EXPORT_COLUMNS.map((col) => cell(col, false)).join(",") + "\r\n";

/** A whole file from finished rows (tests and small exports; large exports stream line by line). */
export const toCsv = (rows: CsvRow[]) => csvHeader() + rows.map(csvLine).join("");

/** Reads CSV text into rows of cells. Quoted cells may hold commas, quotes ("") and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cur = "", quoted = false;
  const src = text.startsWith(BOM) ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') { if (src[i + 1] === '"') { cur += '"'; i++; } else quoted = false; }
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
