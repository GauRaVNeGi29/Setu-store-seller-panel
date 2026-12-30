/**
 * The catalogue as the recommendation engine sees it: every product with its
 * cleaned attributes, held in memory so that ranking needs no database query.
 *
 * Pure: built from plain rows. `catalogue.server.ts` reads the rows and keeps
 * the result for a few minutes.
 */
import { OTHER } from "../catalogue/normalise";
import { SELLER_SPREAD, DAY_MS, FRESH_DAYS } from "./config";

/** One product as read from the database. `attrs` are "dimension:value" strings. */
export type ProductRow = {
  id: string;
  handle: string;
  title: string;
  vendor: string;
  category: string;
  type: string;
  available: boolean;
  price: number | null;
  createdAt: Date | string | number;
  publishedAt: Date | string | number | null;
  attrs: string[];
};

/** How many different people (never bots) viewed or carted a product in the last 30 days. */
export type PopularityRow = { id: string; viewers: number; carters: number };

export type IndexedProduct = {
  id: string;
  handle: string;
  title: string;
  vendor: string;
  category: string;
  type: string;
  available: boolean;
  price: number | null;
  band: string | null;
  materials: string[];
  stones: string[];
  styles: string[];
  /** When the product went on sale (publish date, or creation date when unknown), in ms. */
  since: number;
  /** Viewers + 3 × carters. */
  views: number;
  /** Popularity from 0 to 1: within its category (with seller spreading on, adjusted for the size of the seller's catalogue). */
  popularity: number;
  /** Words of the title, type and attributes, for matching searches. */
  tokens: Set<string>;
};

export type CatalogueIndex = {
  builtAt: number;
  products: IndexedProduct[];
  available: IndexedProduct[];
  byId: Map<string, IndexedProduct>;
  /** Available products per seller. */
  sellerSize: Map<string, number>;
  /** "art-palace" → "Art Palace", for seller pages and filters. */
  sellerBySlug: Map<string, string>;
  /** Word → available products whose title, type or attributes contain it. */
  byToken: Map<string, IndexedProduct[]>;
  /** Word of a seller's name → that seller's available products. A weaker match than the title. */
  bySellerToken: Map<string, IndexedProduct[]>;
};

/** "Sameer Art & Craft" → "sameer-art-craft", the way Shopify builds a handle. */
export function slug(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const STOP_WORDS = new Set([
  "a", "an", "and", "the", "for", "with", "in", "of", "to", "by", "on", "at", "or", "from",
  "women", "woman", "men", "her", "him", "his", "your", "you", "my", "new", "set", "pack", "pcs", "piece", "pieces",
]);

/** Words of a text in the form used for matching: lower case, no accents, plurals folded ("Earrings" → "earring"). */
export function tokenise(text: string | null | undefined): string[] {
  const words = (text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const out: string[] = [];
  for (const word of words) {
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    out.push(word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
  }
  return out;
}

/** True when the words differ by at most one letter added, dropped or changed ("earings" and "earrings"). */
function nearlySame(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** How well a search word matches a catalogue word: 1 exact, less for a prefix or a typing slip, 0 for no match. */
export function wordMatch(query: string, word: string): number {
  if (query === word) return 1;
  if (query.length >= 3 && word.startsWith(query)) return 0.7;
  if (word.length >= 4 && query.startsWith(word)) return 0.7;
  if (query.length >= 5 && nearlySame(query, word)) return 0.6;
  return 0;
}

/** True when some product or seller in the catalogue goes by this word, a prefix of it, or a slip of it. */
export function knownWord(index: Pick<CatalogueIndex, "byToken" | "bySellerToken">, word: string): boolean {
  if (index.byToken.has(word) || index.bySellerToken.has(word)) return true;
  for (const token of index.byToken.keys()) if (wordMatch(word, token)) return true;
  for (const token of index.bySellerToken.keys()) if (wordMatch(word, token)) return true;
  return false;
}

const ms = (value: Date | string | number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const t = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
};

function median(values: number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function buildIndex(
  rows: ProductRow[],
  popularity: PopularityRow[] = [],
  now: number = Date.now(),
  /** Discount the popularity of sellers with large catalogues. Part of seller spreading (config). */
  sellerSpread: boolean = SELLER_SPREAD,
): CatalogueIndex {
  const views = new Map(popularity.map((p) => [p.id, Number(p.viewers) + 3 * Number(p.carters)]));

  const products: IndexedProduct[] = rows.map((row) => {
    const pick = (dimension: string) =>
      row.attrs.filter((a) => a.startsWith(`${dimension}:`)).map((a) => a.slice(dimension.length + 1));
    const materials = pick("material");
    const stones = pick("stone");
    const styles = pick("style");
    return {
      id: String(row.id),
      handle: row.handle,
      title: row.title,
      vendor: row.vendor,
      category: row.category,
      type: row.type,
      available: row.available,
      price: row.price === null || row.price === undefined ? null : Number(row.price),
      band: pick("price_band")[0] ?? null,
      materials,
      stones,
      styles,
      since: ms(row.publishedAt) ?? ms(row.createdAt) ?? 0,
      views: views.get(String(row.id)) ?? 0,
      popularity: 0,
      tokens: new Set(tokenise([row.title, row.type === OTHER ? "" : row.type, ...materials, ...stones, ...styles].join(" "))),
    };
  });

  const available = products.filter((p) => p.available);
  const sellerSize = new Map<string, number>();
  for (const p of available) sellerSize.set(p.vendor, (sellerSize.get(p.vendor) ?? 0) + 1);

  // Popularity: views within the category. With seller spreading on, discounted
  // for sellers with large catalogues so that they do not lead every list by sheer volume.
  const typical = median([...sellerSize.values()]);
  const best = new Map<string, number>();
  const adjusted = new Map<string, number>();
  for (const p of available) {
    if (!p.views) continue;
    const sizeFactor = sellerSpread ? Math.min(1.5, Math.max(0.5, Math.sqrt(typical / (sellerSize.get(p.vendor) ?? 1)))) : 1;
    const value = p.views * sizeFactor;
    adjusted.set(p.id, value);
    best.set(p.category, Math.max(best.get(p.category) ?? 0, value));
  }
  for (const p of available) {
    const top = best.get(p.category) ?? 0;
    p.popularity = top > 0 ? (adjusted.get(p.id) ?? 0) / top : 0;
  }

  const sellerBySlug = new Map<string, string>();
  for (const p of products) if (p.vendor) sellerBySlug.set(slug(p.vendor), p.vendor);

  const byToken = new Map<string, IndexedProduct[]>();
  const bySellerToken = new Map<string, IndexedProduct[]>();
  const file = (map: Map<string, IndexedProduct[]>, token: string, p: IndexedProduct) => {
    const list = map.get(token);
    if (list) list.push(p);
    else map.set(token, [p]);
  };
  for (const p of available) {
    for (const token of p.tokens) file(byToken, token, p);
    for (const token of new Set(tokenise(p.vendor))) file(bySellerToken, token, p);
  }

  return { builtAt: now, products, available, byId: new Map(products.map((p) => [p.id, p])), sellerSize, sellerBySlug, byToken, bySellerToken };
}

/** 1 on the day a product goes on sale, falling to 0 after 30 days. */
export function freshness(product: IndexedProduct, now: number): number {
  if (!product.since) return 0;
  const days = (now - product.since) / DAY_MS;
  return days < 0 ? 1 : Math.max(0, 1 - days / FRESH_DAYS);
}

/** A steady pseudo-random number from 0 to 1 for a text: the same text always gives the same number. */
export function hash01(text: string): number {
  return mixed(stirred(0x811c9dc5, text));
}

/** `hash01` for many texts that begin the same way: hashAfter("a|")("b") is hash01("a|b"), without reading "a|" each time. */
export function hashAfter(start: string): (rest: string) => number {
  const begun = stirred(0x811c9dc5, start);
  return (rest) => mixed(stirred(begun, rest));
}

function stirred(h: number, text: string): number {
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h;
}

/** Final mixing, so that texts differing in one character land far apart. */
function mixed(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
