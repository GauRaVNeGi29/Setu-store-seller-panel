import { createHash } from "node:crypto";
import { type ContentVariant, type ProductContent } from "./rules";

/**
 * Comparing two versions of a product: the fingerprint that says whether a
 * product's content is the content the team approved, and the list of what
 * changed, in words. Title, prices and stock are "review free" (rules.ts,
 * REVIEW_FREE): changing them never changes the fingerprint.
 */

const clean = (s: string | null | undefined) => (s ?? "").trim();
const money = (s: string | null | undefined) => (clean(s) === "" ? "" : Number(s).toFixed(2));

/** The part of a product that needs review, in a fixed order, so equal content gives equal text. */
function reviewedPart(c: ProductContent) {
  return {
    descriptionHtml: clean(c.descriptionHtml),
    productType: clean(c.productType),
    categoryId: c.categoryId ?? "",
    tags: [...new Set(c.tags.map((t) => t.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    handle: clean(c.handle),
    seoTitle: clean(c.seoTitle),
    seoDescription: clean(c.seoDescription),
    options: c.options.map((o) => ({ name: o.name.trim(), values: o.values.map((v) => v.trim()) })),
    // A picture is the same picture by its Shopify id; one not yet uploaded, by its address.
    media: c.media.map((m) => ({ ref: m.id ?? m.url ?? "", alt: clean(m.alt) })),
    variants: c.variants.map((v) => ({
      options: v.options.map((o) => o.trim()),
      sku: clean(v.sku),
      barcode: clean(v.barcode),
      cost: money(v.cost),
      taxable: v.taxable ?? true,
      inventoryPolicy: v.inventoryPolicy ?? "DENY",
      tracked: v.tracked ?? true,
      requiresShipping: v.requiresShipping ?? true,
      weight: v.weight ?? 0,
      weightUnit: v.weightUnit ?? "GRAMS",
      countryOfOrigin: clean(v.countryOfOrigin),
      hsCode: clean(v.hsCode),
      media: v.mediaId ?? "",
    })),
    metafields: [...c.metafields]
      .map((m) => ({ k: `${m.namespace}.${m.key}`, type: m.type, value: m.value }))
      .sort((a, b) => a.k.localeCompare(b.k)),
  };
}

/**
 * A short code that changes when, and only when, something that needs review
 * changes. Title, prices and stock are left out, so changing them keeps a
 * product "approved".
 */
export function fingerprint(c: ProductContent): string {
  return createHash("sha256").update(JSON.stringify(reviewedPart(c))).digest("hex").slice(0, 32);
}

export type FieldChange = { field: string; from: string; to: string; reviewFree: boolean };

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const variantName = (v: { options: string[] }) => v.options.join(" / ") || "Default";

/**
 * What differs between two versions of a product, in words the team and the
 * vendor can read ("Description", "Price of 50-99 units / Red"). `reviewFree`
 * marks the changes that don't need approval.
 */
export function changedFields(before: ProductContent, after: ProductContent): FieldChange[] {
  const out: FieldChange[] = [];
  const add = (field: string, from: unknown, to: unknown, reviewFree = false) => {
    if (show(from) !== show(to)) out.push({ field, from: show(from), to: show(to), reviewFree });
  };
  add("Title", clean(before.title), clean(after.title), true);

  const a = reviewedPart(before), b = reviewedPart(after);
  add("Description", a.descriptionHtml, b.descriptionHtml);
  add("Product type", a.productType, b.productType);
  add("Category", a.categoryId, b.categoryId);
  add("Tags", a.tags.join(", "), b.tags.join(", "));
  add("URL handle", a.handle, b.handle);
  add("Search title", a.seoTitle, b.seoTitle);
  add("Search description", a.seoDescription, b.seoDescription);
  add("Options", a.options.map((o) => `${o.name}: ${o.values.join(", ")}`).join("; "), b.options.map((o) => `${o.name}: ${o.values.join(", ")}`).join("; "));
  add("Pictures and video", a.media.map((m) => `${m.ref}|${m.alt}`).join(", "), b.media.map((m) => `${m.ref}|${m.alt}`).join(", "));
  add("Extra fields", a.metafields.map((m) => `${m.k}=${m.value}`).join("; "), b.metafields.map((m) => `${m.k}=${m.value}`).join("; "));

  // Variants are matched by id, else by their option values.
  const key = (v: ContentVariant) => v.id ?? `opt:${v.options.map((o) => o.trim()).join("|")}`;
  const old = new Map(before.variants.map((v, i) => [key(v), { v, r: a.variants[i] }]));
  const seen = new Set<string>();
  after.variants.forEach((v, i) => {
    const k = key(v), was = old.get(k) ?? old.get(`opt:${v.options.map((o) => o.trim()).join("|")}`);
    const name = variantName(v);
    if (!was) { out.push({ field: `Variant ${name}`, from: "", to: "added", reviewFree: false }); return; }
    seen.add(key(was.v));
    add(`Price of ${name}`, money(was.v.price), money(v.price), true);
    add(`Compare-at price of ${name}`, money(was.v.compareAtPrice), money(v.compareAtPrice), true);
    add(`Stock of ${name}`, was.v.quantity ?? "", v.quantity ?? "", true);
    const { options: _o1, ...x } = was.r, { options: _o2, ...y } = b.variants[i];
    void _o1; void _o2;
    for (const f of Object.keys(x) as (keyof typeof x)[]) add(`${VARIANT_FIELD[f]} of ${name}`, x[f], y[f]);
    add(`Option values of ${name}`, was.r.options.join(" / "), b.variants[i].options.join(" / "));
  });
  for (const v of before.variants) if (!seen.has(key(v))) out.push({ field: `Variant ${variantName(v)}`, from: "removed", to: "", reviewFree: false });
  return out;
}

const VARIANT_FIELD = {
  sku: "SKU", barcode: "Barcode", cost: "Cost", taxable: "Charge tax", inventoryPolicy: "Selling when out of stock", tracked: "Track quantity",
  requiresShipping: "Physical product", weight: "Weight", weightUnit: "Weight unit", countryOfOrigin: "Country of origin", hsCode: "HS code", media: "Picture",
} as const;

/** True when the change between two versions includes something the team must review. */
export const needsReview = (before: ProductContent, after: ProductContent) => fingerprint(before) !== fingerprint(after);

/**
 * Whether a product's content is the content the team approved. A product
 * that was live before the panel managed it has no fingerprint yet: it counts
 * as approved until a reviewed change is made.
 */
export function contentApproved(p: { everApproved: boolean; approvedFingerprint: string | null }, current: ProductContent | null): boolean {
  if (!p.everApproved) return false;
  if (!p.approvedFingerprint) return true;
  return current ? fingerprint(current) === p.approvedFingerprint : false;
}
