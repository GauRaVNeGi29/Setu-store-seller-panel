import { tm, tr } from "../i18n/t";
/**
 * Matching the columns of a seller's own file to product fields.
 *
 * A seller's file rarely has Shopify's column names. On the matching page the
 * seller says which column is the title, which the price, and so on, and may
 * change values on the way in (a prefix on SKUs, a percentage on prices,
 * Yes/No to a stock figure). The file is then rewritten, in memory, into the
 * column layout the import already reads, and goes through the import as it
 * is. Nothing here writes anything.
 *
 * Browser-safe: the matching page uses the same rules to show the example
 * value and the warnings as the server uses to import.
 */

export type FieldKind = "text" | "handle" | "money" | "stock" | "number" | "image" | "option" | "plain";
export type Target = { field: string; label: string; kind: FieldKind; group: "Product" | "Variants and stock" | "Pictures" | "Shipping and tax" };

/** The product fields a column can be matched to. `field` is the import's own column name. The Vendor is never read from a file. */
export const TARGETS: Target[] = [
  { field: "Title", get label() { return tr("Title (product name)"); }, kind: "text", group: "Product" },
  { field: "Description", get label() { return tr("Description"); }, kind: "plain", group: "Product" },
  { field: "URL handle", get label() { return tr("URL handle (web address)"); }, kind: "handle", group: "Product" },
  { field: "Type", get label() { return tr("Product type"); }, kind: "text", group: "Product" },
  { field: "Tags", get label() { return tr("Tags (separated by commas)"); }, kind: "text", group: "Product" },
  { field: "Product category", get label() { return tr("Shopify category (full name)"); }, kind: "plain", group: "Product" },
  { field: "Status", get label() { return tr("Status (active or draft)"); }, kind: "plain", group: "Product" },
  { field: "SEO title", get label() { return tr("SEO title"); }, kind: "text", group: "Product" },
  { field: "SEO description", get label() { return tr("SEO description"); }, kind: "text", group: "Product" },
  { field: "SKU", label: "SKU", kind: "text", group: "Variants and stock" },
  { field: "Barcodes", get label() { return tr("Barcode"); }, kind: "text", group: "Variants and stock" },
  { field: "Price", get label() { return tr("Price"); }, kind: "money", group: "Variants and stock" },
  { field: "Compare-at price", get label() { return tr("MSRP (compare-at price)"); }, kind: "money", group: "Variants and stock" },
  { field: "Inventory quantity", get label() { return tr("Stock quantity"); }, kind: "stock", group: "Variants and stock" },
  { field: "Option1 value", get label() { return tr("Option 1 values (sizes, colours…)"); }, kind: "option", group: "Variants and stock" },
  { field: "Option2 value", get label() { return tr("Option 2 values"); }, kind: "option", group: "Variants and stock" },
  { field: "Option3 value", get label() { return tr("Option 3 values"); }, kind: "option", group: "Variants and stock" },
  { field: "Option1 name", get label() { return tr("Option 1 name"); }, kind: "plain", group: "Variants and stock" },
  { field: "Option2 name", get label() { return tr("Option 2 name"); }, kind: "plain", group: "Variants and stock" },
  { field: "Option3 name", get label() { return tr("Option 3 name"); }, kind: "plain", group: "Variants and stock" },
  { field: "Product image URL", get label() { return tr("Picture (web address)"); }, kind: "image", group: "Pictures" },
  { field: "Image alt text", get label() { return tr("Picture description"); }, kind: "plain", group: "Pictures" },
  { field: "Weight value (grams)", get label() { return tr("Weight in grams"); }, kind: "number", group: "Shipping and tax" },
  { field: "HS code", get label() { return tr("HS code"); }, kind: "plain", group: "Shipping and tax" },
  { field: "Country of origin", get label() { return tr("Country of origin (two letters)"); }, kind: "plain", group: "Shipping and tax" },
  { field: "Charge tax", get label() { return tr("Charge tax (true or false)"); }, kind: "plain", group: "Shipping and tax" },
  { field: "Requires shipping", get label() { return tr("Requires shipping (true or false)"); }, kind: "plain", group: "Shipping and tax" },
];
const BY_FIELD = new Map(TARGETS.map((t) => [t.field, t]));
export const targetOf = (field: string) => BY_FIELD.get(field) ?? null;
/** The headings the fields are listed under. They are also the keys the fields are grouped by, so they are shown with tr(). */
export const TARGET_GROUPS = [tm("Product"), tm("Variants and stock"), tm("Pictures"), tm("Shipping and tax")] as const;

/** A change made to a column's values on the way in. Which parts apply depends on the field's kind. */
export type Modifier = { before?: string; after?: string; percent?: number; yesQty?: number };
/** One column of the file: its header, the field it is matched to ("" = not imported), and the change to its values. */
export type ColumnMap = { source: string; field: string; mod?: Modifier };

export const MOD_TEXT_MAX = 40;
export const PERCENT_MIN = -99, PERCENT_MAX = 1000, YES_QTY_MAX = 1_000_000;

const YES = new Set(["yes", "y", "true", "available", "in stock", "instock", "in-stock"]);
const NO = new Set(["no", "n", "false", "unavailable", "not available", "out of stock", "outofstock", "out-of-stock", "sold out"]);
const cleanNumber = (s: string) => s.replace(/[₹$€£,\s]|rs\.?|inr/gi, "");
export const slugOf = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** The picture addresses written in one cell: one, or several separated by spaces, new lines, "|", or a comma or semicolon before the next https://. */
export const pictureUrls = (cell: string) => cell.split(/[\s|]+|[,;]\s*(?=https?:)/).map((u) => u.trim()).filter(Boolean);

/** Which changes the matching page offers for a field. */
export const modsFor = (kind: FieldKind): (keyof Modifier)[] => (kind === "text" ? ["before", "after"] : kind === "money" ? ["percent"] : kind === "stock" ? ["yesQty"] : []);

/** One cell of the file as it will be imported. */
export function modify(value: string, kind: FieldKind, mod: Modifier = {}): string {
  const v = value.trim();
  if (v === "") return "";
  if (kind === "text") return `${mod.before ?? ""}${v}${mod.after ?? ""}`;
  if (kind === "handle") return slugOf(v);
  if (kind === "money") {
    const n = Number(cleanNumber(v));
    if (!Number.isFinite(n) || cleanNumber(v) === "") return v;
    return mod.percent ? (Math.round(n * (100 + mod.percent)) / 100).toFixed(2) : cleanNumber(v);
  }
  if (kind === "stock") {
    if (mod.yesQty !== undefined && YES.has(v.toLowerCase())) return String(mod.yesQty);
    if (mod.yesQty !== undefined && NO.has(v.toLowerCase())) return "0";
    return /^-?\d+\.0+$/.test(v) ? v.replace(/\.0+$/, "") : v;
  }
  if (kind === "number") return cleanNumber(v);
  return v;
}

/** What is wrong with an imported value, in a few words; null when it reads well. */
export function valueProblem(value: string, kind: FieldKind): string | null {
  if (value === "") return null;
  if (kind === "money" || kind === "number") return Number.isFinite(Number(value)) && Number(value) >= 0 ? null : tr("This is not a number.");
  if (kind === "stock") return /^-?\d+$/.test(value) ? null : YES.has(value.toLowerCase()) || NO.has(value.toLowerCase()) ? tr("This is a word, not a quantity. Fill in “Yes means” to turn it into stock.") : tr("This is not a whole number.");
  if (kind === "image") return pictureUrls(value).every((u) => /^https:\/\/\S+$/i.test(u)) ? null : tr("A picture must be a web address starting with https://.");
  return null;
}

export type MappingCheck = { errors: string[]; warnings: string[] };

/** What is wrong with the matching as a whole: a needed field nobody matched, two columns on one field, options out of order. */
export function checkMapping(columns: ColumnMap[]): MappingCheck {
  const errors: string[] = [], warnings: string[] = [];
  const by = new Map<string, string[]>();
  for (const c of columns) if (c.field) by.set(c.field, [...(by.get(c.field) ?? []), c.source]);
  for (const [field, sources] of by) {
    const t = targetOf(field);
    if (!t) errors.push(tr("“{field}” is not a field a column can be matched to.", { field }));
    else if (sources.length > 1 && t.kind !== "image") errors.push(tr("{columns} are both matched to {label}. Keep one, and set the other to “Don't import”.", { columns: sources.map((s) => `“${s}”`).join(` ${tr("and")} `), label: t.label }));
  }
  if (!by.has("Title") && !by.has("URL handle")) errors.push(tr("No column is matched to Title. Choose the column that holds the product name."));
  else if (!by.has("Title")) warnings.push(tr("No column is matched to Title, so this file can only update products you already have (found by their URL handle)."));
  for (const k of [2, 3]) if (by.has(`Option${k} value`) && !by.has(`Option${k - 1} value`)) errors.push(tr("A column is matched to Option {option} values but none to Option {before} values. Use the options in order.", { option: k, before: k - 1 }));
  for (const k of [1, 2, 3]) if (by.has(`Option${k} name`) && !by.has(`Option${k} value`)) errors.push(tr("A column is matched to Option {option} name but none to Option {option} values.", { option: k }));
  if (!by.has("Price")) warnings.push(tr("No column is matched to Price. New products are added without a price; products you already have keep theirs."));
  if (by.has("Title") && !by.has("SKU") && !by.has("URL handle")) warnings.push(tr("No column is matched to SKU or URL handle, so products you already have are found by their name only."));
  return { errors, warnings };
}

/**
 * Rewrites the file's rows, one at a time, into the import's own column
 * layout. Rows keep their places (so row numbers in messages are the file's
 * own); columns that are not matched are left out. Several picture columns end
 * up in one cell, and an option column without a matched name takes its own
 * header as the name.
 *
 * A file with one row per variant repeats the product's name on each row. With
 * an option column matched and no URL handle, a row that repeats the name
 * above it is read as a further variant of that product.
 */
export function rowMapper(columns: ColumnMap[]): { header: string[]; map: (row: string[]) => string[] } {
  const used = columns.map((c, i) => ({ ...c, i, t: targetOf(c.field) })).filter((c) => c.t);
  const fields = TARGETS.map((t) => t.field).filter((f) => used.some((c) => c.field === f));
  const autoName = [1, 2, 3].filter((k) => fields.includes(`Option${k} value`) && !fields.includes(`Option${k} name`));
  const title = fields.indexOf("Title");
  const repeats = title >= 0 && !fields.includes("URL handle") && fields.includes("Option1 value");
  let last = "";
  return {
    header: [...fields, ...autoName.map((k) => `Option${k} name`)],
    map(row) {
      if (row.every((c) => c.trim() === "")) return [""];
      const cell = (f: string) => {
        const from = used.filter((c) => c.field === f);
        if (from[0]?.t?.kind === "image") return from.flatMap((c) => pictureUrls(row[c.i] ?? "")).join(" | ");
        return from[0] ? modify(row[from[0].i] ?? "", from[0].t!.kind, from[0].mod) : "";
      };
      const line = fields.map(cell);
      for (const k of autoName) line.push(line[fields.indexOf(`Option${k} value`)] !== "" ? used.find((c) => c.field === `Option${k} value`)!.source : "");
      if (repeats) {
        if (line[title] !== "" && line[title] === last) line[title] = "";
        else if (line[title] !== "") last = line[title];
      }
      return line;
    },
  };
}

/** The same for a whole file at once: its header row, then its rows. */
export function applyMapping(records: string[][], columns: ColumnMap[]): string[][] {
  const { header, map } = rowMapper(columns);
  return [header, ...records.slice(1).map(map)];
}
