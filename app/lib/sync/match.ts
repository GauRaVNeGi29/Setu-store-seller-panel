/**
 * Pairing a vendor's variants with Setu Store's, best evidence first:
 *
 *   1. the same SKU (case-insensitive)        → sure
 *   2. the same barcode                       → sure
 *   3. similar product title + same options   → a proposal a person approves
 *
 * Pure functions, no database: the caller feeds both catalogues and stores
 * the result. One-to-one always — a variant pairs with at most one partner.
 */

export type CatalogVariant = {
  variantId: bigint;
  inventoryItemId: bigint;
  sku: string | null;
  barcode: string | null;
  productTitle: string;
  variantTitle: string; // "Ocean", "16 inch", "Default Title"
  options: string[]; // selected option values, in option order
  /** Available to sell, summed across the store's locations. Null when not tracked. */
  available: number | null;
};

export type Match = {
  vendor: CatalogVariant;
  setu: CatalogVariant;
  method: "sku" | "barcode" | "fuzzy";
  confidence: number; // 0–100
};

export type MatchResult = {
  matches: Match[];
  unmatchedVendor: CatalogVariant[];
  unmatchedSetu: CatalogVariant[];
};

/** How alike two titles must be before a fuzzy pair is even proposed. */
export const FUZZY_FLOOR = 50;

// --- normalisation ---------------------------------------------------------

/** Tokens that describe purity or plating fineness, not identity: "18k Gold" = "Gold". */
const NOISE_TOKEN = /^(?:\d+k|\d+kt|925|999|sterling)$/;

const singular = (t: string) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t);

/** Lower-case words, punctuation gone, plurals folded, purity markers dropped. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean)
    .filter((t) => !NOISE_TOKEN.test(t))
    .map(singular);
}

export const normalise = (text: string) => tokens(text).join(" ");

const cleanSku = (sku: string | null) => (sku ?? "").trim().toLowerCase();
const cleanBarcode = (b: string | null) => (b ?? "").trim();

/** Søren–Dice over token sets, as a 0–100 score. */
export function titleScore(a: string, b: string): number {
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (!ta.size || !tb.size) return 0;
  let both = 0;
  for (const t of ta) if (tb.has(t)) both += 1;
  return Math.round((200 * both) / (ta.size + tb.size));
}

/** The same options, in any order, after normalisation. "Default Title" counts as no option. */
export function sameOptions(a: CatalogVariant, b: CatalogVariant): boolean {
  const clean = (v: CatalogVariant) =>
    v.options
      .filter((o) => o.toLowerCase() !== "default title")
      .map(normalise)
      .sort();
  const ca = clean(a);
  const cb = clean(b);
  return ca.length === cb.length && ca.every((v, i) => v === cb[i]);
}

// --- matching --------------------------------------------------------------

/** Pair by one exact key. Keys that appear more than once on a side are ambiguous and skipped. */
function exactPass(
  vendor: CatalogVariant[],
  setu: CatalogVariant[],
  key: (v: CatalogVariant) => string,
  method: "sku" | "barcode",
  out: Match[],
) {
  const uniqueBy = (list: CatalogVariant[]) => {
    const seen = new Map<string, CatalogVariant | null>();
    for (const v of list) {
      const k = key(v);
      if (!k) continue;
      seen.set(k, seen.has(k) ? null : v); // null = duplicated key, unusable
    }
    return seen;
  };
  const vs = uniqueBy(vendor);
  const ss = uniqueBy(setu);
  for (const [k, v] of vs) {
    const s = v && ss.get(k);
    if (v && s) out.push({ vendor: v, setu: s, method, confidence: 100 });
  }
}

/**
 * Fuzzy pass over whatever the exact passes left: same options, best title
 * score first, one-to-one, nothing below FUZZY_FLOOR.
 */
function fuzzyPass(vendor: CatalogVariant[], setu: CatalogVariant[], out: Match[]) {
  const pairs: { v: CatalogVariant; s: CatalogVariant; score: number }[] = [];
  for (const v of vendor) {
    for (const s of setu) {
      if (!sameOptions(v, s)) continue;
      const score = titleScore(v.productTitle, s.productTitle);
      if (score >= FUZZY_FLOOR) pairs.push({ v, s, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedV = new Set<bigint>();
  const usedS = new Set<bigint>();
  for (const { v, s, score } of pairs) {
    if (usedV.has(v.variantId) || usedS.has(s.variantId)) continue;
    usedV.add(v.variantId);
    usedS.add(s.variantId);
    out.push({ vendor: v, setu: s, method: "fuzzy", confidence: score });
  }
}

export function matchCatalogs(vendor: CatalogVariant[], setu: CatalogVariant[]): MatchResult {
  const matches: Match[] = [];

  exactPass(vendor, setu, (v) => cleanSku(v.sku), "sku", matches);
  let doneV = new Set(matches.map((m) => m.vendor.variantId));
  let doneS = new Set(matches.map((m) => m.setu.variantId));

  exactPass(
    vendor.filter((v) => !doneV.has(v.variantId)),
    setu.filter((s) => !doneS.has(s.variantId)),
    (v) => cleanBarcode(v.barcode),
    "barcode",
    matches,
  );
  doneV = new Set(matches.map((m) => m.vendor.variantId));
  doneS = new Set(matches.map((m) => m.setu.variantId));

  fuzzyPass(
    vendor.filter((v) => !doneV.has(v.variantId)),
    setu.filter((s) => !doneS.has(s.variantId)),
    matches,
  );
  doneV = new Set(matches.map((m) => m.vendor.variantId));
  doneS = new Set(matches.map((m) => m.setu.variantId));

  return {
    matches,
    unmatchedVendor: vendor.filter((v) => !doneV.has(v.variantId)),
    unmatchedSetu: setu.filter((s) => !doneS.has(s.variantId)),
  };
}

/** "Druzy Agate Ring – Ocean" (no suffix for the default variant). */
export const displayTitle = (v: CatalogVariant) =>
  v.variantTitle && v.variantTitle.toLowerCase() !== "default title" ? `${v.productTitle} – ${v.variantTitle}` : v.productTitle;
