import { parseCsv } from "./csv";
import { tr } from "../i18n/t";

/**
 * From the rows of a product file to its products: which columns are read,
 * what is wrong with the file as a whole, and which rows belong to one
 * product. Used by the program that reads uploaded files (import-read.server.ts)
 * and by the import (import.server.ts). It keeps no more of the file than the
 * product it is at.
 */

/** Products, not variants: a product with 20 variants counts once. */
export const IMPORT_MAX_PRODUCTS = 5000;
export const IMPORT_MAX_MB = 25;
export const IMPORT_MAX_BYTES = IMPORT_MAX_MB * 1024 * 1024;
export const IMPORT_MAX_ROWS = 150_000;
/** Rows and text of one product. A product in Shopify has at most 2,048 variants; what is far beyond that is a file gone wrong, and is not carried around. */
const PRODUCT_MAX_ROWS = 5000;
const PRODUCT_MAX_CHARS = 2_000_000;

// --------------------------------------------------------------------------
// Columns
// --------------------------------------------------------------------------

export const READ = [
  "Title", "URL handle", "Description", "Vendor", "Product category", "Type", "Tags", "Status", "SKU", "Barcodes",
  "Option1 name", "Option1 value", "Option2 name", "Option2 value", "Option3 name", "Option3 value",
  "Price", "Compare-at price", "Charge tax", "Inventory tracker", "Inventory quantity", "Continue selling when out of stock",
  "Weight value (grams)", "Weight unit for display", "Requires shipping", "Product image URL", "Image position", "Image alt text", "Variant image URL",
  "SEO title", "SEO description", "HS code", "Country of origin",
] as const;
export type Col = (typeof READ)[number];
/** Known columns that are deliberately not read. */
const SKIPPED = ["Published on online store", "Cost per item", "Fulfillment service", "Gift card", "Marketplace status", "Disapproval reason", "Error"] as const;

/** Shopify's earlier column names (its older template), and a few spellings people type. Lower case. */
export const OLDER: Record<string, Col | (typeof SKIPPED)[number]> = {
  handle: "URL handle", "body (html)": "Description", "body html": "Description", "product type": "Type", published: "Published on online store",
  "variant sku": "SKU", "variant barcode": "Barcodes", "variant barcodes": "Barcodes", barcode: "Barcodes", "variant price": "Price", "variant compare at price": "Compare-at price", "compare at price": "Compare-at price",
  "variant taxable": "Charge tax", "variant inventory tracker": "Inventory tracker", "variant inventory qty": "Inventory quantity", "variant inventory policy": "Continue selling when out of stock",
  "variant grams": "Weight value (grams)", "variant weight unit": "Weight unit for display", "variant requires shipping": "Requires shipping", "variant fulfillment service": "Fulfillment service",
  "image src": "Product image URL", "variant image": "Variant image URL", "variant hs code": "HS code", "variant country of origin": "Country of origin", "msrp": "Compare-at price",
};
export const BY_NAME = new Map<string, string>([...READ, ...SKIPPED].map((c) => [c.toLowerCase(), c]));

/** The import's own name for a column header, when it is one the import knows (Shopify's current or older names). */
export const knownColumn = (header: string): string | null => BY_NAME.get(header.trim().toLowerCase()) ?? OLDER[header.trim().toLowerCase()] ?? null;

export type Cols = Map<Col, number>;
export type FileRead =
  | { ok: false; error: string; /** the file has rows, but its columns are not named the way the import reads them */ needsMapping?: boolean }
  | { ok: true; headers: string[]; cols: Cols; notes: string[]; groups: Group[] };
export type Line = { row: number; cells: string[] };
export type Group = { handle: string | null; derived: boolean; title: string; lines: Line[]; problem?: string };

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** The export writes a leading apostrophe before text a spreadsheet would run as a formula. It comes off again here. */
export const unguard = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s);

/** What a file turned out to be, once its last row has been read. */
export type FileSummary =
  | { ok: false; error: string; /** the file has rows, but its columns are not named the way the import reads them */ needsMapping?: boolean }
  | { ok: true; headers: string[]; cols: Cols; notes: string[]; total: number };

/** A copy of a short text that doesn't keep the piece of the file it was cut from in memory. */
const own = (s: string) => Buffer.from(s).toString();

/**
 * Takes the rows of a file one after the other (the header row first) and
 * hands over each product as soon as its last row has been seen. `finish`
 * says whether the file can be imported at all; until then nothing handed
 * over counts.
 */
export class ProductRows {
  private seen = 0;
  private blank = true;
  private headers: string[] = [];
  private cols: Cols = new Map();
  private notes: string[] = [];
  private refused: { error: string; needsMapping?: boolean } | null = null;
  private total = 0;
  private readonly first = new Map<string, number>();
  private current: Group | null = null;
  private chars = 0;

  constructor(private readonly product: (g: Group) => void) {}

  push(cells: string[]): void {
    const row = ++this.seen; // the row number a spreadsheet shows
    const empty = cells.every((c) => c.trim() === "");
    if (!empty) this.blank = false;
    if (row === 1) { this.readHeader(cells); return; }
    if (this.refused || empty || row > IMPORT_MAX_ROWS + 1) return;
    const at = (c: Col) => (this.cols.has(c) ? (cells[this.cols.get(c) as number] ?? "").trim() : "");
    const given = unguard(at("URL handle")).toLowerCase();
    const title = unguard(at("Title"));
    if (this.current && ((!given && !title) || (given && this.current.handle === given))) { this.add(this.current, row, cells); return; }
    this.hand();
    const handle: string | null = given || slug(title) || null;
    const g: Group = { handle, derived: !given, title, lines: [] };
    this.chars = 0;
    this.add(g, row, cells);
    if (g.problem) this.current = g; // too long already
    else if (!given && !title) g.problem = tr("This row has no URL handle and no Title, so it is not clear which product it belongs to.");
    else if (handle && this.first.has(handle)) g.problem = tr("The product “{handle}” already appears on row {row}. Keep all rows of a product together, and each product once.", { handle, row: this.first.get(handle) });
    else if (handle) this.first.set(own(handle), row);
    this.current = g;
  }

  finish(): FileSummary {
    this.hand();
    if (this.blank) return { ok: false, error: tr("The file is empty.") };
    if (this.seen - 1 > IMPORT_MAX_ROWS) return { ok: false, error: tr("The file has more than {max} rows. Split it into smaller files.", { max: IMPORT_MAX_ROWS.toLocaleString("en-IN") }) };
    if (this.refused) return { ok: false, error: this.refused.error, ...(this.refused.needsMapping !== undefined ? { needsMapping: this.refused.needsMapping && this.seen > 1 } : {}) };
    if (this.total === 0) return { ok: false, error: tr("The file has a header row but no products.") };
    if (this.total > IMPORT_MAX_PRODUCTS) return { ok: false, error: tr("The file has {count} products. One file can hold up to {max}; split it into smaller files.", { count: this.total.toLocaleString("en-IN"), max: IMPORT_MAX_PRODUCTS.toLocaleString("en-IN") }) };
    return { ok: true, headers: this.headers, cols: this.cols, notes: this.notes, total: this.total };
  }

  private add(g: Group, row: number, cells: string[]) {
    if (this.chars > PRODUCT_MAX_CHARS) return; // given up on, below
    for (const c of cells) this.chars += c.length;
    if (this.chars <= PRODUCT_MAX_CHARS && g.lines.length < PRODUCT_MAX_ROWS) { g.lines.push({ row, cells }); return; }
    this.chars = Infinity;
    g.problem = tr("This product has too many rows or too much text to import. Check that rows of other products have not become part of it.");
    g.lines = [{ row: g.lines[0]?.row ?? row, cells: (g.lines[0]?.cells ?? cells).map((c) => own(c.slice(0, 300))) }];
  }

  /** The product being read is complete. Past the limit products are only counted. */
  private hand() {
    if (this.current && ++this.total <= IMPORT_MAX_PRODUCTS) this.product(this.current);
    this.current = null;
  }

  private readHeader(cells: string[]) {
    this.headers = cells.map((h) => h.trim());
    const unread: string[] = [], skipped = new Set<string>();
    const seen = new Map<string, string>();
    for (const [i, h] of this.headers.entries()) {
      if (!h) continue;
      const name = BY_NAME.get(h.toLowerCase()) ?? OLDER[h.toLowerCase()];
      if (!name) { unread.push(h); continue; }
      if (seen.has(name)) { this.refused = { error: tr("Two columns mean the same thing: “{first}” and “{second}”. Keep one of them.", { first: seen.get(name), second: h }) }; return; }
      seen.set(name, h);
      if ((SKIPPED as readonly string[]).includes(name)) skipped.add(name);
      else this.cols.set(name as Col, i);
    }
    if (!this.cols.has("Title") && !this.cols.has("URL handle")) {
      this.refused = { needsMapping: this.headers.some(Boolean), error: tr("This does not look like a product file: the first row has no “Title” or “URL handle” column. Start from your exported products or from the template. In an Excel workbook, the products must be on the first sheet.") };
      return;
    }
    if (this.cols.has("Vendor")) this.notes.push(tr("The Vendor column is not read. Every product in the file is yours."));
    if (skipped.has("Published on online store")) this.notes.push(tr("The Published column is not read. A product goes on sale when Setu Store approves it."));
    if (skipped.has("Cost per item")) this.notes.push(tr("The Cost per item column is not read."));
    if (unread.length) this.notes.push(tr(unread.length === 1 ? "This column is not read: {columns}." : "These columns are not read: {columns}.", { columns: unread.slice(0, 12).join(", ") + (unread.length > 12 ? tr(", and {count} more", { count: unread.length - 12 }) : "") }));
  }
}

/** Reads the rows of a small file at once: the header row, then rows grouped by URL handle. */
export function readImportRecords(records: string[][]): FileRead {
  const groups: Group[] = [];
  const rows = new ProductRows((g) => { groups.push(g); });
  for (const r of records) rows.push(r);
  const read = rows.finish();
  return read.ok ? { ok: true, headers: read.headers, cols: read.cols, notes: read.notes, groups } : read;
}
/** Reads CSV text into products. */
export const readImportFile = (text: string): FileRead => readImportRecords(parseCsv(text));
