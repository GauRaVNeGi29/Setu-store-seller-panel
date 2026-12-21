import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { canEdit } from "../vendors/team.server";
import { BOM, cell as csvCell, parseCsv } from "./csv";
import { blankForm, formFromContent, variantKey, type FormMedia, type FormVariant, type ProductForm, type WeightUnit } from "./form";
import { productAdmin } from "./portal.server";
import { isPublished, type ContentOption, type MarketStatus, type ProductContent } from "./rules";
import { ProductError, categoryChildren, productAtHandle, searchCategories } from "./shopify.server";
import { DAILY_LIMIT, UNREACHABLE, saveMyProduct, type Me } from "./vendor.server";
import { pictureUrls } from "./mapping";
import { readXlsx, writeXlsx } from "./xlsx.server";
import { tm, tr } from "../i18n/t";

/**
 * CSV import for a vendor, in Shopify's own product layout (the file the
 * panel's export writes, or one from Shopify admin).
 *
 *   upload → check (background) → preview → confirm → import (background) → summary
 *
 * Every product in the file goes through the same save as the product form,
 * so the form's checks, the approval rules and the vendor's own-products-only
 * rule all apply: the Vendor and Published columns are ignored, nothing is
 * imported as Active, and a product is matched by its URL handle among the
 * vendor's own products only.
 */

/** Products, not variants: a product with 20 variants counts once. */
export const IMPORT_MAX_PRODUCTS = 5000;
export const IMPORT_MAX_MB = 25;
export const IMPORT_MAX_BYTES = IMPORT_MAX_MB * 1024 * 1024;
export const IMPORT_MAX_ROWS = 150_000;
/** Products checked or imported side by side. */
const PARALLEL = 3;
const tooLarge = () => tr("The file is larger than {max} MB. Split it into smaller files.", { max: IMPORT_MAX_MB });

// --------------------------------------------------------------------------
// Columns
// --------------------------------------------------------------------------

const READ = [
  "Title", "URL handle", "Description", "Vendor", "Product category", "Type", "Tags", "Status", "SKU", "Barcodes",
  "Option1 name", "Option1 value", "Option2 name", "Option2 value", "Option3 name", "Option3 value",
  "Price", "Compare-at price", "Charge tax", "Inventory tracker", "Inventory quantity", "Continue selling when out of stock",
  "Weight value (grams)", "Weight unit for display", "Requires shipping", "Product image URL", "Image position", "Image alt text", "Variant image URL",
  "SEO title", "SEO description", "HS code", "Country of origin",
] as const;
type Col = (typeof READ)[number];
/** Known columns that are deliberately not read. */
const SKIPPED = ["Published on online store", "Cost per item", "Fulfillment service", "Gift card", "Marketplace status", "Disapproval reason", "Error"] as const;

/** Shopify's earlier column names (its older template), and a few spellings people type. Lower case. */
const OLDER: Record<string, Col | (typeof SKIPPED)[number]> = {
  handle: "URL handle", "body (html)": "Description", "body html": "Description", "product type": "Type", published: "Published on online store",
  "variant sku": "SKU", "variant barcode": "Barcodes", "variant barcodes": "Barcodes", barcode: "Barcodes", "variant price": "Price", "variant compare at price": "Compare-at price", "compare at price": "Compare-at price",
  "variant taxable": "Charge tax", "variant inventory tracker": "Inventory tracker", "variant inventory qty": "Inventory quantity", "variant inventory policy": "Continue selling when out of stock",
  "variant grams": "Weight value (grams)", "variant weight unit": "Weight unit for display", "variant requires shipping": "Requires shipping", "variant fulfillment service": "Fulfillment service",
  "image src": "Product image URL", "variant image": "Variant image URL", "variant hs code": "HS code", "variant country of origin": "Country of origin", "msrp": "Compare-at price",
};
const BY_NAME = new Map<string, string>([...READ, ...SKIPPED].map((c) => [c.toLowerCase(), c]));

/** The import's own name for a column header, when it is one the import knows (Shopify's current or older names). */
export const knownColumn = (header: string): string | null => BY_NAME.get(header.trim().toLowerCase()) ?? OLDER[header.trim().toLowerCase()] ?? null;

type Cols = Map<Col, number>;
export type FileRead =
  | { ok: false; error: string; /** the file has rows, but its columns are not named the way the import reads them */ needsMapping?: boolean }
  | { ok: true; headers: string[]; cols: Cols; notes: string[]; groups: Group[] };
type Line = { row: number; cells: string[] };
export type Group = { handle: string | null; derived: boolean; title: string; lines: Line[]; problem?: string };

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** The export writes a leading apostrophe before text a spreadsheet would run as a formula. It comes off again here. */
const unguard = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s);

/** Reads CSV text into products. */
export const readImportFile = (text: string): FileRead => readImportRecords(parseCsv(text.startsWith(BOM) ? text.slice(1) : text));

/** Reads the rows of a file (CSV or Excel) into products: the header row, then rows grouped by URL handle. */
export function readImportRecords(records: string[][]): FileRead {
  if (records.length === 0 || records.every((r) => r.every((c) => c.trim() === ""))) return { ok: false, error: tr("The file is empty.") };
  if (records.length - 1 > IMPORT_MAX_ROWS) return { ok: false, error: tr("The file has more than {max} rows. Split it into smaller files.", { max: IMPORT_MAX_ROWS.toLocaleString("en-IN") }) };
  const headers = records[0].map((h) => h.trim());
  const cols: Cols = new Map();
  const unread: string[] = [], skipped = new Set<string>();
  const seen = new Map<string, string>();
  for (const [i, h] of headers.entries()) {
    if (!h) continue;
    const name = BY_NAME.get(h.toLowerCase()) ?? OLDER[h.toLowerCase()];
    if (!name) { unread.push(h); continue; }
    if (seen.has(name)) return { ok: false, error: tr("Two columns mean the same thing: “{first}” and “{second}”. Keep one of them.", { first: seen.get(name), second: h }) };
    seen.set(name, h);
    if ((SKIPPED as readonly string[]).includes(name)) skipped.add(name);
    else cols.set(name as Col, i);
  }
  if (!cols.has("Title") && !cols.has("URL handle")) {
    return { ok: false, needsMapping: records.length > 1 && headers.some(Boolean), error: tr("This does not look like a product file: the first row has no “Title” or “URL handle” column. Start from your exported products or from the template. In an Excel workbook, the products must be on the first sheet.") };
  }
  const notes: string[] = [];
  if (cols.has("Vendor")) notes.push(tr("The Vendor column is not read. Every product in the file is yours."));
  if (skipped.has("Published on online store")) notes.push(tr("The Published column is not read. A product goes on sale when Setu Store approves it."));
  if (skipped.has("Cost per item")) notes.push(tr("The Cost per item column is not read."));
  if (unread.length) notes.push(tr(unread.length === 1 ? "This column is not read: {columns}." : "These columns are not read: {columns}.", { columns: unread.slice(0, 12).join(", ") + (unread.length > 12 ? tr(", and {count} more", { count: unread.length - 12 }) : "") }));

  const at = (line: string[], c: Col) => (cols.has(c) ? (line[cols.get(c) as number] ?? "").trim() : "");
  const groups: Group[] = [];
  const first = new Map<string, Group>();
  let current: Group | null = null;
  for (const [i, cells] of records.slice(1).entries()) {
    if (cells.every((c) => c.trim() === "")) continue;
    const row = i + 2; // the row number a spreadsheet shows
    const given = unguard(at(cells, "URL handle")).toLowerCase();
    const title = unguard(at(cells, "Title"));
    if (!given && !title && current) { current.lines.push({ row, cells }); continue; }
    if (given && current && current.handle === given) { current.lines.push({ row, cells }); continue; }
    const handle: string | null = given || slug(title) || null;
    current = { handle, derived: !given, title, lines: [{ row, cells }] };
    if (!given && !title) current.problem = tr("This row has no URL handle and no Title, so it is not clear which product it belongs to.");
    else if (handle && first.has(handle)) current.problem = tr("The product “{handle}” already appears on row {row}. Keep all rows of a product together, and each product once.", { handle, row: first.get(handle)?.lines[0].row });
    else if (handle) first.set(handle, current);
    groups.push(current);
  }
  if (groups.length === 0) return { ok: false, error: tr("The file has a header row but no products.") };
  if (groups.length > IMPORT_MAX_PRODUCTS) return { ok: false, error: tr("The file has {count} products. One file can hold up to {max}; split it into smaller files.", { count: groups.length.toLocaleString("en-IN"), max: IMPORT_MAX_PRODUCTS.toLocaleString("en-IN") }) };
  return { ok: true, headers, cols, notes, groups };
}

// --------------------------------------------------------------------------
// One product of the file, laid over the product as the store has it
// --------------------------------------------------------------------------

export type RowMessage = { row: number; column: string; message: string };
class RowProblems extends Error {
  constructor(public list: RowMessage[]) { super("row problems"); }
}

const GRAMS: Record<WeightUnit, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.349523125, POUNDS: 453.59237 };
const UNIT_OF: Record<string, WeightUnit> = { g: "GRAMS", kg: "KILOGRAMS", oz: "OUNCES", lb: "POUNDS" };
const trim4 = (n: number) => String(Math.round(n * 10000) / 10000);
const gramsWritten = (weight: string, unit: WeightUnit) => (weight === "" ? "" : String(Math.round(Number(weight) * GRAMS[unit] * 1000) / 1000));
const money = (s: string) => s.replace(/[₹,\s]/g, "");
/** A picture's file name, without Shopify's own additions. Shopify keeps the name when it fetches a picture, so the name tells a picture already on the product from a new one. */
const pictureName = (url: string) => {
  const last = url.split(/[?#]/)[0].split("/").pop() ?? "";
  let name = last;
  try { name = decodeURIComponent(last); } catch { /* keep as written */ }
  return name.toLowerCase().replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[a-z0-9]+$)/, "");
};
const samePicture = (a: string, b: string) => a === b || (pictureName(a) !== "" && pictureName(a) === pictureName(b));
const TRUE = new Set(["true", "yes", "1"]), FALSE = new Set(["false", "no", "0"]);
const VARIANT_COLS: Col[] = ["Option1 value", "Option2 value", "Option3 value", "Price", "Compare-at price", "SKU", "Barcodes", "Inventory quantity", "Weight value (grams)"];

type Built = { form: ProductForm; intent: "draft" | "submit"; notices: string[]; variantRows: number[]; mediaRows: number[] };

/**
 * Makes the product form for one product of the file. `before` is the
 * product as Shopify has it (null for a new one). A column the file doesn't
 * have leaves that data as it is; an empty cell in a column it does have
 * clears the value.
 */
async function buildForm(
  g: Group, cols: Cols, before: ProductContent | null, status: MarketStatus | null,
  ctx: { vendorName: string; findCategory: (name: string) => Promise<string | null>; handleFree: (handle: string) => Promise<"free" | "taken" | "mine">; addNew?: boolean },
): Promise<Built> {
  const first = g.lines[0];
  const problems: RowMessage[] = [], notices: string[] = [];
  const has = (c: Col) => cols.has(c);
  const get = (l: Line, c: Col) => (l.cells[cols.get(c) as number] ?? "").trim();
  const bad = (l: Line, column: Col, message: string) => { problems.push({ row: l.row, column, message }); };
  const yes = (l: Line, c: Col, fallback: boolean) => {
    const v = get(l, c).toLowerCase();
    if (v === "") return fallback;
    if (TRUE.has(v)) return true;
    if (FALSE.has(v)) return false;
    bad(l, c, tr("Enter true or false."));
    return fallback;
  };

  const f: ProductForm = before ? formFromContent(before, before.descriptionHtml) : { ...blankForm(), countryOfOrigin: "" };
  const was = before ? formFromContent(before, before.descriptionHtml) : null;

  // ---- the product's own fields, from its first row
  if (has("Title") && unguard(get(first, "Title"))) f.title = unguard(get(first, "Title"));
  if (has("Description")) {
    const html = unguard(first.cells[cols.get("Description") as number] ?? "");
    if (!before || html !== before.descriptionHtml) { f.descriptionHtml = html; f.descriptionTouched = true; }
  }
  if (has("Type")) f.productType = unguard(get(first, "Type"));
  if (has("Tags")) f.tags = unguard(get(first, "Tags")).split(",").map((t) => t.trim()).filter(Boolean);
  if (has("SEO title")) f.seoTitle = unguard(get(first, "SEO title"));
  if (has("SEO description")) f.seoDescription = unguard(get(first, "SEO description"));
  if (has("Vendor") && get(first, "Vendor") && unguard(get(first, "Vendor")) !== ctx.vendorName) notices.push(tr("The file says the Vendor is “{vendor}”. The product is saved as yours.", { vendor: unguard(get(first, "Vendor")) }));
  if (has("Product category")) {
    const name = unguard(get(first, "Product category"));
    if (!name) { f.categoryId = null; f.categoryName = null; }
    else if (name !== (before?.categoryName ?? "")) {
      const id = await ctx.findCategory(name);
      if (id) { f.categoryId = id; f.categoryName = name; }
      else bad(first, "Product category", tr("This is not one of Shopify's product categories. Copy the full name from an exported file, for example “Home & Garden > Decor > Candles”, or leave the cell empty."));
    }
  }
  if (!before) {
    // A new product: the address in the file is used when it is free; otherwise Shopify makes one from the title.
    f.handle = "";
    if (g.handle && !g.derived) {
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(g.handle)) bad(first, "URL handle", tr("Use small letters, numbers and hyphens only, for example brass-diya-set."));
      else {
        const state = await ctx.handleFree(g.handle);
        if (state === "free") f.handle = g.handle;
        else if (state === "mine" && ctx.addNew) notices.push(tr("You already have a product at the address “{handle}”. This one is added as a second product with a similar address.", { handle: g.handle }));
        else if (state === "mine") bad(first, "URL handle", tr("A product of yours already has this address in the store, but it is not in your list yet. Open Products once so it is read, then upload the file again."));
        else notices.push(tr("The address “{handle}” is already in use on Setu Store, so this product gets a similar one.", { handle: g.handle }));
      }
    }
  }

  // ---- status: draft stays a draft; anything else asks for approval. Nothing is imported as Active.
  let intent: "draft" | "submit" = "submit";
  if (has("Status")) {
    const s = get(first, "Status").toLowerCase();
    if (s && !["active", "draft", "archived", "unlisted"].includes(s)) bad(first, "Status", tr("Enter active or draft."));
    if (s === "archived") notices.push(tr("Archived is a status only Setu Store can set, so this product is saved as a draft."));
    if (s === "draft" || s === "archived") intent = status === "requires_approval" ? "submit" : "draft";
    if (intent === "draft" && status && isPublished(status)) notices.push(tr("The file says draft, so this product is taken off sale."));
  }

  // ---- options and variants
  const variantLines = g.lines.filter((l) => VARIANT_COLS.some((c) => has(c) && get(l, c) !== ""));
  let variantRows: number[] = [];
  if (variantLines.length > 0) {
    const used = [0, 1, 2].filter((k) => has(`Option${k + 1} value` as Col) && variantLines.some((l) => get(l, `Option${k + 1} value` as Col) !== ""));
    if (used.some((k, i) => k !== i)) bad(first, "Option1 value", tr("Fill the options in order: Option1 before Option2, Option2 before Option3."));
    let options: ContentOption[] = used.map((k) => {
      const col = `Option${k + 1} name` as Col;
      const name = (has(col) ? unguard(get(first, col)) : "") || (before?.options[k]?.name ?? "");
      const values: string[] = [];
      for (const l of variantLines) { const v = unguard(get(l, `Option${k + 1} value` as Col)); if (v && !values.includes(v)) values.push(v); }
      const old = before?.options[k]?.values;
      return { name, values: old && old.length === values.length && old.every((v) => values.includes(v)) ? [...old] : values };
    });
    // Shopify's way of writing "no options".
    const plain = options.length === 1 && /^(default )?title$/i.test(options[0].name) && options[0].values.every((v) => /^default title$/i.test(v));
    if (plain) options = [];
    if (options.length === 0 && variantLines.length > 1) bad(variantLines[1], "Option1 value", tr("This product has several variant rows but no option values to tell them apart."));

    const old = new Map((was?.variants ?? []).map((v) => [variantKey(v.options), v]));
    const lead = variantLines[0];
    if (has("Weight unit for display")) {
      const u = get(lead, "Weight unit for display").toLowerCase();
      if (u && !UNIT_OF[u]) bad(lead, "Weight unit for display", tr("Enter g, kg, lb or oz."));
      else if (u) f.weightUnit = UNIT_OF[u];
      else if (!before) f.weightUnit = "GRAMS";
    } else if (!before) f.weightUnit = "GRAMS";
    if (has("Inventory tracker")) {
      const t = get(lead, "Inventory tracker").toLowerCase();
      if (t && t !== "shopify") bad(lead, "Inventory tracker", tr("Enter shopify to track stock, or leave the cell empty."));
      f.tracked = t === "shopify";
    }
    if (has("Continue selling when out of stock")) {
      const p = get(lead, "Continue selling when out of stock").toLowerCase();
      if (p && p !== "continue" && p !== "deny") bad(lead, "Continue selling when out of stock", tr("Enter continue or deny."));
      f.continueSelling = p === "continue";
    }
    if (has("Charge tax")) f.taxable = yes(lead, "Charge tax", true);
    if (has("Requires shipping")) f.requiresShipping = yes(lead, "Requires shipping", true);
    if (has("HS code")) f.hsCode = unguard(get(lead, "HS code"));
    if (has("Country of origin")) f.countryOfOrigin = get(lead, "Country of origin").toUpperCase();

    // A variant's weight is held in its own unit; the file gives grams.
    const ownUnit = new Map((before?.variants ?? []).filter((v) => v.id).map((v) => [v.id as string, (v.weightUnit ?? "GRAMS") as WeightUnit]));
    const unitKept = !!was && f.weightUnit === was.weightUnit;
    const urlToId = new Map((before?.media ?? []).filter((m) => m.id && m.url).map((m) => [m.url as string, m.id as string]));
    const variants = variantLines.map((l): FormVariant => {
      const opts = plain ? [] : used.map((k) => unguard(get(l, `Option${k + 1} value` as Col)));
      const base = old.get(variantKey(opts));
      const v: FormVariant = base ? { ...base } : { id: null, options: opts, price: "", compareAtPrice: "", sku: "", barcode: "", quantity: "0", quantityWas: "", weight: "", mediaId: null };
      if (has("Price")) v.price = money(get(l, "Price"));
      if (has("Compare-at price")) v.compareAtPrice = money(get(l, "Compare-at price"));
      for (const [col, key] of [["SKU", "sku"], ["Barcodes", "barcode"]] as const) {
        if (!has(col)) continue;
        const text = unguard(get(l, col));
        if (/^\d(\.\d+)?E\+\d+$/i.test(text)) bad(l, col, tr("The spreadsheet turned this number into a shortened form. Format the column as Text and enter the number again."));
        v[key] = text;
      }
      if (has("Inventory quantity") && get(l, "Inventory quantity") !== "") v.quantity = get(l, "Inventory quantity");
      if (has("Weight value (grams)")) {
        const grams = get(l, "Weight value (grams)");
        if (grams === "") v.weight = "";
        else if (!/^\d{1,9}(\.\d+)?$/.test(grams)) v.weight = grams; // the form's own check names the problem
        else {
          // While the product's unit stays as it is, each variant keeps its own unit, and the weight is worked out in that.
          const unit = unitKept && base?.id ? ownUnit.get(base.id) ?? f.weightUnit : f.weightUnit;
          // The same figure the export wrote: the weight is as it was, to the last digit.
          if (!(base && unitKept && gramsWritten(base.weight, unit) === String(Number(grams)))) v.weight = trim4(Number(grams) / GRAMS[unit]);
        }
      }
      if (has("Variant image URL")) {
        const url = get(l, "Variant image URL");
        if (!url) v.mediaId = null;
        else if (urlToId.has(url)) v.mediaId = urlToId.get(url) as string;
        else if ([...urlToId.keys()].some((u) => samePicture(u, url))) v.mediaId = urlToId.get([...urlToId.keys()].find((u) => samePicture(u, url)) as string) as string;
        else if (!notices.some((n) => n.startsWith("A variant's picture"))) notices.push(tr("A variant's picture can be set once the picture is saved on the product: import the file, export again, and set it then."));
      }
      return v;
    });
    if (was) {
      const kept = new Set(variants.map((v) => v.id).filter(Boolean));
      const gone = was.variants.filter((v) => v.id && !kept.has(v.id));
      const fresh = variants.filter((v) => !v.id).length;
      if (gone.length) notices.push(tr(gone.length === 1 ? "1 variant is not in the file and will be removed: {variants}. Stock links to your own store follow the variant, so they go with it." : "{count} variants are not in the file and will be removed: {variants}. Stock links to your own store follow the variant, so they go with it.", { count: gone.length, variants: gone.slice(0, 5).map((v) => v.options.join(" / ") || tr("the only variant")).join(", ") + (gone.length > 5 ? ", …" : "") }));
      if (fresh) notices.push(tr(fresh === 1 ? "1 new variant is added." : "{count} new variants are added.", { count: fresh }));
    }
    f.options = options;
    f.variants = variants;
    variantRows = variantLines.map((l) => l.row);
  } else if (!before) {
    variantRows = [first.row];
  }

  // ---- pictures
  let mediaRows: number[] = [];
  if (has("Product image URL")) {
    let rowsWith = g.lines.filter((l) => get(l, "Product image URL") !== "");
    if (has("Image position") && rowsWith.every((l) => /^\d+$/.test(get(l, "Image position")))) rowsWith = [...rowsWith].sort((a, b) => Number(get(a, "Image position")) - Number(get(b, "Image position")));
    // One address to a cell is Shopify's way; a seller's own file may put several in one cell.
    const lines = rowsWith.flatMap((l) => pictureUrls(get(l, "Product image URL")).map((url) => ({ row: l.row, url, l })));
    const images = f.media.filter((m) => m.kind === "IMAGE"), others = f.media.filter((m) => m.kind !== "IMAGE");
    const left = [...images];
    const mapped = lines.map(({ url, l }): FormMedia => {
      const alt = has("Image alt text") ? unguard(get(l, "Image alt text")) : undefined;
      const exact = left.findIndex((m) => m.url === url);
      const i = exact >= 0 ? exact : left.findIndex((m) => samePicture(m.url, url));
      const match = i >= 0 ? left.splice(i, 1)[0] : null;
      return match ? { ...match, alt: alt ?? match.alt } : { id: null, url, ticket: null, preview: null, alt: alt ?? "", kind: "IMAGE" };
    });
    const sameOrder = mapped.length === images.length && mapped.every((m, i) => m.id && m.id === images[i].id);
    if (sameOrder) {
      // The same pictures in the same order: only their descriptions can differ, and videos keep their places.
      let k = 0;
      f.media = f.media.map((m) => (m.kind === "IMAGE" ? mapped[k++] : m));
      mediaRows = f.media.map((m) => (m.kind === "IMAGE" ? lines[mapped.indexOf(m)]?.row ?? first.row : first.row));
    } else {
      f.media = [...mapped, ...others];
      mediaRows = [...lines.map((l) => l.row), ...others.map(() => first.row)];
      if (before && images.length > 0 && mapped.length === 0) notices.push(tr("The picture column is empty, so this product's pictures are removed."));
    }
    // A variant can't keep a picture that is no longer on the product.
    const ids = new Set(f.media.map((m) => m.id).filter(Boolean));
    f.variants = f.variants.map((v) => (v.mediaId && !ids.has(v.mediaId) ? { ...v, mediaId: null } : v));
  }

  if (problems.length) throw new RowProblems(problems);
  return { form: f, intent, notices, variantRows, mediaRows };
}

const COLUMN_OF: Record<string, string> = {
  title: "Title", description: "Description", productType: "Type", category: "Product category", tags: "Tags", handle: "URL handle", seoTitle: "SEO title", seoDescription: "SEO description",
  hsCode: "HS code", countryOfOrigin: "Country of origin", price: "Price", compareAtPrice: "Compare-at price", sku: "SKU", barcode: "Barcodes", quantity: "Inventory quantity", weight: "Weight value (grams)",
};
/** The form's own messages ("variant.2.price"), pointed at a row and a column of the file. */
function placed(errors: Record<string, string>, b: Built | null, firstRow: number): RowMessage[] {
  return Object.entries(errors).map(([key, message]) => {
    const [kind, index, field] = key.split(".");
    if (kind === "variant") return { row: b?.variantRows[Number(index)] ?? firstRow, column: field ? COLUMN_OF[field] ?? "" : "Option1 value", message };
    if (kind === "media" && index !== undefined) return { row: b?.mediaRows[Number(index)] ?? firstRow, column: "Product image URL", message };
    if (kind === "option" && index !== undefined) return { row: firstRow, column: `Option${Number(index) + 1} name`, message };
    return { row: firstRow, column: COLUMN_OF[kind] ?? "", message };
  });
}

// --------------------------------------------------------------------------
// Checking or importing one product
// --------------------------------------------------------------------------

export type ImportMode = "overwrite" | "add_new";
export const IMPORT_MODES: readonly ImportMode[] = ["overwrite", "add_new"];
type Stored = { raw: string[][]; rows: number[]; derived: boolean; token: string; /** the vendor's product this row was matched to by SKU when the file was checked */ bySku?: string; /** why the rows could not be read as one product */ problem?: string; kind?: "new" | "update" | "unchanged"; outcome?: string; fields?: string[]; notices?: string[] };
type Outcome = { state: "valid" | "invalid" | "unchanged" | "created" | "updated" | "failed"; messages: RowMessage[]; productId: string | null; stored: Partial<Stored>; title?: string };

function outcomeText(kind: "new" | "update", from: MarketStatus | null, to: MarketStatus) {
  if (kind === "new") return to === "requires_approval" ? tr("New product, sent for approval") : tr("New product, saved as a draft");
  if (to === "requires_approval") return from && isPublished(from) ? tr("Update, off sale until Setu Store approves it") : from === "requires_approval" ? tr("Update, still waiting for approval") : tr("Update, sent for approval");
  if (isPublished(to)) return tr("Update, live at once");
  return from && isPublished(from) ? tr("Update, taken off sale as a draft") : tr("Update, saved as a draft");
}

type Level = { id: string; name: string; fullName: string }[];
type Tools = { cols: Cols; categories: Map<string, Promise<string | null>>; levels: Map<string, Promise<Level>> };

/** Shopify did not answer (or could not be reached) for this product. It says nothing about the product itself. */
const LOST = "lost" as const;

type Product = NonNullable<Awaited<ReturnType<PrismaClient["marketplaceProduct"]["findFirst"]>>>;
type Match = { product: Product | null; by: "handle" | "earlier" | "sku" | null; sku?: string; problem?: RowMessage };

/** The SKUs written for one product of the file, each once. */
function skusOf(g: Group, cols: Cols): string[] {
  const at = cols.get("SKU");
  if (at === undefined) return [];
  return [...new Set(g.lines.map((l) => unguard((l.cells[at] ?? "").trim())).filter(Boolean))];
}

/**
 * Which of the vendor's own products a product of the file stands for.
 *
 * "overwrite": the product with the same URL handle; else the one an earlier
 * upload made under that handle; else the one product that carries one of the
 * file's SKUs. "add_new": none, ever. Only the vendor's own, not-deleted
 * products are looked at, and only the app's own tables are read.
 *
 * The SKU answer is settled when the file is checked and kept on the row
 * (`bySku`), so the import does what the preview showed: a product the same
 * import has just made is never taken for a match.
 */
async function findMatch(db: PrismaClient, me: Me, g: Group, stored: Stored, cols: Cols, mode: ImportMode, dryRun: boolean): Promise<Match> {
  if (mode === "add_new" || g.problem) return { product: null, by: null };
  const mine = { shop: me.shop, vendorId: me.vendor.id, deletedAt: null };
  if (g.handle) {
    const same = await db.marketplaceProduct.findFirst({ where: { ...mine, handle: g.handle } });
    if (same) return { product: same, by: "handle" };
    const earlier = await db.productImportRow.findFirst({
      where: { handle: g.handle, productId: { not: null }, job: { shop: me.shop, vendorId: me.vendor.id }, product: { deletedAt: null } },
      orderBy: { job: { createdAt: "desc" } }, select: { product: true },
    });
    if (earlier?.product) return { product: earlier.product, by: "earlier" };
  }
  const firstRow = g.lines[0].row;
  if (!dryRun) {
    // The import follows the check.
    if (!stored.bySku) return { product: null, by: null };
    const kept = await db.marketplaceProduct.findFirst({ where: { ...mine, id: stored.bySku } });
    if (kept) return { product: kept, by: "sku", sku: skusOf(g, cols).find((s) => kept.skus.includes(s)) };
    return { product: null, by: null, problem: { row: firstRow, column: "SKU", message: tr("The product this row was matched to has been deleted since the file was checked. Upload the file again.") } };
  }
  const skus = skusOf(g, cols);
  if (skus.length === 0) return { product: null, by: null };
  const found = await db.marketplaceProduct.findMany({ where: { ...mine, shopifyProductId: { not: null }, skus: { hasSome: skus } }, orderBy: { createdAt: "asc" }, take: 4 });
  if (found.length === 0) return { product: null, by: null };
  const sku = skus.find((s) => found[0].skus.includes(s)) ?? skus[0];
  if (found.length === 1) return { product: found[0], by: "sku", sku };
  const shared = skus.find((s) => found.filter((p) => p.skus.includes(s)).length > 1);
  const names = found.slice(0, 3).map((p) => `“${p.title}”`).join(", ");
  return {
    product: null, by: null,
    problem: {
      row: firstRow, column: "SKU",
      message: shared
        ? tr("The SKU “{shared}” is on more than one of your products ({names}), so it can't say which one to overwrite. Put that product's URL handle in the file, or upload the file with “Add everything as new products”.", { shared, names: names + (found.length > 3 ? " " + tr("and more") : "") })
        : tr("The SKUs of this product are spread over more than one of your products ({names}). Put the URL handle of the product to overwrite in the file, or upload the file with “Add everything as new products”.", { names: names + (found.length > 3 ? " " + tr("and more") : "") }),
    },
  };
}

async function handleGroup(db: PrismaClient, graphql: AdminGraphql, me: Me, g: Group, stored: Stored, t: Tools, dryRun: boolean, mode: ImportMode, found: Match): Promise<Outcome | typeof LOST> {
  const firstRow = g.lines[0].row;
  const stop = (state: "invalid" | "failed", messages: RowMessage[]): Outcome => ({ state, messages, productId: null, stored: {} });
  if (g.problem) return stop("invalid", [{ row: firstRow, column: "URL handle", message: g.problem }]);
  if (found.problem) return stop(dryRun ? "invalid" : "failed", [found.problem]);

  const match = found.product;
  // A product whose first save never reached Shopify is made again under its own id.
  const token = match && match.shopifyProductId === null ? match.id : stored.token;
  const existing = match && match.shopifyProductId !== null ? match : null;

  let built: Built | null = null;
  // A category is written as its full name, "Home & Garden > Decor > Candles". It is found by walking Shopify's
  // category tree one level at a time; each level and each answer is asked for once per file.
  const level = (parent: string | null) => {
    const key = parent ?? "";
    if (!t.levels.has(key)) {
      const asked = categoryChildren(graphql, parent);
      t.levels.set(key, asked);
      // An answer that never came is not remembered, or every later product in this category would fail with it.
      asked.catch(() => { if (t.levels.get(key) === asked) t.levels.delete(key); });
    }
    return t.levels.get(key) as Promise<Level>;
  };
  const findCategory = (name: string) => {
    const key = name.toLowerCase().replace(/\s*>\s*/g, " > ").trim();
    if (!t.categories.has(key)) {
      const asked = (async () => {
        let parent: string | null = null;
        for (const part of key.split(" > ")) {
          const hit: Level[number] | undefined = (await level(parent)).find((c) => c.name.toLowerCase() === part);
          if (!hit) { parent = null; break; }
          parent = hit.id;
        }
        if (parent) return parent;
        // Not found on the tree (an older name, perhaps): ask Shopify's search for an exact match.
        const last = key.split(" > ").pop() ?? key;
        return (await searchCategories(graphql, last)).find((c) => c.name.toLowerCase() === key)?.id ?? null;
      })();
      t.categories.set(key, asked);
      asked.catch(() => { if (t.categories.get(key) === asked) t.categories.delete(key); });
    }
    return t.categories.get(key) as Promise<string | null>;
  };
  const handleFree = async (handle: string) => {
    const at = await productAtHandle(graphql, handle);
    return !at ? ("free" as const) : at.vendor === me.vendor.vendorName ? ("mine" as const) : ("taken" as const);
  };

  let r;
  try {
    r = await saveMyProduct(db, graphql, me, {
      id: existing?.id ?? null, token, version: existing?.version, source: "csv", dryRun,
      // The intent is known only once the file's product is laid over the store's; the save reads it from here.
      get intent() { return built?.intent ?? "submit"; },
      form: async (before: ProductContent | null) => {
        built = await buildForm(g, t.cols, before, existing ? (existing.status as MarketStatus) : null, { vendorName: me.vendor.vendorName, findCategory, handleFree, addNew: mode === "add_new" });
        return built.form;
      },
    });
  } catch (e) {
    if (e instanceof RowProblems) return stop(dryRun ? "invalid" : "failed", e.list);
    // A look-up made while reading the row (is the address free, which category is this) got no answer.
    if (e instanceof ProductError) return LOST;
    throw e;
  }
  const b = built as Built | null;
  if (!r.ok && r.error === tr(UNREACHABLE)) return LOST;
  if (!r.ok) return stop(dryRun ? "invalid" : "failed", r.errors ? placed(r.errors, b, firstRow) : [{ row: firstRow, column: "", message: r.error }]);

  const kind = r.created ? "new" : "update";
  // The product this file row stands for: known for an update, and for a new one once it is made.
  const common = { productId: existing?.id ?? (dryRun ? null : r.id), title: b?.form.title };
  // Matched by SKU: said in the preview, and kept so the import takes the same product.
  const bySku = found.by === "sku" && existing ? { bySku: existing.id } : {};
  const how = found.by === "sku" && existing
    ? [(found.sku ? tr("Matched to your product “{title}” by the SKU “{sku}”.", { title: existing.title, sku: found.sku }) : tr("Matched to your product “{title}” by the SKU.", { title: existing.title })) + (g.handle && !g.derived && existing.handle && existing.handle !== g.handle ? " " + tr("It keeps its address “{handle}”.", { handle: existing.handle }) : "")]
    : [];
  if (r.unchanged) return { state: "unchanged", messages: [], ...common, stored: { kind: "unchanged", outcome: tr("No change"), fields: [], notices: how, ...bySku } };
  const info: Partial<Stored> = { kind, outcome: outcomeText(kind, existing ? (existing.status as MarketStatus) : null, r.status), fields: (r.fields ?? []).slice(0, 40), notices: [...how, ...(b?.notices ?? [])], ...bySku };
  return { state: dryRun ? "valid" : r.created ? "created" : "updated", messages: [], ...common, stored: info };
}

// --------------------------------------------------------------------------
// Jobs
// --------------------------------------------------------------------------

export type ImportStart = { ok: true; jobId: string; /** the seller has to match the file's columns before it is checked */ mapping?: boolean } | { ok: false; error: string };

/** The rows of an uploaded file, CSV or Excel, as text cells. */
export function recordsOf(bytes: Buffer | Uint8Array): { ok: true; records: string[][] } | { ok: false; error: string } {
  const buf = Buffer.from(bytes);
  const magic = buf.subarray(0, 4).toString("latin1");
  if (magic === "PK\u0003\u0004") return readXlsx(buf, IMPORT_MAX_ROWS); // an Excel workbook (.xlsx): its first sheet is read
  if (magic === "\u00d0\u00cf\u0011\u00e0") return { ok: false, error: tr("This is an older Excel file (.xls). In Excel choose Save As and pick “Excel Workbook (.xlsx)” or “CSV UTF-8”, then upload that file.") };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return { ok: false, error: tr("The file is not saved as UTF-8, so some letters would be lost. Upload the Excel workbook itself (.xlsx), or in Excel choose Save As and pick “CSV UTF-8”.") };
  }
  if (text.includes("\u0000")) return { ok: false, error: tr("This is not a CSV or Excel file.") };
  return { ok: true, records: parseCsv(text.startsWith(BOM) ? text.slice(1) : text) };
}

/** The uploaded file as it is kept while its columns can still be matched: the bytes, the header row and the first rows of data. */
const uploadOf = (bytes: Buffer, records: string[][]) => ({
  bytes: new Uint8Array(bytes), headers: (records[0] ?? []).map((h) => h.trim()), rows: Math.max(0, records.length - 1),
  sample: records.slice(1).filter((r) => r.some((c) => c.trim() !== "")).slice(0, 8).map((r) => r.map((c) => c.slice(0, 300))),
});

/** A kept file is of no use once its import has started, or after a week. */
async function tidyUploads(db: PrismaClient, me: Me) {
  await db.productImportUpload.deleteMany({ where: { job: { shop: me.shop, vendorId: me.vendor.id }, OR: [{ job: { startedAt: { not: null } } }, { createdAt: { lt: new Date(Date.now() - 7 * 24 * 3600 * 1000) } }] } });
}

/** The products of a file as the job's rows, a few hundred at a time so a file of thousands is not one enormous statement. */
export async function storeGroups(db: PrismaClient, jobId: string, groups: Group[]) {
  for (let at = 0; at < groups.length; at += 250) {
    await db.productImportRow.createMany({ data: groups.slice(at, at + 250).map((g, i) => ({
      jobId, position: at + i + 1, firstLine: g.lines[0].row, handle: g.handle, title: g.title.slice(0, 255) || null, state: "waiting" as const,
      content: { raw: g.lines.map((l) => l.cells), rows: g.lines.map((l) => l.row), derived: g.derived, token: randomBytes(16).toString("hex"), ...(g.problem ? { problem: g.problem } : {}) } satisfies Stored,
    })) });
  }
}
const DENIED = tm("You have view access, so you can't import products. Ask your account owner for edit access.");

/** Takes an uploaded file, refuses what can't be a product file, and starts checking it in the background. */
export async function startImport(db: PrismaClient, me: Me, file: { name: string; bytes: Buffer }, mode: ImportMode = "overwrite"): Promise<ImportStart> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  if (!IMPORT_MODES.includes(mode)) return { ok: false, error: tr("Choose what to do with products you already have.") };
  if (file.bytes.length === 0) return { ok: false, error: tr("The file is empty.") };
  if (file.bytes.length > IMPORT_MAX_BYTES) return { ok: false, error: tooLarge() };
  const parsed = recordsOf(file.bytes);
  if (!parsed.ok) return parsed;
  const read = readImportRecords(parsed.records);
  const fileName = file.name.replace(/[^\w .()-]+/g, "_").slice(0, 120) || "products.csv";
  await tidyUploads(db, me);
  if (!read.ok && read.needsMapping) {
    // The columns are the seller's own: the seller matches them to product fields first, and nothing is checked until then.
    const job = await db.productImportJob.create({
      data: { shop: me.shop, vendorId: me.vendor.id, uploadedById: me.user.id, uploadedBy: me.user.email, fileName, state: "mapping", mode, total: 0, upload: { create: uploadOf(file.bytes, parsed.records) } },
    });
    await db.auditLog.create({ data: { shop: me.shop, actor: `portal:${me.user.email}`, action: "product.import", target: `vendor:${me.vendor.id}`, detail: { job: job.id, file: job.fileName, mode, step: "uploaded", columns: "to match" } } });
    return { ok: true, jobId: job.id, mapping: true };
  }
  if (!read.ok) return read;
  if (await db.productImportJob.count({ where: { shop: me.shop, vendorId: me.vendor.id, state: { in: ["checking", "running"] } } })) {
    return { ok: false, error: tr("Another import of yours is still running. Wait for it to finish, or stop it, before you start a new one.") };
  }
  const job = await db.productImportJob.create({
    data: {
      shop: me.shop, vendorId: me.vendor.id, uploadedById: me.user.id, uploadedBy: me.user.email, fileName,
      state: "checking", mode, total: read.groups.length, headers: read.headers, notes: read.notes,
      // The file is kept until the import starts, so the seller can still match its columns differently.
      upload: { create: uploadOf(file.bytes, parsed.records) },
    },
  });
  try {
    await storeGroups(db, job.id, read.groups);
  } catch (e) {
    await db.productImportJob.delete({ where: { id: job.id } }).catch(() => {});
    throw e;
  }
  await db.auditLog.create({ data: { shop: me.shop, actor: `portal:${me.user.email}`, action: "product.import", target: `vendor:${me.vendor.id}`, detail: { job: job.id, file: job.fileName, products: job.total, mode, step: "uploaded" } } });
  kick(db, job.id);
  return { ok: true, jobId: job.id };
}

let retryMs = 5000;
/** Tests shorten the pause before a second try. */
export const configureImport = (o: { retryMs?: number }) => { retryMs = o.retryMs ?? 5000; };

const active = new Map<string, Promise<void>>();
/** Test hook: resolves when the job's background work has stopped. */
export const importSettled = async (jobId: string) => { await active.get(jobId); };

/** Starts (or leaves running) the background work of a job that is being checked or imported. */
export function kick(db: PrismaClient, jobId: string) {
  if (active.has(jobId)) return;
  const run = work(db, jobId)
    .catch(async (e) => {
      console.error(`[vendor-portal] product import ${jobId} stopped`, e);
      await db.productImportJob.updateMany({ where: { id: jobId, state: { in: ["checking", "running"] } }, data: { state: "stopped", error: tr("Setu Store could not be reached, so the import stopped. Nothing is lost: start it again from this page."), finishedAt: new Date() } }).catch(() => {});
    })
    .finally(() => active.delete(jobId));
  active.set(jobId, run);
}

/** Jobs that were being checked or imported when the app stopped carry on from where they were. */
export async function resumeImports(db: PrismaClient, scope: { shop: string; vendorId: string }) {
  const open = await db.productImportJob.findMany({ where: { ...scope, state: { in: ["checking", "running"] } }, select: { id: true } });
  for (const j of open) kick(db, j.id);
}

async function work(db: PrismaClient, jobId: string) {
  const job = await db.productImportJob.findUnique({ where: { id: jobId }, include: { vendor: true } });
  if (!job || (job.state !== "checking" && job.state !== "running")) return;
  const end = (error: string) => db.productImportJob.update({ where: { id: jobId }, data: { state: "stopped", error, finishedAt: new Date() } });

  // The person who uploaded the file must still be allowed to change products.
  const user = job.uploadedById ? await db.vendorUser.findFirst({ where: { id: job.uploadedById, shop: job.shop, vendorId: job.vendorId, status: "active" } }) : null;
  const me = user && ({ shop: job.shop, user, vendor: job.vendor } as unknown as Me);
  if (!me || !canEdit(me) || job.vendor.status !== "active") return void (await end(tr("The person who uploaded this file can no longer change products, so the import stopped.")));
  const graphql = await productAdmin(job.shop);

  const read = readHeaders(job.headers);
  const tools: Tools = { cols: read, categories: new Map(), levels: new Map() };
  const dryRun = job.state === "checking";

  const mode = job.mode as ImportMode;
  // While the file is checked: which of the vendor's products each row of the file will overwrite, so that
  // two rows are never let loose on the same product. Kept across a restart by reading it back from the rows.
  const claimed = new Map<string, number>();
  if (dryRun && mode === "overwrite") {
    const taken = await db.productImportRow.findMany({ where: { jobId, productId: { not: null }, state: { in: ["valid", "unchanged"] } }, select: { productId: true, firstLine: true } });
    for (const r of taken) claimed.set(r.productId as string, r.firstLine);
  }

  const tries = new Map<string, number>();
  let silentRounds = 0;
  for (;;) {
    // Stopped by the vendor in the meantime: leave the rest as it is.
    const now = await db.productImportJob.findUnique({ where: { id: jobId }, select: { state: true } });
    if (now?.state !== job.state) return;
    const batch = await db.productImportRow.findMany({ where: { jobId, state: "waiting" }, orderBy: { position: "asc" }, take: PARALLEL });
    if (batch.length === 0) break;

    const record = async (row: (typeof batch)[number], out: Outcome) => {
      const stored = row.content as unknown as Stored;
      const counter = dryRun
        ? { checked: { increment: 1 }, ...(out.state === "valid" ? { valid: { increment: 1 } } : out.state === "unchanged" ? { unchanged: { increment: 1 } } : { invalid: { increment: 1 } }) }
        : out.state === "created" ? { created: { increment: 1 } } : out.state === "updated" ? { updated: { increment: 1 } } : out.state === "unchanged" ? { unchanged: { increment: 1 } } : { failed: { increment: 1 } };
      await db.$transaction([
        db.productImportRow.update({
          where: { id: row.id },
          data: { state: out.state, messages: out.messages as unknown as Prisma.InputJsonValue, productId: out.productId ?? row.productId, ...(out.title ? { title: out.title.slice(0, 255) } : {}), content: { ...stored, ...out.stored } as unknown as Prisma.InputJsonValue },
        }),
        db.productImportJob.update({ where: { id: jobId }, data: counter }),
      ]);
    };

    const groupOf = (row: (typeof batch)[number]): Group => {
      const stored = row.content as unknown as Stored;
      return { handle: row.handle, derived: stored.derived, title: row.title ?? "", lines: stored.raw.map((cells, i) => ({ row: stored.rows[i], cells })), problem: stored.problem };
    };
    // Matching reads only the app's own tables, and is done one product after the other so that the
    // answer does not depend on which of the products checked side by side happens to finish first.
    const matches: Match[] = [];
    for (const row of batch) {
      let m = await findMatch(db, me, groupOf(row), row.content as unknown as Stored, read, mode, dryRun);
      if (dryRun && m.product && m.product.shopifyProductId !== null) {
        const other = claimed.get(m.product.id);
        if (other !== undefined && other !== row.firstLine) {
          m = { product: null, by: null, problem: { row: row.firstLine, column: m.by === "sku" ? "SKU" : "URL handle", message: tr(m.by === "sku" ? "Row {row} of this file already overwrites your product “{title}”, and this row matches the same product by the SKU “{sku}”. Keep one of the two rows, or give this product its own SKU." : "Row {row} of this file already overwrites your product “{title}”, and this row matches the same product. Keep one of the two rows, or give this product its own SKU.", { row: other, title: m.product.title, sku: m.sku }) } };
        } else claimed.set(m.product.id, row.firstLine);
      }
      matches.push(m);
    }

    const results = await Promise.all(batch.map(async (row, i) => {
      const stored = row.content as unknown as Stored;
      const g = groupOf(row);
      let out: Outcome | typeof LOST;
      try {
        out = await handleGroup(db, graphql, me, g, stored, tools, dryRun, mode, matches[i]);
      } catch (e) {
        console.error(`[vendor-portal] import ${jobId}, product on row ${row.firstLine}`, e);
        out = LOST;
      }
      if (out === LOST) return "lost" as const;
      // Shopify's daily limit on new variants: this product stays in the queue for another day.
      if (!dryRun && out.messages.some((m) => m.message === tr(DAILY_LIMIT))) return "limit" as const;
      await record(row, out);
      return "done" as const;
    }));
    if (results.includes("limit")) {
      return void (await end(tr("Shopify's daily limit for new variants on this store has been reached. The products imported so far are saved; press “Carry on importing” tomorrow for the rest.")));
    }

    // A product that got no answer stays in the queue: nothing is known about it, so it is not marked as wrong.
    const lost = batch.filter((_, i) => results[i] === "lost");
    if (lost.length === 0) { silentRounds = 0; continue; }
    for (const row of lost) tries.set(row.id, (tries.get(row.id) ?? 0) + 1);
    const answering = await productAtHandle(graphql, "setu-store-connection-check").then(() => true, () => false);
    if (!answering) {
      // Shopify can't be reached at all. One more go after a pause, then stop and keep everything for later.
      if (++silentRounds >= 2) {
        return void (await end(tr(dryRun ? "Setu Store lost its connection to Shopify while checking this file. Nothing is lost: the products done so far are kept, and “{button}” takes up the rest." : "Setu Store lost its connection to Shopify while importing this file. Nothing is lost: the products done so far are kept, and “{button}” takes up the rest.", { button: dryRun ? tr("Check the file again") : tr("Carry on importing") })));
      }
      await new Promise((r) => setTimeout(r, retryMs));
      continue;
    }
    // Shopify answers, so it is these products it has trouble with. Each gets three goes; then it is reported and the job moves on.
    silentRounds = 0;
    for (const row of lost.filter((x) => (tries.get(x.id) ?? 0) >= 3)) {
      await record(row, { state: dryRun ? "invalid" : "failed", productId: null, stored: {}, messages: [{ row: row.firstLine, column: "", message: tr(dryRun ? "Shopify did not answer for this product after three tries. It was not checked. Use the error report to upload it again." : "Shopify did not answer for this product after three tries. It was not imported. Use the error report to upload it again.") }] });
    }
  }

  const done = await db.productImportJob.findUniqueOrThrow({ where: { id: jobId } });
  if (done.state !== job.state) return;
  if (dryRun) {
    // Nothing to import: the check is the whole job.
    await db.productImportJob.update({ where: { id: jobId }, data: done.valid > 0 ? { state: "ready" } : { state: "done", finishedAt: new Date() } });
  } else {
    await db.productImportJob.update({ where: { id: jobId }, data: { state: "done", finishedAt: new Date() } });
    await db.auditLog.create({ data: { shop: job.shop, actor: `portal:${job.uploadedBy}`, action: "product.import", target: `vendor:${job.vendorId}`, detail: { job: jobId, file: job.fileName, step: "finished", created: done.created, updated: done.updated, unchanged: done.unchanged, failed: done.failed, leftOut: done.invalid } } });
  }
}

/** The stored header row, as the column map. */
function readHeaders(headers: string[]): Cols {
  const cols: Cols = new Map();
  for (const [i, h] of headers.entries()) {
    const name = BY_NAME.get(h.toLowerCase()) ?? OLDER[h.toLowerCase()];
    if (name && (READ as readonly string[]).includes(name)) cols.set(name as Col, i);
  }
  return cols;
}

type Scope = { shop: string; vendorId: string };
export const mineJob = (db: PrismaClient, scope: Scope, id: string) => db.productImportJob.findFirst({ where: { id, ...scope } });

/** After the preview: import the products that passed the check. */
export async function confirmImport(db: PrismaClient, me: Me, jobId: string): Promise<{ ok: boolean; error?: string }> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const job = await mineJob(db, { shop: me.shop, vendorId: me.vendor.id }, jobId);
  if (!job) return { ok: false, error: tr("This import was not found.") };
  if (job.state !== "ready") return { ok: false, error: job.state === "checking" ? tr("The file is still being checked.") : tr("This import has already been started or stopped.") };
  const claimed = await db.productImportJob.updateMany({ where: { id: job.id, state: "ready" }, data: { state: "running", startedAt: new Date() } });
  if (claimed.count === 0) return { ok: false, error: tr("This import has already been started.") };
  await db.productImportRow.updateMany({ where: { jobId: job.id, state: "valid" }, data: { state: "waiting" } });
  await db.productImportUpload.deleteMany({ where: { jobId: job.id } });
  await db.auditLog.create({ data: { shop: me.shop, actor: `portal:${me.user.email}`, action: "product.import", target: `vendor:${me.vendor.id}`, detail: { job: job.id, file: job.fileName, step: "started", products: job.valid } } });
  kick(db, job.id);
  return { ok: true };
}

/** Stop a job. Products already imported stay imported; the rest are left as they are. */
export async function stopImport(db: PrismaClient, me: Me, jobId: string): Promise<{ ok: boolean; error?: string }> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const stopped = await db.productImportJob.updateMany({
    where: { id: jobId, shop: me.shop, vendorId: me.vendor.id, state: { in: ["mapping", "checking", "ready", "running"] } },
    data: { state: "stopped", error: tr("You stopped this import."), finishedAt: new Date() },
  });
  return stopped.count ? { ok: true } : { ok: false, error: tr("This import is not running.") };
}

/** Start a stopped job again from where it was. */
export async function restartImport(db: PrismaClient, me: Me, jobId: string): Promise<{ ok: boolean; error?: string }> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const job = await mineJob(db, { shop: me.shop, vendorId: me.vendor.id }, jobId);
  if (!job || job.state !== "stopped") return { ok: false, error: tr("This import is not stopped.") };
  // It was importing if it had been started; otherwise it was still being checked.
  await db.productImportJob.update({ where: { id: job.id }, data: { state: job.startedAt ? "running" : "checking", error: null, finishedAt: null } });
  kick(db, job.id);
  return { ok: true };
}

export const IMPORT_PAGE_SIZE = 50;
export const ROW_FILTERS = ["all", "problems", "new", "updates", "unchanged"] as const;
export type RowFilter = (typeof ROW_FILTERS)[number];

/** The vendor's uploads, newest first. */
export async function listImports(db: PrismaClient, scope: Scope) {
  const jobs = await db.productImportJob.findMany({ where: scope, orderBy: { createdAt: "desc" }, take: 20 });
  return jobs.map((j) => ({ id: j.id, fileName: j.fileName, mode: j.mode as ImportMode, state: j.state, uploadedBy: j.uploadedBy, createdAt: j.createdAt.toISOString(), total: j.total, created: j.created, updated: j.updated, unchanged: j.unchanged, failed: j.failed, invalid: j.invalid }));
}

/** One upload with a page of its products. Another vendor's upload is not found. */
export async function loadImport(db: PrismaClient, scope: Scope, jobId: string, o: { filter?: RowFilter; page?: number } = {}) {
  const job = await mineJob(db, scope, jobId);
  if (!job) return null;
  const filter = o.filter ?? "all";
  const [fresh, updates, waiting] = await Promise.all([
    db.productImportRow.count({ where: { jobId, content: { path: ["kind"], equals: "new" } } }),
    db.productImportRow.count({ where: { jobId, content: { path: ["kind"], equals: "update" } } }),
    db.productImportRow.count({ where: { jobId, state: "waiting" } }),
  ]);
  const count = { new: fresh, updates };
  // The columns can be matched again for as long as nothing has been imported and the file is still kept.
  const canRemap = !job.startedAt && ["ready", "stopped", "done"].includes(job.state) && (await db.productImportUpload.count({ where: { jobId } })) > 0;
  const where: Prisma.ProductImportRowWhereInput = {
    jobId,
    ...(filter === "problems" ? { state: { in: ["invalid", "failed"] } } : filter === "unchanged" ? { state: "unchanged" }
      : filter === "new" ? { content: { path: ["kind"], equals: "new" } } : filter === "updates" ? { content: { path: ["kind"], equals: "update" } } : {}),
  };
  const total = await db.productImportRow.count({ where });
  const pages = Math.max(1, Math.ceil(total / IMPORT_PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(o.page ?? 1) || 1));
  const rows = await db.productImportRow.findMany({ where, orderBy: { position: "asc" }, skip: (page - 1) * IMPORT_PAGE_SIZE, take: IMPORT_PAGE_SIZE });
  return {
    id: job.id, fileName: job.fileName, mode: job.mode as ImportMode, state: job.state, error: job.error, notes: job.notes, canRemap, mapped: job.mapping !== null, uploadedBy: job.uploadedBy, createdAt: job.createdAt.toISOString(),
    total: job.total, checked: job.checked, valid: job.valid, invalid: job.invalid, created: job.created, updated: job.updated, unchanged: job.unchanged, failed: job.failed,
    started: !!job.startedAt, toImport: job.valid, imported: job.startedAt ? Math.max(0, job.valid - waiting) : 0, waiting,
    count, filter, page, pages, shown: total,
    rows: rows.map((r) => {
      const c = r.content as unknown as Stored;
      return {
        position: r.position, row: r.firstLine, title: r.title ?? r.handle ?? `Row ${r.firstLine}`, handle: r.handle, state: r.state, productId: r.productId,
        outcome: c.outcome ?? null, fields: c.fields ?? [], notices: c.notices ?? [], messages: (Array.isArray(r.messages) ? r.messages : []) as RowMessage[],
      };
    }),
  };
}
export type LoadedImport = NonNullable<Awaited<ReturnType<typeof loadImport>>>;

/** The products that were left out or failed, as the rows they came from with an Error column, ready to fix and upload again. */
export async function errorReport(db: PrismaClient, scope: Scope, jobId: string): Promise<{ fileName: string; csv: string } | null> {
  const job = await mineJob(db, scope, jobId);
  if (!job) return null;
  const rows = await db.productImportRow.findMany({ where: { jobId, state: { in: ["invalid", "failed"] } }, orderBy: { position: "asc" } });
  const headers = job.headers.filter((h) => h.toLowerCase() !== "error");
  const keep = job.headers.map((h, i) => (h.toLowerCase() === "error" ? -1 : i)).filter((i) => i >= 0);
  const line = (cells: string[]) => cells.map((c) => csvCell(c, false)).join(",") + "\r\n";
  let csv = BOM + line([...headers, "Error"]);
  for (const r of rows) {
    const c = r.content as unknown as Stored;
    const messages = (Array.isArray(r.messages) ? r.messages : []) as RowMessage[];
    c.raw.forEach((cells, i) => {
      const mine = messages.filter((m) => m.row === c.rows[i] || (i === 0 && !c.rows.includes(m.row)));
      csv += line([...keep.map((k) => cells[k] ?? ""), mine.map((m) => (m.column ? `${m.column}: ${m.message}` : m.message)).join(" ")]);
    });
  }
  return { fileName: `${job.fileName.replace(/\.csv$/i, "")}-errors.csv`, csv };
}

/** A small file to start from: the columns that are read, and one example product with two quantity tiers. As rows of cells. */
export function templateRows(): string[][] {
  const cols = READ.filter((c) => c !== "Vendor");
  const line = (v: Partial<Record<Col, string>>) => cols.map((c) => v[c] ?? "");
  return [
    [...cols],
    line({
      Title: "Example Brass Diya, set of 4", "URL handle": "example-brass-diya-set-of-4", Description: "<p>Solid brass diyas with an antique finish. Set of 4.</p>", Type: "Diya", Tags: "Brass, Diwali", Status: "draft",
      SKU: "EX-DIYA-4", "Option1 name": "Order Quantity", "Option1 value": "5-49 units", Price: "240", "Compare-at price": "400", "Charge tax": "true", "Inventory tracker": "shopify", "Inventory quantity": "120",
      "Continue selling when out of stock": "deny", "Weight value (grams)": "300", "Weight unit for display": "g", "Requires shipping": "true",
      "Product image URL": "https://example.com/replace-with-your-picture-1.jpg", "Image position": "1", "Image alt text": "Four brass diyas", "HS code": "741999", "Country of origin": "IN",
    }),
    line({ "URL handle": "example-brass-diya-set-of-4", SKU: "EX-DIYA-4", "Option1 value": "50-99 units", Price: "220", "Compare-at price": "400", "Inventory quantity": "120", "Weight value (grams)": "300", "Product image URL": "https://example.com/replace-with-your-picture-2.jpg", "Image position": "2" }),
  ];
}
/** The template as CSV text. */
export const importTemplate = (): string => BOM + templateRows().map((r) => r.map((c) => csvCell(c, false)).join(",") + "\r\n").join("");
/** The template as an Excel workbook. */
export const importTemplateXlsx = (): Uint8Array => writeXlsx(templateRows());
