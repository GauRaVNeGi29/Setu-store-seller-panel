import type { ContentOption, ProductContent } from "./rules";

/**
 * The product form's own shape: what the browser holds while a vendor edits,
 * and what it posts. Every value is text, as typed. Safe to import in the
 * browser; the checks and the mapping to a Shopify product are in
 * vendor.server.ts.
 */

export const TIER_OPTION = "Order Quantity";
export const DEFAULT_TIERS = ["5-49 units", "50-99 units", "100+ units"];
export const WEIGHT_UNITS = [
  { value: "GRAMS", label: "g" }, { value: "KILOGRAMS", label: "kg" }, { value: "OUNCES", label: "oz" }, { value: "POUNDS", label: "lb" },
] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number]["value"];

export type FormMedia = {
  /** Shopify's id once the picture is saved on the product. */
  id: string | null;
  /** For a new picture: where Shopify holds the upload. For a video: its YouTube or Vimeo address. */
  url: string;
  /** Proof that this server issued the upload to this vendor. */
  ticket: string | null;
  /** What to show in the form (a saved picture's address; a new one is previewed from the file itself). */
  preview: string | null;
  alt: string;
  kind: "IMAGE" | "EXTERNAL_VIDEO" | "VIDEO" | "MODEL_3D";
};

export type FormVariant = {
  id: string | null;
  options: string[];
  price: string;
  compareAtPrice: string;
  cost: string;
  sku: string;
  barcode: string;
  quantity: string;
  /** The stock figure the form opened with. Stock is written only when the vendor changed it. */
  quantityWas: string;
  weight: string;
  mediaId: string | null;
};

export type ProductForm = {
  title: string;
  descriptionHtml: string;
  /** False while the editor is untouched: the description in the store is then left exactly as it is. */
  descriptionTouched: boolean;
  productType: string;
  categoryId: string | null;
  categoryName: string | null;
  tags: string[];
  handle: string;
  seoTitle: string;
  seoDescription: string;
  options: ContentOption[];
  media: FormMedia[];
  variants: FormVariant[];
  // One answer for the whole product
  tracked: boolean;
  continueSelling: boolean;
  requiresShipping: boolean;
  taxable: boolean;
  weightUnit: WeightUnit;
  countryOfOrigin: string;
  hsCode: string;
};

const blankVariant = (options: string[] = []): FormVariant => ({ id: null, options, price: "", compareAtPrice: "", cost: "", sku: "", barcode: "", quantity: "0", quantityWas: "", weight: "", mediaId: null });

export const blankForm = (): ProductForm => ({
  title: "", descriptionHtml: "", descriptionTouched: false, productType: "", categoryId: null, categoryName: null, tags: [], handle: "", seoTitle: "", seoDescription: "",
  options: [], media: [], variants: [blankVariant()],
  tracked: true, continueSelling: false, requiresShipping: true, taxable: true, weightUnit: "GRAMS", countryOfOrigin: "IN", hsCode: "",
});

const text = (v: string | number | null | undefined) => (v === null || v === undefined ? "" : String(v));

/** A product read from Shopify, as the form shows it. `description` is the cleaned description, for the editor. */
export function formFromContent(c: ProductContent, description: string): ProductForm {
  const first = c.variants[0];
  return {
    title: c.title, descriptionHtml: description, descriptionTouched: false, productType: c.productType, categoryId: c.categoryId, categoryName: c.categoryName ?? null,
    tags: c.tags, handle: c.handle ?? "", seoTitle: c.seoTitle ?? "", seoDescription: c.seoDescription ?? "",
    options: c.options.map((o) => ({ name: o.name, values: [...o.values] })),
    media: c.media.map((m) => ({ id: m.id ?? null, url: m.url ?? "", ticket: null, preview: m.url ?? null, alt: m.alt ?? "", kind: m.kind ?? "IMAGE" })),
    variants: c.variants.map((v) => ({
      id: v.id ?? null, options: [...v.options], price: v.price, compareAtPrice: text(v.compareAtPrice), cost: text(v.cost), sku: text(v.sku), barcode: text(v.barcode),
      quantity: text(v.quantity), quantityWas: text(v.quantity), weight: text(v.weight), mediaId: v.mediaId ?? null,
    })),
    tracked: first?.tracked ?? true, continueSelling: first?.inventoryPolicy === "CONTINUE", requiresShipping: first?.requiresShipping ?? true, taxable: first?.taxable ?? true,
    weightUnit: first?.weightUnit ?? "GRAMS", countryOfOrigin: first?.countryOfOrigin ?? "", hsCode: first?.hsCode ?? "",
  };
}

export const variantKey = (options: string[]) => options.join("\u0001");

/**
 * The variants a set of options makes: every combination, in option order.
 * A combination that already has a variant keeps it (id, prices, stock); a
 * new one starts from the first variant's price so tiers are quick to fill.
 */
export function variantsFor(options: ContentOption[], existing: FormVariant[]): FormVariant[] {
  const usable = options.filter((o) => o.values.length > 0);
  if (usable.length === 0) return [existing.find((v) => v.options.length === 0) ?? { ...blankVariant(), ...(existing[0] ? { price: existing[0].price, compareAtPrice: existing[0].compareAtPrice, sku: existing[0].sku, weight: existing[0].weight } : {}) }];
  let combos: string[][] = [[]];
  for (const o of usable) combos = combos.flatMap((c) => o.values.map((v) => [...c, v]));
  const byKey = new Map(existing.map((v) => [variantKey(v.options), v]));
  const seed = existing[0];
  const reused = new Set<FormVariant>();
  return combos.map((c) => {
    const same = byKey.get(variantKey(c));
    if (same) return same;
    // An option was added: the variant that covered this combination before carries its details over,
    // and the first combination made from it stays the same variant in Shopify.
    const parent = existing.find((v) => v.options.length < c.length && v.options.every((x) => c.includes(x)));
    if (parent) {
      const first = !reused.has(parent);
      reused.add(parent);
      return { ...parent, options: c, id: first ? parent.id : null, quantity: first ? parent.quantity : "0", quantityWas: first ? parent.quantityWas : "" };
    }
    return { ...blankVariant(c), ...(seed ? { price: seed.price, compareAtPrice: seed.compareAtPrice, sku: seed.sku, weight: seed.weight } : {}) };
  });
}

export const countVariants = (options: ContentOption[]) => options.filter((o) => o.values.length > 0).reduce((n, o) => n * o.values.length, 1);
