/**
 * A visitor's interest profile, worked out from their stored events.
 *
 * Each event adds a weight to the attributes it touches (viewing a pair of
 * silver earrings adds to "Earrings", "Sterling Silver", the seller, …).
 * Scores fade with a half-life of 7 days, and events of the visit in progress
 * count double. This is the proposal's formula,
 *
 *     S_new = S · 2^(−Δt / 7 days) + weight · boost
 *
 * replayed over the visitor's events each time it is needed, rather than kept
 * as a running total. The result is the same, and a change to the catalogue
 * rules or to these weights applies to past behaviour at once.
 *
 * Pure: no database. `recommend.server.ts` reads the events.
 */
import { describeText, OTHER, type TextReading } from "../catalogue/normalise";
import { knownWord, slug, tokenise, type CatalogueIndex, type IndexedProduct } from "./catalogue";
import {
  CONFIDENCE_PRIOR,
  DAY_MS,
  EVENT_WEIGHTS as W,
  HALF_LIFE_DAYS,
  MAX_REPEAT_VIEWS,
  REMOVE_ATTRIBUTE_FACTOR,
  REMOVED_COOLDOWN_DAYS,
  SESSION_BOOST,
  SESSION_IDLE_MS,
} from "./config";

/** One stored event, as plain data. `at` is when our server received it, in ms. */
export type EventRow = {
  name: string;
  at: number;
  sessionId: string;
  productId: string | null;
  collectionId: string | null;
  seller: string | null;
  query: string | null;
  payload: Record<string, unknown>;
};

export const DIMENSIONS = ["category", "type", "material", "stone", "style", "seller", "price_band", "keyword"] as const;
export type Dim = (typeof DIMENSIONS)[number];

export type Profile = {
  /** Faded score of each value the visitor has shown interest in. Never below zero. */
  scores: Record<Dim, Map<string, number>>;
  /** Faded sum of positive weights: how much we know about this visitor. */
  n: number;
  /** Number of positive interactions read. */
  positives: number;
  /** Share of a carousel that is personal: n / (n + 5). */
  share: number;
  /** Product ids, most recently viewed first. */
  viewed: string[];
  cart: string[];
  purchased: string[];
  /** Taken out of the cart in the last 7 days and not put back. */
  removed: string[];
  /**
   * Products they ordered, or added to the cart and did not take out again,
   * most recent first. Unlike `cart`, this does not forget a product when the
   * cart is emptied or expires: it is what they wanted, not what the cart holds.
   */
  history: { id: string; at: number; how: "ordered" | "carted" }[];
  /** Search queries, most recent first. */
  searches: string[];
  lastSeenAt: number | null;
  events: number;
  /** Changes whenever the visitor does something new; lets the storefront reuse an answer. */
  version: string;
};

/** How much of a score is left after `elapsedMs`. One day leaves 0.906. */
export function decay(elapsedMs: number): number {
  return elapsedMs <= 0 ? 1 : Math.pow(0.5, elapsedMs / DAY_MS / HALF_LIFE_DAYS);
}

/** Scores that fade between events and never drop below zero. */
class Fading {
  private readonly cells = new Map<string, { score: number; at: number }>();

  add(key: string, weight: number, at: number): void {
    const cell = this.cells.get(key);
    if (!cell) {
      if (weight > 0) this.cells.set(key, { score: weight, at });
      return; // a removal with nothing to remove from: one "no" does not make a ban
    }
    cell.score = Math.max(0, cell.score * decay(at - cell.at) + weight);
    cell.at = at;
  }

  /** Every score as it stands at `now`, largest first. */
  at(now: number): Map<string, number> {
    const out: [string, number][] = [];
    for (const [key, cell] of this.cells) {
      const score = cell.score * decay(now - cell.at);
      if (score >= 0.005) out.push([key, score]);
    }
    return new Map(out.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  }
}

/** "gid://shopify/Product/123", "123" or 123 → "123". */
function idOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== "string") return null;
  return /(?:^|\/)(\d{1,19})(?:\?.*)?$/.exec(value.trim())?.[1] ?? null;
}

function lineProducts(payload: Record<string, unknown>): string[] {
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  const ids: string[] = [];
  for (const line of lines) {
    const id = idOf((line as { productId?: unknown } | null)?.productId);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function attributesOfProduct(p: IndexedProduct): [Dim, string][] {
  const out: [Dim, string][] = [];
  if (p.category !== OTHER) out.push(["category", p.category]);
  if (p.type !== OTHER) out.push(["type", p.type]);
  for (const value of p.materials) out.push(["material", value]);
  for (const value of p.stones) out.push(["stone", value]);
  for (const value of p.styles) out.push(["style", value]);
  if (p.vendor) out.push(["seller", p.vendor]);
  if (p.band) out.push(["price_band", p.band]);
  return out;
}

/**
 * Someone who types "silver" means the colour, whatever the metal: count it
 * towards sterling silver and silver plate as well. "925" or "sterling" stays exact.
 */
const MATERIAL_FAMILY: Record<string, string[]> = {
  "Silver Tone": ["Sterling Silver", "Silver Plated"],
  "Gold Tone": ["Gold Plated"],
};

export function attributesOfText(reading: TextReading): [Dim, string][] {
  const out: [Dim, string][] = [];
  if (reading.category && reading.category !== OTHER) out.push(["category", reading.category]);
  if (reading.type && reading.type !== OTHER) out.push(["type", reading.type]);
  for (const value of reading.materials) {
    out.push(["material", value]);
    for (const relative of MATERIAL_FAMILY[value] ?? []) out.push(["material", relative]);
  }
  for (const value of reading.stones) out.push(["stone", value]);
  for (const value of reading.styles) out.push(["style", value]);
  return out;
}

const SEARCH_EVENTS = new Set(["search_submitted", "setu:search_update"]);

/**
 * Typing "silver earrings" in the search drawer reports "sil", "silver" and
 * "silver ear" on the way. Only where the typing ended counts.
 */
function supersededSearches(events: EventRow[]): Set<EventRow> {
  const dropped = new Set<EventRow>();
  const searches = events.filter((e) => SEARCH_EVENTS.has(e.name) && e.query);
  for (let i = 0; i < searches.length; i++) {
    for (let j = i + 1; j < searches.length; j++) {
      if (searches[j].at - searches[i].at > 2 * 60_000) break;
      if (searches[j].sessionId !== searches[i].sessionId) continue;
      if (searches[j].query !== searches[i].query && searches[j].query!.startsWith(searches[i].query!)) {
        dropped.add(searches[i]);
        break;
      }
    }
  }
  return dropped;
}

export function emptyProfile(): Profile {
  return buildProfile([], null, { now: 0 });
}

export function buildProfile(
  rows: EventRow[],
  index: CatalogueIndex | null,
  options: { now: number; sessionId?: string | null },
): Profile {
  const { now } = options;
  const events = rows.filter((e) => e.at <= now + 5 * 60_000).sort((a, b) => a.at - b.at);
  const last = events[events.length - 1];
  // The visit in progress: the one the storefront names, or failing that the latest one if it is still warm.
  const current = options.sessionId ?? (last && now - last.at <= SESSION_IDLE_MS ? last.sessionId : null);

  const fading = Object.fromEntries(DIMENSIONS.map((d) => [d, new Fading()])) as Record<Dim, Fading>;
  const knowledge = new Fading();
  let positives = 0;

  const viewCount = new Map<string, number>();
  const viewedAt = new Map<string, number>();
  const removedAt = new Map<string, number>();
  let cart = new Set<string>();
  const purchased = new Set<string>();
  const cartedAt = new Map<string, number>();
  const orderedAt = new Map<string, number>();
  const searches: string[] = [];
  const once = new Set<string>(); // things that count once per visit
  const dropped = supersededSearches(events);

  for (const e of events) {
    const boost = e.sessionId === current ? SESSION_BOOST : 1;
    const learn = (weight: number) => {
      if (weight <= 0) return;
      knowledge.add("n", weight, e.at);
      positives++;
    };
    const add = (pairs: [Dim, string][], weight: number) => {
      for (const [dim, value] of pairs) fading[dim].add(value, weight * boost, e.at);
    };
    /** All attributes of a product. Returns false when we could say nothing about it. */
    const addProduct = (id: string | null, weight: number, attributeFactor = 1): boolean => {
      if (!id) return false;
      const product = index?.byId.get(id);
      const pairs: [Dim, string][] = product ? attributesOfProduct(product) : e.seller ? [["seller", e.seller]] : [];
      add(pairs, weight * attributeFactor);
      return pairs.length > 0;
    };
    const firstTime = (key: string) => {
      const k = `${e.sessionId}|${key}`;
      if (once.has(k)) return false;
      once.add(k);
      return true;
    };
    const filters = (list: unknown) => {
      for (const filter of Array.isArray(list) ? list : []) {
        const k = typeof filter?.k === "string" ? filter.k : "";
        const v = typeof filter?.v === "string" ? filter.v.trim() : "";
        if (!k || !v || !firstTime(`filter|${k}|${v}`)) continue;
        let pairs: [Dim, string][] = [];
        if (k === "vendor") {
          const seller = index?.sellerSize.has(v) ? v : index?.sellerBySlug.get(slug(v));
          if (seller) pairs = [["seller", seller]];
        } else if (k === "type" || k === "tag" || k.startsWith("option:") || k.startsWith("attribute:")) {
          pairs = attributesOfText(describeText(v));
        }
        if (pairs.length) {
          add(pairs, W.filter);
          learn(W.filter);
        }
      }
    };

    switch (e.name) {
      case "product_viewed": {
        if (!e.productId) break;
        const before = viewCount.get(e.productId) ?? 0;
        viewCount.set(e.productId, before + 1);
        viewedAt.set(e.productId, e.at);
        const weight = before === 0 ? W.view : before <= MAX_REPEAT_VIEWS ? W.repeatView : 0;
        if (weight && addProduct(e.productId, weight)) learn(weight);
        break;
      }
      case "setu:product_clicked":
        // A click in search results is a stronger signal than a view; other clicks are followed by the view itself.
        if (e.payload.list === "search" && addProduct(e.productId, W.searchClick)) learn(W.searchClick);
        break;
      case "product_added_to_cart":
        if (!e.productId) break;
        cart.add(e.productId);
        cartedAt.set(e.productId, e.at);
        removedAt.delete(e.productId);
        if (addProduct(e.productId, W.cart)) learn(W.cart);
        break;
      case "product_removed_from_cart":
        if (!e.productId) break;
        cart.delete(e.productId);
        cartedAt.delete(e.productId); // taken out on purpose: no longer something they wanted
        removedAt.set(e.productId, e.at);
        addProduct(e.productId, W.remove, REMOVE_ATTRIBUTE_FACTOR);
        break;
      case "cart_viewed":
        cart = new Set(lineProducts(e.payload)); // the cart as it really is
        break;
      case "checkout_started": {
        let any = false;
        for (const id of lineProducts(e.payload)) any = addProduct(id, W.checkout) || any;
        if (any) learn(W.checkout);
        break;
      }
      case "checkout_completed": {
        let any = false;
        for (const id of lineProducts(e.payload)) {
          any = addProduct(id, W.order) || any;
          purchased.add(id);
          orderedAt.set(id, e.at);
          cart.delete(id);
        }
        if (any) learn(W.order);
        break;
      }
      case "search_submitted":
      case "setu:search_update": {
        const query = e.query;
        if (query && query.length >= 3 && !dropped.has(e) && firstTime(`search|${query}`)) {
          const pairs = attributesOfText(describeText(query));
          // A search that names nothing we sell ("asdf") tells us nothing: it is not counted.
          if (pairs.length === 0 && index && !tokenise(query).some((word) => knownWord(index, word))) break;
          add([...pairs, ["keyword", query]], W.search);
          learn(W.search);
          const at = searches.indexOf(query);
          if (at >= 0) searches.splice(at, 1);
          searches.unshift(query);
        }
        filters(e.payload.filters);
        break;
      }
      case "setu:collection_update":
        filters(e.payload.filters);
        break;
      case "collection_viewed": {
        const title = typeof e.payload.title === "string" ? e.payload.title : "";
        if (!title || !firstTime(`collection|${e.collectionId ?? title}`)) break;
        // A seller's own collection counts for the seller; any other for what it holds.
        const seller = index?.sellerBySlug.get(slug(title));
        const pairs: [Dim, string][] = seller ? [["seller", seller]] : attributesOfText(describeText(title)).filter(([dim]) => dim === "category" || dim === "type");
        if (pairs.length) {
          add(pairs, W.collection);
          learn(W.collection);
        }
        break;
      }
      case "setu:variant_selected": {
        const options = Array.isArray(e.payload.options) ? e.payload.options : [];
        for (const option of options) {
          const value = typeof option?.value === "string" ? option.value : "";
          if (!value || !firstTime(`variant|${e.productId}|${value}`)) continue;
          const pairs = attributesOfText(describeText(value)).filter(([dim]) => dim === "material" || dim === "stone");
          if (pairs.length) {
            add(pairs, W.variant);
            learn(W.variant);
          }
        }
        break;
      }
      case "page_viewed": {
        // A seller's page: /pages/seller-profile/<handle>. Other pages say nothing.
        if (!e.seller || !firstTime(`seller|${e.seller}`)) break;
        const seller = index?.sellerSize.has(e.seller) ? e.seller : index?.sellerBySlug.get(e.seller);
        if (seller) {
          add([["seller", seller]], W.sellerVisit);
          learn(W.sellerVisit);
        }
        break;
      }
    }
  }

  const n = knowledge.at(now).get("n") ?? 0;
  const scores = Object.fromEntries(DIMENSIONS.map((d) => [d, fading[d].at(now)])) as Record<Dim, Map<string, number>>;
  const lastSeenAt = last ? last.at : null;

  return {
    scores,
    n,
    positives,
    share: n / (n + CONFIDENCE_PRIOR),
    viewed: [...viewedAt].sort((a, b) => b[1] - a[1]).map(([id]) => id),
    cart: [...cart],
    purchased: [...purchased],
    removed: [...removedAt].filter(([, at]) => now - at <= REMOVED_COOLDOWN_DAYS * DAY_MS).map(([id]) => id),
    history: [
      ...[...orderedAt].map(([id, at]) => ({ id, at, how: "ordered" as const })),
      ...[...cartedAt].filter(([id]) => !orderedAt.has(id)).map(([id, at]) => ({ id, at, how: "carted" as const })),
    ].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)),
    searches,
    lastSeenAt,
    events: events.length,
    version: `${events.length}.${lastSeenAt ? Math.floor(lastSeenAt / 1000).toString(36) : "0"}`,
  };
}

/** The strongest values of one dimension, for display. */
export function topValues(profile: Profile, dim: Dim, limit = 5): { value: string; score: number }[] {
  return [...profile.scores[dim]].slice(0, limit).map(([value, score]) => ({ value, score: Math.round(score * 100) / 100 }));
}
