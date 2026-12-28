/**
 * Picks the products to recommend.
 *
 * Given the catalogue, one visitor's profile and where they are in the store,
 * returns named lists ("sections"), each already in display order and each
 * obeying the marketplace rules from the proposal:
 *
 *  - at most 2 products of one seller in the first 8 places, and at most 30% of a list
 *  - personal picks take n / (n + 5) of a list; the rest is popular and new products
 *  - at least 2 of every 10 places go to categories or sellers the visitor has not touched
 *  - no type, material, stone or style fills more than 60% of a personalised list
 *  - nothing that is in the cart, was bought, was just removed or was ignored three times
 *
 * Pure: no database, no clock of its own, no randomness. The same inputs give
 * the same lists, so every rule can be tested.
 */
import { describeText, OTHER } from "../catalogue/normalise";
import { freshness, hash01, tokenise, wordMatch, type CatalogueIndex, type IndexedProduct } from "./catalogue";
import {
  ATTRIBUTE_MAX_SHARE,
  CAROUSEL_SIZE,
  DAY_MS,
  EXPLORATION_SHARE,
  FIRST_VISIT_HEADING,
  MAX_CAROUSEL_SIZE,
  MIN_LIST_SIZE,
  MIN_POSITIVE_INTERACTIONS,
  SCORE_WEIGHTS,
  SEARCH_QUERIES,
  SELLER_FIRST_SLOTS,
  SELLER_MAX_IN_FIRST_SLOTS,
  SELLER_MAX_SHARE,
  SELLER_SPREAD,
  SIMILAR_SEEDS,
} from "./config";
import { attributesOfText, type Dim, type Profile } from "./profile";

export const PLACEMENTS = ["home", "product", "collection", "cart", "search"] as const;
export type Placement = (typeof PLACEMENTS)[number];

export const SECTION_KEYS = ["for_you", "similar", "complementary", "more_from_seller", "sellers", "new", "popular", "search", "again"] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

/** Why a product is in a list. Logged with every answer. */
export type Source = "personal" | "explore" | "popular" | "new" | "similar" | "complement" | "seller" | "search" | "curated" | "ordered" | "carted";

/** What the team set by hand for visitors we know too little about (the First-time visitors page). */
export type FirstVisit = {
  /** Heading of their main row. Empty: "Popular and new". */
  heading: string | null;
  /** Products shown first, in this order. */
  productIds: string[];
  /** Fill the places after them automatically. */
  fill: boolean;
};

export type Reco = {
  id: string;
  handle: string;
  title: string;
  vendor: string;
  type: string;
  source: Source;
  score: number;
  /** One line for the team's preview page. */
  reason: string;
};
export type Section = {
  key: SectionKey;
  title: string;
  /**
   * The same heading with the place for the customer's first name marked
   * "{name}", when the team's heading for logged-in customers asks for it.
   * Only the storefront can fill it in (Shopify knows the name, this app never
   * sees it); `title` is the version without a name.
   */
  titleWithName?: string;
  items: Reco[];
  /**
   * True when too few sellers had anything for this list (the candles of a
   * shop where one seller makes nearly all of them): rather than show nothing,
   * the rules were loosened just far enough to reach four products.
   */
  toppedUp?: boolean;
};

export type Context = {
  placement: Placement;
  now: number;
  /** The product being looked at (product page). */
  productId?: string | null;
  /** The collection being looked at (collection page). */
  collectionTitle?: string | null;
  /** What is in the cart, when the storefront tells us. Otherwise our own record is used. */
  cartIds?: string[] | null;
  /** Products already on the page. */
  exclude?: string[];
  /** Shown three times without a click. */
  ignored?: string[];
  /** Ask for these lists instead of the usual ones for the placement. */
  sections?: SectionKey[];
  limit?: number;
  /** Visitor id. Lists rotate from day to day and differ between visitors, so every seller gets seen. */
  seed?: string | null;
  firstVisit?: FirstVisit | null;
  /** Spread the places across sellers. Default: the setting in config (off). */
  sellerSpread?: boolean;
  /** The team's heading for the main row of a logged-in customer. Only set when the customer is logged in. */
  loggedInHeading?: string | null;
};

export type Result = { sections: Section[]; share: number; n: number };

/** The lists each kind of page shows, in order. A later list never repeats a product of an earlier one. */
export const DEFAULT_SECTIONS: Record<Placement, SectionKey[]> = {
  home: ["for_you", "similar", "sellers", "new"],
  product: ["similar", "complementary", "more_from_seller"],
  collection: ["popular", "similar"],
  cart: ["complementary", "for_you", "sellers"],
  search: ["search", "for_you"],
};

/** What goes with what: a buyer of earrings is shown necklaces, sets and bracelets. */
const PAIRS: Record<string, [string, number][]> = {
  Earrings: [["Necklaces & Pendants", 1], ["Jewellery Sets", 0.8], ["Bracelets", 0.7], ["Rings", 0.6]],
  "Necklaces & Pendants": [["Earrings", 1], ["Bracelets", 0.8], ["Jewellery Sets", 0.7], ["Rings", 0.6]],
  Rings: [["Bracelets", 1], ["Earrings", 0.8], ["Necklaces & Pendants", 0.7]],
  Bracelets: [["Rings", 1], ["Anklets", 0.8], ["Necklaces & Pendants", 0.7], ["Earrings", 0.7]],
  Anklets: [["Bracelets", 1], ["Rings", 0.7], ["Earrings", 0.6]],
  "Nose Rings": [["Earrings", 1], ["Rings", 0.7]],
  Brooches: [["Earrings", 1], ["Necklaces & Pendants", 0.8]],
  "Jewellery Sets": [["Earrings", 1], ["Bracelets", 0.9], ["Rings", 0.8]],
  "Charms & Beads": [["Necklaces & Pendants", 1], ["Bracelets", 0.9]],
  Candles: [["Home Decor", 1], ["Gift Sets", 0.8], ["Kitchen & Dining", 0.6]],
  "Home Decor": [["Candles", 1], ["Kitchen & Dining", 0.8], ["Gift Sets", 0.6]],
  "Kitchen & Dining": [["Home Decor", 1], ["Candles", 0.7], ["Gift Sets", 0.6]],
  "Tote Bags": [["Bags", 1], ["Accessories", 0.8], ["Journals & Notebooks", 0.6]],
  Bags: [["Tote Bags", 1], ["Accessories", 0.8]],
  Accessories: [["Bags", 1], ["Tote Bags", 0.9]],
  "Journals & Notebooks": [["Desk Accessories", 1], ["Gift Sets", 0.7], ["Tote Bags", 0.5]],
  "Desk Accessories": [["Journals & Notebooks", 1], ["Gift Sets", 0.7]],
  "Toys & Games": [["Gift Sets", 1], ["Home Decor", 0.6]],
  "Personal Care": [["Gift Sets", 1], ["Candles", 0.7], ["Kitchen & Dining", 0.5]],
  "Gift Sets": [["Candles", 1], ["Journals & Notebooks", 0.8], ["Personal Care", 0.8]],
};

type Cand = { p: IndexedProduct; score: number; source: Source; reason: string };

const short = (title: string) => (title.length > 48 ? `${title.slice(0, 45).trimEnd()}…` : title);

/** Share of the smaller list that is also in the other: 1 when one contains the other, 0 when either is empty. */
function overlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let shared = 0;
  for (const value of a) if (b.includes(value)) shared++;
  return shared / Math.min(a.length, b.length);
}

/**
 * How alike two products are, from 0 to 1, by their cleaned attributes.
 * The type counts for half: someone looking at a ring is shown rings before
 * earrings of the same metal.
 */
export function similarity(a: IndexedProduct, b: IndexedProduct): number {
  let s = 0;
  if (a.type !== OTHER && a.type === b.type) s += 0.5;
  else if (a.category !== OTHER && a.category === b.category) s += 0.12;
  s += 0.18 * overlap(a.materials, b.materials);
  s += 0.16 * overlap(a.stones, b.stones);
  s += 0.1 * overlap(a.styles, b.styles);
  if (a.band && a.band === b.band) s += 0.06;
  return s;
}

/** Below this, two products have too little in common to call them similar: the same category and price band is not enough. */
const SIMILAR_ENOUGH = 0.25;

/** The values the 60% rule counts. */
function cappedValues(p: IndexedProduct): string[] {
  const out: string[] = [];
  if (p.type !== OTHER) out.push(`type:${p.type}`);
  for (const v of p.materials) out.push(`material:${v}`);
  for (const v of p.stones) out.push(`stone:${v}`);
  for (const v of p.styles) out.push(`style:${v}`);
  return out;
}

/**
 * Fills one list place by place, taking the best candidate that keeps the
 * rules. The rules come before a full list: when they leave places empty
 * (few sellers have what is asked for), the list stays short. Only a list too
 * short to show at all is topped up, loosening one rule at a time: the 60%
 * rule first, then the 30% rule, and the first-8 rule last.
 */
class Picker {
  readonly items: Cand[] = [];
  /** A rule had to be loosened to reach the smallest list worth showing. */
  toppedUp = false;
  private readonly used: Set<string>;
  private readonly sellers = new Map<string, number>();
  private readonly values = new Map<string, number>();
  private readonly sellerCap: number;
  private readonly valueCap: number;

  constructor(
    private readonly size: number,
    /** `attributes`: "all" applies the 60% rule to type, material, stone and style; "type" to the type only. */
    private readonly rules: { seller: boolean; attributes: "all" | "type" | false },
    blocked: Iterable<string>,
  ) {
    this.used = new Set(blocked);
    this.sellerCap = sellerLimit(size);
    this.valueCap = Math.max(1, Math.floor(ATTRIBUTE_MAX_SHARE * size));
  }

  get full(): boolean {
    return this.items.length >= this.size;
  }

  private fits(c: Cand, level: number): boolean {
    if (this.used.has(c.p.id)) return false;
    if (this.rules.seller && level < 3) {
      const count = this.sellers.get(c.p.vendor) ?? 0;
      if (this.items.length < SELLER_FIRST_SLOTS && count >= SELLER_MAX_IN_FIRST_SLOTS) return false;
      if (level < 2 && count >= this.sellerCap) return false;
    }
    if (this.rules.attributes && level < 1) {
      for (const value of this.capped(c.p)) if ((this.values.get(value) ?? 0) >= this.valueCap) return false;
    }
    return true;
  }

  private capped(p: IndexedProduct): string[] {
    const values = cappedValues(p);
    return this.rules.attributes === "type" ? values.filter((value) => value.startsWith("type:")) : values;
  }

  private add(c: Cand): void {
    this.items.push(c);
    this.used.add(c.p.id);
    this.sellers.set(c.p.vendor, (this.sellers.get(c.p.vendor) ?? 0) + 1);
    for (const value of this.capped(c.p)) this.values.set(value, (this.values.get(value) ?? 0) + 1);
  }

  /** Takes the first candidate of `stream` that fits. False when none does. */
  take(stream: Cand[], level = 0): boolean {
    if (this.full) return false;
    for (const c of stream) {
      if (!this.fits(c, level)) continue;
      this.add(c);
      if (level > 0) this.toppedUp = true;
      return true;
    }
    return false;
  }

  /**
   * Puts a product the team picked by hand in the next place. The rules do
   * not judge the team's choice, but it counts towards them for what follows.
   */
  place(c: Cand): boolean {
    if (this.full || this.used.has(c.p.id)) return false;
    this.add(c);
    return true;
  }

  finish(...streams: Cand[][]): Cand[] {
    for (const stream of streams) while (this.take(stream));
    for (const level of [1, 2, 3]) {
      for (const stream of streams) while (this.items.length < Math.min(MIN_LIST_SIZE, this.size) && this.take(stream, level));
    }
    return this.items;
  }
}

/** Everything about one request that the list builders share. */
type State = {
  index: CatalogueIndex;
  profile: Profile;
  ctx: Context;
  size: number;
  /** Seller spreading is on: limits per seller, sellers taking turns. */
  spread: boolean;
  seed: string;
  /** Never shown: in the cart, bought, just removed, ignored, already on the page, the product being viewed. */
  hard: Set<string>;
  viewed: Set<string>;
  /** Already placed in an earlier list of this answer. */
  placed: Set<string>;
  aff: (dim: Dim, value: string | null) => number;
  best: (dim: Dim, values: string[]) => number;
  known: Record<"material" | "stone" | "style", boolean>;
};

function personalScore(S: State, p: IndexedProduct): { score: number; affinity: number; matches: string[] } {
  const type = S.aff("type", p.type);
  const category = S.aff("category", p.category);
  const categoryType = 0.4 * category + 0.6 * type;

  const material = S.best("material", p.materials);
  const stone = S.best("stone", p.stones);
  const style = S.best("style", p.styles);
  // Averaged over the dimensions this visitor has shown any taste in, so that
  // someone with no interest in stones is not marked down for it.
  const tastes = Number(S.known.material) + Number(S.known.stone) + Number(S.known.style);
  const materialStyle = tastes ? (material + stone + style) / tastes : 0;

  const seller = S.aff("seller", p.vendor);
  const band = S.aff("price_band", p.band);

  // A matching price band alone says too little to call a product a personal pick.
  const core = SCORE_WEIGHTS.categoryType * categoryType + SCORE_WEIGHTS.materialStyle * materialStyle + SCORE_WEIGHTS.seller * seller;
  const affinity = core > 0 ? core + SCORE_WEIGHTS.priceBand * band : 0;
  const score = affinity + SCORE_WEIGHTS.popularity * p.popularity + SCORE_WEIGHTS.freshness * freshness(p, S.ctx.now);

  const strongest = (dim: Dim, values: string[]) => values.find((v) => S.aff(dim, v) > 0 && S.aff(dim, v) === S.best(dim, values));
  const matches = (
    [
      [type * 0.6, type > 0 ? p.type : null],
      [category * 0.4, type === 0 && category > 0 ? p.category : null],
      [material * 0.5, strongest("material", p.materials)],
      [stone * 0.5, strongest("stone", p.stones)],
      [style * 0.4, strongest("style", p.styles)],
      [seller * 0.45, seller > 0 ? p.vendor : null],
    ] as [number, string | null | undefined][]
  )
    .filter((m): m is [number, string] => Boolean(m[1]) && m[0] > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 3)
    .map((m) => m[1]);

  return { score, affinity, matches };
}

/** Products ranked for this visitor, best first. Only those that match something in the profile. */
function personalStream(S: State, pool: IndexedProduct[], source: Source = "personal"): Cand[] {
  const out: Cand[] = [];
  for (const p of pool) {
    const { score, affinity, matches } = personalScore(S, p);
    if (affinity <= 0) continue;
    // Seen before: still eligible, but new products come first.
    const seen = S.viewed.has(p.id);
    out.push({ p, score: seen ? score * 0.3 : score, source, reason: `${seen ? "Viewed before. " : ""}Matches: ${matches.join(", ")}` });
  }
  return out.sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
}

/**
 * Products for the non-personal part of a list: popular and new ones, best
 * first. Products that are equally good change places from day to day and
 * from visitor to visitor (the seed), so the same few are not shown to everyone.
 *
 * With seller spreading on, the sellers take turns, so that the first places
 * hold as many different sellers as possible.
 */
function discoveryStream(S: State, pool: IndexedProduct[], untouchedFirst: boolean): Cand[] {
  const { now } = S.ctx;
  const values = new Map<string, number>();
  const value = (p: IndexedProduct) => {
    let v = values.get(p.id);
    if (v === undefined) values.set(p.id, (v = 0.55 * p.popularity + 0.25 * freshness(p, now) + 0.2 * hash01(`${S.seed}|${p.id}`)));
    return v;
  };
  const touchedSeller = (p: IndexedProduct) => S.profile.scores.seller.has(p.vendor);
  const touchedCategory = (p: IndexedProduct) => S.profile.scores.category.has(p.category);
  const hasProfile = S.profile.scores.category.size + S.profile.scores.seller.size > 0;

  // "Something different" for exploration: a category the visitor has not touched and,
  // with seller spreading on, also a seller they have not touched.
  const familiar = (p: IndexedProduct) => touchedCategory(p) && (!S.spread || touchedSeller(p));

  const describe = (p: IndexedProduct): Pick<Cand, "source" | "reason"> => {
    if (hasProfile && !familiar(p)) {
      return { source: "explore", reason: !touchedCategory(p) ? `Something different: ${p.category}` : `A seller not seen yet: ${p.vendor}` };
    }
    if (p.popularity >= 0.25) return { source: "popular", reason: "Popular with other buyers" };
    if (freshness(p, now) > 0) return { source: "new", reason: "New this month" };
    return { source: "popular", reason: "From the wider catalogue" };
  };

  const turns = (products: IndexedProduct[]): Cand[] => {
    if (!S.spread) {
      return [...products].sort((a, b) => value(b) - value(a) || a.id.localeCompare(b.id)).map((p) => ({ p, score: value(p), ...describe(p) }));
    }
    const bySeller = new Map<string, IndexedProduct[]>();
    for (const p of products) {
      const list = bySeller.get(p.vendor);
      if (list) list.push(p);
      else bySeller.set(p.vendor, [p]);
    }
    const lanes = [...bySeller].map(([vendor, list]) => {
      list.sort((a, b) => value(b) - value(a) || a.id.localeCompare(b.id));
      return { list, order: 0.6 * value(list[0]) + 0.4 * hash01(`${S.seed}|seller|${vendor}`) };
    });
    lanes.sort((a, b) => b.order - a.order);
    const out: Cand[] = [];
    for (let round = 0; out.length < products.length; round++) {
      for (const lane of lanes) {
        const p = lane.list[round];
        if (p) out.push({ p, score: value(p), ...describe(p) });
      }
    }
    return out;
  };

  const fresh = pool.filter((p) => !S.viewed.has(p.id));
  if (!untouchedFirst || !hasProfile) return turns(fresh);
  // For exploration: products the visitor is not familiar with lead.
  return [...turns(fresh.filter((p) => !familiar(p))), ...turns(fresh.filter(familiar))];
}

/**
 * Several ranked lists merged into one, each taking turns as often as its
 * weight says: with weights 2 and 1 the order is A, B, A, A, B, A, …
 */
function takeTurns(lanes: { list: Cand[]; weight: number }[], limit: number): Cand[] {
  const state = lanes.filter((lane) => lane.list.length > 0 && lane.weight > 0).map((lane) => ({ ...lane, taken: 0 }));
  const out: Cand[] = [];
  while (out.length < limit) {
    let next: (typeof state)[number] | undefined;
    for (const lane of state) {
      if (lane.taken >= lane.list.length) continue;
      if (!next || lane.taken / lane.weight < next.taken / next.weight) next = lane;
    }
    if (!next) break;
    out.push(next.list[next.taken++]);
  }
  return out;
}

const toReco = (c: Cand): Reco => ({
  id: c.p.id,
  handle: c.p.handle,
  title: c.p.title,
  vendor: c.p.vendor,
  type: c.p.type,
  source: c.source,
  score: Math.round(c.score * 1000) / 1000,
  reason: c.reason,
});

/** Fills what is left of the list from `streams` and wraps it up. */
function section(key: SectionKey, title: string, picker: Picker, ...streams: Cand[][]): Section {
  const items = picker.finish(...streams).map(toReco);
  return picker.toppedUp ? { key, title, items, toppedUp: true } : { key, title, items };
}

const blocked = (S: State, ...more: Iterable<string>[]): Set<string> => {
  const out = new Set([...S.hard, ...S.placed]);
  for (const ids of more) for (const id of ids) out.add(id);
  return out;
};

// --- The lists ---------------------------------------------------------------

/**
 * The main list. Personal picks take the visitor's share of the places and are
 * spread evenly among popular and new products, which double as exploration.
 */
function forYou(S: State): Section {
  const built = mainRow(S);
  // A logged-in customer's row carries the team's heading for them, whatever is in it.
  const own = S.ctx.loggedInHeading?.replace(/\s+/g, " ").trim();
  if (!own || built.items.length === 0) return built;
  const title = withoutName(own);
  if (!title) return built;
  return own.includes(NAME) ? { ...built, title, titleWithName: own } : { ...built, title };
}

/** Where the customer's first name goes in a heading. */
export const NAME = "{name}";

/** "Picked for you, {name}" → "Picked for you": the heading for a customer whose name is not known. */
export function withoutName(heading: string): string {
  const text = heading
    .replace(/[\s,]*\{name\}/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:;!?–-]+/, "")
    .trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function mainRow(S: State): Section {
  const personal = personalStream(S, S.index.available);
  const discovery = discoveryStream(S, S.index.available, true);
  const k = S.size;

  const personalPlaces = personal.length ? Math.round(S.profile.share * k) : 0;
  const discoveryPlaces = Math.max(Math.ceil(EXPLORATION_SHARE * k), k - personalPlaces);

  const mix = (picker: Picker): Picker => {
    for (let i = 0; i < k; i++) {
      const forDiscovery = Math.floor(((i + 1) * discoveryPlaces) / k) > Math.floor((i * discoveryPlaces) / k);
      if (!picker.take(forDiscovery ? discovery : personal)) picker.take(forDiscovery ? personal : discovery);
    }
    picker.finish(personal, discovery);
    return picker;
  };
  const rules = { seller: S.spread, attributes: "all" } as const;
  const picker = mix(new Picker(k, rules, blocked(S)));

  const personalised = S.profile.positives >= MIN_POSITIVE_INTERACTIONS && picker.items.some((c) => c.source === "personal");
  if (personalised) return section("for_you", "Recommended for you", picker);

  // Too little is known about this visitor: the team's own heading and picks, if it set any.
  const set = S.ctx.firstVisit;
  const title = set?.heading?.trim() || FIRST_VISIT_HEADING;
  const picks = (set?.productIds ?? []).flatMap((id) => {
    const p = S.index.byId.get(id);
    // Sold out or unpublished since it was picked: skipped until it is back.
    return p?.available ? [{ p, score: 1, source: "curated" as const, reason: "Picked by the team" }] : [];
  });
  if (!set || picks.length === 0) return section("for_you", title, picker);

  const curated = new Picker(k, rules, blocked(S));
  for (const pick of picks) curated.place(pick);
  if (curated.items.length === 0) return section("for_you", title, picker); // every pick is in the cart or already on the page
  return section("for_you", title, set.fill ? mix(curated) : curated);
}

/** Products like the one being viewed, or like the last five viewed. */
function similar(S: State): Section {
  const here = S.ctx.productId ? S.index.byId.get(S.ctx.productId) : undefined;
  const seeds = here ? [here] : S.profile.viewed.slice(0, SIMILAR_SEEDS).flatMap((id) => S.index.byId.get(id) ?? []);
  const title = here ? "Similar products" : "Based on your recent browsing";
  if (seeds.length === 0) return { key: "similar", title, items: [] };

  const weights = [1, 0.8, 0.65, 0.5, 0.4];
  const total = seeds.reduce((sum, _, i) => sum + weights[i], 0);
  const out: Cand[] = [];
  for (const p of S.index.available) {
    let sum = 0;
    let closest = 0;
    let like = seeds[0];
    seeds.forEach((seed, i) => {
      const s = similarity(p, seed);
      sum += weights[i] * s;
      if (s > closest) [closest, like] = [s, seed];
    });
    if (closest < SIMILAR_ENOUGH) continue;
    const score = sum / total + 0.03 * p.popularity + 0.02 * freshness(p, S.ctx.now) + 0.01 * hash01(`${S.seed}|${p.id}`);
    out.push({ p, score, source: "similar", reason: `Like "${short(like.title)}"` });
  }
  out.sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));

  // On a product page a product seen before is still a fair alternative; elsewhere the list is for finding new ones.
  const picker = new Picker(S.size, { seller: S.spread, attributes: false }, blocked(S, seeds.map((s) => s.id), here ? [] : S.viewed));
  return section("similar", title, picker, out);
}

/** What goes with the product being viewed, or with what is in the cart. */
function complementary(S: State): Section {
  const here = S.ctx.productId ? S.index.byId.get(S.ctx.productId) : undefined;
  const cart = (S.ctx.cartIds ?? S.profile.cart).flatMap((id) => S.index.byId.get(id) ?? []).slice(0, 6);
  const bases = here ? [here] : cart;
  const title = here ? "Goes well with this" : "Goes well with your cart";

  const out: Cand[] = [];
  for (const p of S.index.available) {
    let best = 0;
    let base = bases[0];
    for (const b of bases) {
      const pair = PAIRS[b.type]?.find(([type]) => type === p.type)?.[1] ?? 0;
      if (!pair) continue;
      // A matching metal, stone or style makes a set: turquoise earrings with a turquoise pendant.
      const s = pair * (0.55 + 0.2 * overlap(p.materials, b.materials) + 0.15 * overlap(p.stones, b.stones) + 0.1 * overlap(p.styles, b.styles));
      if (s > best) [best, base] = [s, b];
    }
    if (!best) continue;
    const score = best + 0.03 * p.popularity + 0.02 * freshness(p, S.ctx.now) + 0.01 * hash01(`${S.seed}|${p.id}`);
    out.push({ p, score, source: "complement", reason: `Goes with "${short(base.title)}"` });
  }
  out.sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));

  const picker = new Picker(S.size, { seller: S.spread, attributes: false }, blocked(S, bases.map((b) => b.id)));
  return section("complementary", title, picker, out);
}

/** More from the seller of the product being viewed, closest to it first. */
function moreFromSeller(S: State): Section {
  const here = S.ctx.productId ? S.index.byId.get(S.ctx.productId) : undefined;
  if (!here || !here.vendor) return { key: "more_from_seller", title: "More from this seller", items: [] };
  const out: Cand[] = S.index.available
    .filter((p) => p.vendor === here.vendor)
    .map((p) => ({
      p,
      score: 0.6 * similarity(p, here) + 0.25 * p.popularity + 0.15 * freshness(p, S.ctx.now) + 0.01 * hash01(`${S.seed}|${p.id}`),
      source: "seller" as const,
      reason: `More from ${here.vendor}`,
    }))
    .sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
  const picker = new Picker(S.size, { seller: false, attributes: false }, blocked(S, [here.id]));
  return section("more_from_seller", `More from ${here.vendor}`, picker, out);
}

/** Products not yet seen from the sellers this visitor keeps coming back to, the favourite seller getting the most places. */
function sellers(S: State): Section {
  const liked = [...S.profile.scores.seller].filter(([vendor]) => S.index.sellerSize.has(vendor)).slice(0, 4);
  const title = "More from sellers you like";
  if (liked.length === 0) return { key: "sellers", title, items: [] };

  // What is already on the page is left out first, so that the favourite seller still leads this list.
  const taken = blocked(S);
  const lanes = liked.map(([vendor, score]) => ({
    weight: score,
    list: S.index.available
      .filter((p) => p.vendor === vendor && !S.viewed.has(p.id) && !taken.has(p.id))
      .map((p) => ({ p, score: personalScore(S, p).score, source: "seller" as const, reason: `More from ${vendor}` }))
      .sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id)),
  }));

  // Sellers take turns, each as often as its score says.
  const order = takeTurns(lanes, S.size * 4);
  // All of one seller's products may share a material; only the type is kept varied here.
  const picker = new Picker(S.size, { seller: false, attributes: "type" }, taken);
  return section("sellers", title, picker, order);
}

/**
 * What this visitor ordered or put in the cart before, latest first: to order
 * again, or to pick up where they left off. The one list that shows products
 * the others leave out on purpose.
 */
function again(S: State): Section {
  const orders = S.profile.history.some((h) => h.how === "ordered");
  const carts = S.profile.history.some((h) => h.how === "carted");
  const title = orders && carts ? "Your orders and cart picks" : orders ? "Order again" : "Pick up where you left off";
  const out: Cand[] = S.profile.history.flatMap((h, i) => {
    const p = S.index.byId.get(h.id);
    if (!p?.available) return [];
    return [{ p, score: 1 - i / 1000, source: h.how, reason: h.how === "ordered" ? "Ordered before" : "Added to the cart before" }];
  });
  // Left out: what is already on the page, the product being looked at and,
  // on the cart page, what is in the cart right there.
  const skip = new Set([...(S.ctx.exclude ?? []), ...S.placed, ...(S.ctx.cartIds ?? []), ...(S.ctx.productId ? [S.ctx.productId] : [])]);
  const picker = new Picker(S.size, { seller: false, attributes: false }, skip);
  return section("again", title, picker, out);
}

/** Products on sale for less than 30 days: those matching the profile first, then the rest. */
function fresh(S: State): Section {
  const recent = S.index.available.filter((p) => freshness(p, S.ctx.now) > 0);
  const matching = personalStream(S, recent, "new").filter((c) => !S.viewed.has(c.p.id));
  const rest = discoveryStream(S, recent, false).map((c) => ({ ...c, source: "new" as const, reason: "New this month" }));
  const picker = new Picker(S.size, { seller: S.spread, attributes: "all" }, blocked(S));
  const places = matching.length ? Math.round(S.profile.share * S.size) : 0;
  for (let i = 0; i < places; i++) picker.take(matching);
  return section("new", places ? "New, and matching your interests" : "New arrivals", picker, rest, matching);
}

/** The most viewed products in the collection being looked at, or in the visitor's own top types. */
function popular(S: State): Section {
  let label = "";
  let scope: (p: IndexedProduct) => boolean = () => true;
  const reading = S.ctx.collectionTitle ? describeText(S.ctx.collectionTitle) : null;
  const types = [...S.profile.scores.type.keys()].slice(0, 3);
  if (reading?.type) [label, scope] = [reading.type, (p) => p.type === reading.type];
  else if (reading?.category) [label, scope] = [reading.category, (p) => p.category === reading.category];
  else if (types.length) [label, scope] = [types.join(", "), (p) => types.includes(p.type)];

  let pool = S.index.available.filter(scope);
  if (pool.length < 4) [label, pool] = ["", S.index.available];

  const { now } = S.ctx;
  const out: Cand[] = pool
    .filter((p) => !S.viewed.has(p.id))
    .map((p) => ({
      p,
      // With no views yet (a new store), newness and the daily rotation decide.
      score: p.popularity + 0.06 * freshness(p, now) + 0.04 * hash01(`${S.seed}|${p.id}`),
      source: "popular" as const,
      reason: p.popularity > 0 ? (label ? `Popular in ${label}` : "Popular with other buyers") : label ? `From ${label}` : "From the wider catalogue",
    }))
    .sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));

  const picker = new Picker(S.size, { seller: S.spread, attributes: false }, blocked(S));
  return section("popular", label ? `Popular in ${label}` : "Popular right now", picker, out);
}

/** Products matching the visitor's last three searches. */
function search(S: State): Section {
  const title = "Related to your searches";
  const queries = S.profile.searches.slice(0, SEARCH_QUERIES);
  const recency = [1, 0.7, 0.5];
  const lanes: { list: Cand[]; weight: number }[] = [];
  const taken = blocked(S);

  queries.forEach((query, qi) => {
    const words = [...new Set(tokenise(query))];
    if (words.length === 0) return;
    const found: Cand[] = [];
    const reading = describeText(query);
    const materials = attributesOfText(reading).flatMap(([dim, value]) => (dim === "material" ? [value] : []));

    const hits = new Map<IndexedProduct, number>();
    for (const word of words) {
      const strongest = new Map<IndexedProduct, number>();
      const look = (map: Map<string, IndexedProduct[]>, factor: number) => {
        for (const [token, products] of map) {
          const strength = wordMatch(word, token) * factor;
          if (!strength) continue;
          for (const p of products) if ((strongest.get(p) ?? 0) < strength) strongest.set(p, strength);
        }
      };
      look(S.index.byToken, 1);
      look(S.index.bySellerToken, 0.6); // "bamboo" finds bamboo products before everything else The Bamboo Bae sells
      for (const [p, strength] of strongest) hits.set(p, (hits.get(p) ?? 0) + strength);
    }

    for (const [p, sum] of hits) {
      const coverage = sum / words.length;
      if (coverage < 0.5 || taken.has(p.id)) continue;
      const attributes =
        (reading.type && reading.type === p.type ? 0.5 : 0) + 0.25 * overlap(materials, p.materials) + 0.25 * overlap(reading.stones, p.stones);
      const score = 0.7 * coverage + 0.3 * attributes + 0.02 * p.popularity + 0.01 * hash01(`${S.seed}|${p.id}`);
      found.push({ p, score, source: "search", reason: `Matches your search "${short(query)}"` });
    }
    found.sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
    lanes.push({ list: found, weight: recency[qi] });
  });

  // Every recent search gets its turn, the latest most often.
  let out = takeTurns(lanes, S.size * 6);
  if (out.length === 0 && queries.length) {
    // Nothing matches the words: fall back to what is popular in the kind of product searched for.
    const reading = describeText(queries[0]);
    const label = reading.type ?? reading.category;
    if (label) {
      out = S.index.available
        .filter((p) => (reading.type ? p.type === reading.type : p.category === reading.category))
        .map((p) => ({
          p,
          score: p.popularity + 0.06 * freshness(p, S.ctx.now) + 0.04 * hash01(`${S.seed}|${p.id}`),
          source: "search" as const,
          reason: `Popular in ${label}, from your search "${short(queries[0])}"`,
        }))
        .sort((a, b) => b.score - a.score || a.p.id.localeCompare(b.p.id));
    }
  }
  const picker = new Picker(S.size, { seller: S.spread, attributes: false }, taken);
  return section("search", title, picker, out);
}

const BUILDERS: Record<SectionKey, (S: State) => Section> = {
  for_you: forYou,
  similar,
  complementary,
  more_from_seller: moreFromSeller,
  again,
  sellers,
  new: fresh,
  popular,
  search,
};

export function recommend(index: CatalogueIndex, profile: Profile, ctx: Context): Result {
  const top = (dim: Dim) => {
    let max = 0;
    for (const score of profile.scores[dim].values()) if (score > max) max = score;
    return max;
  };
  const tops = Object.fromEntries((["category", "type", "material", "stone", "style", "seller", "price_band"] as Dim[]).map((d) => [d, top(d)])) as Record<Dim, number>;
  // Relative to the visitor's strongest value in that dimension. A lone faint
  // signal (under 1 point) is not blown up to full strength.
  const aff = (dim: Dim, value: string | null) => (value && tops[dim] > 0 ? (profile.scores[dim].get(value) ?? 0) / Math.max(tops[dim], 1) : 0);
  const best = (dim: Dim, values: string[]) => values.reduce((max, value) => Math.max(max, aff(dim, value)), 0);

  const size = Math.min(MAX_CAROUSEL_SIZE, Math.max(1, Math.floor(ctx.limit ?? CAROUSEL_SIZE)));
  const hard = new Set<string>([
    ...(ctx.exclude ?? []),
    ...(ctx.cartIds ?? profile.cart),
    ...profile.purchased,
    ...profile.removed,
    ...(ctx.ignored ?? []),
    ...(ctx.productId ? [ctx.productId] : []),
  ]);

  const S: State = {
    index,
    profile,
    ctx,
    size,
    spread: ctx.sellerSpread ?? SELLER_SPREAD,
    seed: `${ctx.seed ?? ""}|${Math.floor(ctx.now / DAY_MS)}`,
    hard,
    viewed: new Set(profile.viewed),
    placed: new Set(),
    aff,
    best,
    known: { material: tops.material > 0, stone: tops.stone > 0, style: tops.style > 0 },
  };

  const wanted = (ctx.sections?.length ? ctx.sections : DEFAULT_SECTIONS[ctx.placement]).filter((key, i, all) => all.indexOf(key) === i);
  const sections: Section[] = [];
  for (const key of wanted) {
    const section = BUILDERS[key](S);
    if (section.items.length === 0) continue;
    for (const item of section.items) S.placed.add(item.id);
    sections.push(section);
  }
  return { sections, share: profile.share, n: profile.n };
}

/** The most places one seller may hold in a list of `size` places: 3 of 12. */
export function sellerLimit(size: number = CAROUSEL_SIZE): number {
  return Math.max(1, Math.floor(SELLER_MAX_SHARE * size));
}

/** How a list stands against the seller rules. Used by the tests and the team's preview page. */
export function sellerSpread(items: Reco[]): { sellers: Record<string, number>; mostInFirstSlots: number; most: number } {
  const count = (list: Reco[]) => {
    const out: Record<string, number> = {};
    for (const item of list) out[item.vendor] = (out[item.vendor] ?? 0) + 1;
    return out;
  };
  const all = count(items);
  const first = count(items.slice(0, SELLER_FIRST_SLOTS));
  return {
    sellers: all,
    mostInFirstSlots: Math.max(0, ...Object.values(first)),
    most: Math.max(0, ...Object.values(all)),
  };
}
