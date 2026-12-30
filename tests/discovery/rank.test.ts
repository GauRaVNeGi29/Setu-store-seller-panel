/**
 * The ranking: every rule from the proposal, on a fixture marketplace where
 * one seller holds 38% of the catalogue. Pure functions, no database.
 *
 * Seller spreading is switched ON for this file (it is off in config since
 * 15 Dec 2026; tests/no-seller-limits.test.ts covers the setting in force).
 * These tests keep the switch working for the day it is turned back on.
 */
import { describe, expect, it } from "vitest";
import { buildIndex as build, hash01, hashAfter, slug, tokenise, type CatalogueIndex, type PopularityRow, type ProductRow } from "../../app/lib/discovery/reco/catalogue";
import { buildProfile, type EventRow } from "../../app/lib/discovery/reco/profile";
import { DEFAULT_SECTIONS, recommend as engine, sellerLimit, sellerSpread, similarity, type Context, type Reco, type Result, type SectionKey } from "../../app/lib/discovery/reco/rank";
import { DAY, SPREAD_INDEX as INDEX, MINUTE, NOW, POPULARITY, ROWS, addToCart, checkout, event, product as plain, removeFromCart, search, silverEarringsVisit, view } from "./fixtures/catalogue";

const buildIndex = (rows: ProductRow[], popularity: PopularityRow[] = [], now: number = NOW) => build(rows, popularity, now, true);
const recommend = (index: CatalogueIndex, profile: Parameters<typeof engine>[1], ctx: Context): Result => engine(index, profile, { sellerSpread: true, ...ctx });

/** A product by its title, as this file's index (seller spreading on) holds it. */
const product = (title: string) => INDEX.byId.get(plain(title).id)!;

const run = (events: EventRow[], ctx: Partial<Context> = {}): Result =>
  recommend(INDEX, buildProfile(events, INDEX, { now: ctx.now ?? NOW, sessionId: "another-visit" }), { placement: "home", now: NOW, seed: "visitor-1", ...ctx });
const list = (result: Result, key: SectionKey): Reco[] => result.sections.find((s) => s.key === key)?.items ?? [];
const titles = (items: Reco[]) => items.map((i) => i.title);
const count = (items: Reco[], test: (item: Reco) => boolean) => items.filter(test).length;
const byId = (id: string) => INDEX.byId.get(id)!;

/** The lists whose purpose is one or a few sellers: the seller limits do not apply to them. */
const SELLER_LISTS = new Set<SectionKey>(["sellers", "more_from_seller"]);

function expectSellerRules(result: Result) {
  for (const section of result.sections) {
    if (SELLER_LISTS.has(section.key)) continue;
    if (section.toppedUp) {
      // Too few sellers had anything for this list: it holds four products and is marked.
      expect(section.items.length, `${section.key}: topped up`).toBeLessThanOrEqual(4);
      continue;
    }
    const spread = sellerSpread(section.items);
    expect(spread.mostInFirstSlots, `${section.key}: one seller in the first 8 places`).toBeLessThanOrEqual(2);
    expect(spread.most, `${section.key}: one seller's places`).toBeLessThanOrEqual(sellerLimit());
  }
}

describe("building blocks", () => {
  it("makes handles the way Shopify does, and folds plurals when matching words", () => {
    expect(slug("Sameer Art & Craft")).toBe("sameer-art-craft");
    expect(slug("  Pyramid and Precious ")).toBe("pyramid-and-precious");
    expect(tokenise("Turquoise Stud Earrings 925 Sterling Silver for Women")).toEqual(["turquoise", "stud", "earring", "925", "sterling", "silver"]);
    expect(tokenise("Glass Décor")).toEqual(["glass", "decor"]);
  });

  it("draws the same number when the beginning of the text is read only once", () => {
    const draw = hashAfter("visitor|20817|");
    for (const id of ["1", "10040", "", "é"]) expect(draw(id)).toBe(hash01(`visitor|20817|${id}`));
  });

  it("gives every text a steady number between 0 and 1", () => {
    expect(hash01("a|1")).toBe(hash01("a|1"));
    expect(hash01("a|1")).not.toBe(hash01("a|2"));
    const values = Array.from({ length: 2000 }, (_, i) => hash01(`seed|${i}`));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(1);
    expect(values.reduce((a, b) => a + b, 0) / values.length).toBeCloseTo(0.5, 1); // evenly spread
  });

  it("rates products alike by type first, then by what they are made of", () => {
    const ring = product("Turquoise Ring");
    expect(similarity(ring, product("Moonstone Ring"))).toBeGreaterThan(similarity(ring, product("Golden Knot Statement Ring")));
    expect(similarity(ring, product("Golden Knot Statement Ring"))).toBeGreaterThan(similarity(ring, product("Turquoise Bead Necklace")));
    expect(similarity(ring, product("Turquoise Bead Necklace"))).toBeGreaterThan(similarity(ring, product("Amethyst Bead Bracelet")));
    expect(similarity(ring, product("Bubble Candle"))).toBeLessThan(0.1);
  });

  it("scores popularity within a category and discounts the seller with the largest catalogue", () => {
    expect(product("Bubble Candle").popularity).toBe(1); // the only viewed product of its category
    expect(product("Vanilla Soy Wax Candle").popularity).toBe(0);
    // Jewellery: 15 points for Art Palace's earrings, 9 for Urban Store's necklace, 3 for a small seller's bracelet.
    // By views alone that is 1 : 0.6 : 0.2. Art Palace has 44 products, so its lead shrinks.
    expect(product("Turquoise Drop Earrings").popularity).toBe(1);
    expect(product("Gold Tone Herringbone").popularity).toBeCloseTo(0.85, 2);
    expect(product("Amethyst Bead Bracelet").popularity).toBeCloseTo(0.4, 2);
  });
});

describe("a first-time visitor", () => {
  const result = run([]);
  const home = list(result, "for_you");

  it("gets a full list of popular and new products from many sellers", () => {
    expect(result.share).toBe(0);
    expect(result.sections[0]).toMatchObject({ key: "for_you", title: "Popular and new" });
    expect(home).toHaveLength(12);
    expect(home.every((i) => i.source === "popular" || i.source === "new")).toBe(true);
    expect(new Set(home.slice(0, 8).map((i) => i.vendor)).size).toBe(8); // eight places, eight sellers
    expect(new Set(home.map((i) => i.vendor)).size).toBe(10); // every seller appears
    expectSellerRules(result);
  });

  it("does not hand the largest seller more places for having more products", () => {
    expect(count(home, (i) => i.vendor === "Art Palace")).toBeLessThanOrEqual(2);
    expect(INDEX.sellerSize.get("Art Palace")! / INDEX.available.length).toBeGreaterThan(0.35);
  });

  it("sees a different order tomorrow, and another visitor sees a different order today", () => {
    const today = titles(home);
    expect(titles(list(run([]), "for_you"))).toEqual(today); // steady within the day
    expect(titles(list(run([], { now: NOW + DAY }), "for_you"))).not.toEqual(today);
    expect(titles(list(run([], { seed: "visitor-2" }), "for_you"))).not.toEqual(today);
  });

  it("over many visitors, every seller's products get shown", () => {
    const shown = new Map<string, number>();
    for (let v = 0; v < 200; v++) for (const item of list(run([], { seed: `visitor-${v}`, sections: ["for_you"] }), "for_you")) shown.set(item.vendor, (shown.get(item.vendor) ?? 0) + 1);
    const share = (vendor: string) => (shown.get(vendor) ?? 0) / (200 * 12);
    for (const vendor of INDEX.sellerSize.keys()) expect(share(vendor), vendor).toBeGreaterThan(0.05);
    expect(share("Art Palace")).toBeLessThan(0.2); // 38% of the catalogue, well under 20% of the places
  });
});

describe("what the team sets for first-time visitors", () => {
  const ids = (...names: string[]) => names.map((name) => product(name).id);
  const picks = ids("Bubble Candle", "Turquoise Ring", "Brass Bangle Gold Plated");
  const set = (over: Partial<NonNullable<Context["firstVisit"]>> = {}) => ({ heading: "Our favourites", productIds: picks, fill: true, ...over });

  it("puts its picks first, in its order, under its heading, and fills the rest as before", () => {
    const result = run([], { firstVisit: set() });
    const home = list(result, "for_you");
    expect(result.sections[0]).toMatchObject({ key: "for_you", title: "Our favourites" });
    expect(home.slice(0, 3).map((i) => i.id)).toEqual(picks);
    expect(home.slice(0, 3).every((i) => i.source === "curated" && i.reason === "Picked by the team")).toBe(true);
    expect(home).toHaveLength(12);
    expect(home.slice(3).every((i) => i.source === "popular" || i.source === "new")).toBe(true);
    expect(new Set(home.map((i) => i.id)).size).toBe(12); // a pick is not repeated among the automatic places
    expect(new Set(home.map((i) => i.vendor)).size).toBeGreaterThanOrEqual(8); // still many sellers
    // The lists below never repeat a pick either.
    for (const section of result.sections.slice(1)) expect(section.items.filter((i) => picks.includes(i.id))).toEqual([]);
  });

  it("shows the team's choice as it is, and counts it when filling the rest", () => {
    // Five products of the largest seller: more than the rules would ever choose.
    const artPalace = INDEX.available.filter((p) => p.vendor === "Art Palace").slice(0, 5).map((p) => p.id);
    const home = list(run([], { firstVisit: set({ productIds: artPalace }) }), "for_you");
    expect(home.slice(0, 5).map((i) => i.id)).toEqual(artPalace);
    expect(home).toHaveLength(12);
    expect(count(home.slice(5), (i) => i.vendor === "Art Palace")).toBe(0); // that seller has had its places
    expect(sellerSpread(home.slice(5)).most).toBeLessThanOrEqual(sellerLimit());
  });

  it("shows only the picks when filling is switched off", () => {
    const result = run([], { firstVisit: set({ fill: false }) });
    expect(list(result, "for_you").map((i) => i.id)).toEqual(picks);
    expect(result.sections[0].toppedUp).toBeUndefined();
  });

  it("never shows more than the row holds", () => {
    const many = INDEX.available.slice(0, 20).map((p) => p.id);
    expect(list(run([], { firstVisit: set({ productIds: many }) }), "for_you").map((i) => i.id)).toEqual(many.slice(0, 12));
    expect(list(run([], { firstVisit: set({ productIds: many }), limit: 6 }), "for_you").map((i) => i.id)).toEqual(many.slice(0, 6));
  });

  it("skips a pick that is sold out, unknown, in the cart or already on the page", () => {
    const [candle, ring, bangle] = picks;
    const soldOut = buildIndex(ROWS.map((row) => (row.id === ring ? { ...row, available: false } : row)), POPULARITY, NOW);
    const first = (ctx: Partial<Context>, index = INDEX) =>
      recommend(index, buildProfile([], index, { now: NOW }), { placement: "home", now: NOW, seed: "visitor-1", firstVisit: set({ productIds: [candle, "999999", ring, bangle] }), ...ctx })
        .sections[0].items.filter((i) => i.source === "curated")
        .map((i) => i.id);
    expect(first({})).toEqual([candle, ring, bangle]); // the unknown product is passed over
    expect(first({}, soldOut)).toEqual([candle, bangle]);
    expect(first({ cartIds: [candle] })).toEqual([ring, bangle]);
    expect(first({ exclude: [bangle] })).toEqual([candle, ring]);
    expect(first({ ignored: [ring] })).toEqual([candle, bangle]); // shown three times without a click
    // Nothing left of the picks: the automatic list, still under the team's heading.
    const none = run([], { firstVisit: set(), exclude: picks });
    expect(none.sections[0].title).toBe("Our favourites");
    expect(list(none, "for_you")).toHaveLength(12);
    expect(count(list(none, "for_you"), (i) => i.source === "curated")).toBe(0);
  });

  it("can change the heading alone, and an empty heading means the usual one", () => {
    const onlyHeading = run([], { firstVisit: set({ productIds: [] }) });
    expect(onlyHeading.sections[0].title).toBe("Our favourites");
    expect(titles(list(onlyHeading, "for_you"))).toEqual(titles(list(run([]), "for_you"))); // the list itself is unchanged
    expect(run([], { firstVisit: set({ heading: "  " }) }).sections[0].title).toBe("Popular and new");
    expect(run([], { firstVisit: set({ heading: null }) }).sections[0].title).toBe("Popular and new");
    expect(run([], { firstVisit: null }).sections[0].title).toBe("Popular and new");
  });

  it("leaves a visitor we already know alone", () => {
    const events = silverEarringsVisit(NOW - 2 * 60 * MINUTE);
    const known = run(events, { firstVisit: set() });
    expect(known.sections[0].title).toBe("Recommended for you");
    expect(known.sections.flatMap((s) => s.items).some((i) => i.source === "curated")).toBe(false);
    expect(known.sections).toEqual(run(events).sections);
    // One product viewed is not yet enough to know them: they still get the team's row.
    const oneView = run([view("Turquoise Ring", NOW - 5 * MINUTE)], { firstVisit: set() });
    expect(oneView.sections[0].title).toBe("Our favourites");
    expect(list(oneView, "for_you").slice(0, 2).map((i) => i.id)).toEqual([picks[0], picks[1]]);
  });

  it("applies wherever the main row is shown, and only to it", () => {
    const cart = run([], { placement: "cart", cartIds: [], firstVisit: set() });
    expect(list(cart, "for_you").slice(0, 3).map((i) => i.id)).toEqual(picks);
    const popular = run([], { sections: ["popular", "new"], firstVisit: set() });
    expect(popular.sections.map((s) => s.title)).not.toContain("Our favourites");
    expect(popular.sections.flatMap((s) => s.items).some((i) => i.source === "curated")).toBe(false);
  });
});

describe("personal share, exploration and caps", () => {
  const result = run(silverEarringsVisit(NOW - 2 * 60 * MINUTE));
  const forYou = list(result, "for_you");

  it("gives the visitor's share of the places to personal picks, spread through the list", () => {
    expect(result.share).toBeCloseTo(0.66, 1);
    expect(result.sections[0].title).toBe("Recommended for you");
    expect(forYou).toHaveLength(12);
    expect(count(forYou, (i) => i.source === "personal")).toBe(8); // round(0.66 × 12)
    expect(forYou.map((i) => (i.source === "personal" ? "P" : "x")).join("")).toBe("PPxPPxPPxPPx");
  });

  it("fills the other places from categories or sellers the visitor has not touched", () => {
    const others = forYou.filter((i) => i.source !== "personal");
    expect(others).toHaveLength(4); // at least 2 in 10
    expect(others.every((i) => i.source === "explore")).toBe(true);
    for (const item of others) expect(item.vendor === "Art Palace" || item.vendor === "Wear Zing" ? byId(item.id).category !== "Jewellery" : true).toBe(true);
  });

  it("puts the closest matches first and says why", () => {
    expect(forYou[0]).toMatchObject({ title: expect.stringContaining("Earrings 925 Sterling Silver"), vendor: "Art Palace", source: "personal" });
    expect(forYou[0].reason).toContain("Earrings");
    expect(forYou[0].reason).toContain("Sterling Silver");
  });

  it("keeps one seller to 2 of the first 8 places and 3 of 12, however well it matches", () => {
    expect(count(forYou.slice(0, 8), (i) => i.vendor === "Art Palace")).toBe(2);
    expect(count(forYou, (i) => i.vendor === "Art Palace")).toBe(3);
    expectSellerRules(result);
  });

  it("keeps one type to 60% of a personalised list", () => {
    expect(count(forYou, (i) => i.type === "Earrings")).toBe(7); // floor(0.6 × 12)
    const heavy = run(Array.from({ length: 30 }, (_, i) => view(INDEX.available.filter((p) => p.type === "Earrings")[i % 20].title, NOW - (40 - i) * MINUTE)));
    expect(heavy.share).toBeGreaterThan(0.8);
    const items = list(heavy, "for_you");
    expect(count(items, (i) => i.type === "Earrings")).toBeLessThanOrEqual(7);
    expect(count(items, (i) => i.source !== "personal")).toBeGreaterThanOrEqual(3); // exploration survives any amount of history
  });

  it("gives a visitor with one product view two personal places out of twelve", () => {
    const one = run([view("Bubble Candle", NOW - MINUTE)], { sections: ["for_you"] });
    const items = list(one, "for_you");
    expect(one.share).toBeCloseTo(0.17, 2);
    expect(one.sections[0].title).toBe("Popular and new"); // not yet called "for you"
    expect(count(items, (i) => i.source === "personal")).toBe(2);
    expect(items.filter((i) => i.source === "personal").every((i) => i.type === "Candles")).toBe(true);
  });
});

describe("what is never recommended", () => {
  const all: SectionKey[] = ["for_you", "similar", "complementary", "sellers", "new", "popular", "search"];
  const everything = (result: Result) => result.sections.flatMap((s) => s.items.map((i) => i.id));

  it("products in the cart, bought, just removed, ignored or already on the page", () => {
    const carted = product("Turquoise Stud Earrings").id;
    const bought = product("Amethyst Stud Earrings").id;
    const removed = product("Moonstone Stud Earrings").id;
    const ignored = product("Garnet Stud Earrings").id;
    const onPage = product("Opal Stud Earrings").id;
    const result = run(
      [
        ...silverEarringsVisit(NOW - 60 * MINUTE),
        checkout("checkout_completed", ["Amethyst Stud Earrings"], NOW - 50 * MINUTE),
        addToCart("Moonstone Stud Earrings", NOW - 40 * MINUTE),
        removeFromCart("Moonstone Stud Earrings", NOW - 30 * MINUTE),
      ],
      { sections: all, ignored: [ignored], exclude: [onPage] },
    );
    const shown = everything(result);
    expect(shown.length).toBeGreaterThan(40);
    for (const id of [carted, bought, removed, ignored, onPage]) expect(shown, byId(id).title).not.toContain(id);
  });

  it("the cart the storefront reports wins over our own record", () => {
    const candle = product("Bubble Candle").id;
    const result = run(silverEarringsVisit(NOW - 60 * MINUTE), { sections: all, cartIds: [candle] });
    expect(everything(result)).not.toContain(candle);
    expect(everything(result)).toContain(product("Turquoise Stud Earrings").id); // no longer in the cart, so allowed again
  });

  it("the same product twice on one page", () => {
    for (const placement of ["home", "product", "collection", "cart", "search"] as const) {
      const result = run([...silverEarringsVisit(NOW - 60 * MINUTE), search("bamboo", NOW - 5 * MINUTE)], {
        placement,
        productId: placement === "product" ? product("Turquoise Ring").id : null,
        collectionTitle: placement === "collection" ? "Candles" : null,
      });
      const shown = everything(result);
      expect(new Set(shown).size, placement).toBe(shown.length);
      expect(result.sections.map((s) => s.key)).toEqual(DEFAULT_SECTIONS[placement].filter((key) => result.sections.some((s) => s.key === key)));
    }
  });

  it("products that are not available", () => {
    const rows: ProductRow[] = ROWS.map((row) => (row.vendor === "Ashnur" ? { ...row, available: false } : row));
    const index = buildIndex(rows, [], NOW);
    const result = recommend(index, buildProfile([view("Bubble Candle", NOW - MINUTE)], index, { now: NOW }), { placement: "home", now: NOW, sections: all });
    expect(result.sections.flatMap((s) => s.items).some((i) => i.vendor === "Ashnur")).toBe(false);
  });
});

describe("the lists", () => {
  it("similar: on a product page, the same type and stone first, other sellers included", () => {
    const here = product("Turquoise Ring");
    const result = run([], { placement: "product", productId: here.id });
    const similar = list(result, "similar");
    expect(result.sections.map((s) => s.title)).toEqual(["Similar products", "Goes well with this", "More from Art Palace"]);
    expect(similar.slice(0, 5).every((i) => i.type === "Rings")).toBe(true);
    expect(similar[0].vendor).toBe("Art Palace"); // sterling silver rings are closest …
    expect(new Set(similar.slice(0, 8).map((i) => i.vendor)).size).toBeGreaterThanOrEqual(3); // … but three sellers share the first places
    expect(similar.some((i) => i.title === "Turquoise Bead Necklace")).toBe(true); // same stone, different type
    expect(similar.map((i) => i.id)).not.toContain(here.id);
    expect(similar[0].reason).toBe(`Like "Turquoise Ring 925 Sterling Silver for Women"`);
    expectSellerRules(result);
  });

  it("similar: elsewhere, based on the last five products viewed, never repeating them", () => {
    const viewed = ["Bubble Candle", "Rose Ball Candle", "Turquoise Ring", "Organic Cotton", "Handmade Paper Journal", "Wooden Chess"];
    const result = run(viewed.map((t, i) => view(t, NOW - (10 - i) * MINUTE)), { sections: ["similar"] });
    const items = list(result, "similar");
    expect(result.sections[0].title).toBe("Based on your recent browsing");
    for (const t of viewed) expect(titles(items)).not.toContain(product(t).title);
    // The latest view counts most, so its neighbours lead; older views still get places.
    expect(items[0].type).toBe("Toys & Games");
    const types = new Set(items.map((i) => i.type));
    for (const type of ["Toys & Games", "Journals & Notebooks", "Tote Bags", "Rings"]) expect(types).toContain(type);
    expect(run([], { sections: ["similar"] }).sections).toEqual([]); // nothing viewed: no list
  });

  it("complementary: what goes with the product, matching metal and stone first", () => {
    const result = run([], { placement: "product", productId: product("Turquoise Stud Earrings").id });
    const items = list(result, "complementary");
    expect(items[0]).toMatchObject({ title: expect.stringContaining("Turquoise Pendant Necklace"), source: "complement" });
    expect(items.every((i) => ["Necklaces & Pendants", "Jewellery Sets", "Bracelets", "Rings"].includes(i.type))).toBe(true);
    expect(items.some((i) => i.type === "Earrings")).toBe(false);

    const cart = run([addToCart("Bubble Candle", NOW - MINUTE)], { placement: "cart" });
    expect(cart.sections[0]).toMatchObject({ key: "complementary", title: "Goes well with your cart" });
    expect(list(cart, "complementary").every((i) => ["Home Decor", "Gift Sets", "Kitchen & Dining"].includes(i.type))).toBe(true);
    expect(run([], { placement: "cart", sections: ["complementary"] }).sections).toEqual([]); // empty cart
  });

  it("more from this seller: only that seller, closest to the product first", () => {
    const here = product("Amethyst Bead Bracelet");
    const items = list(run([], { placement: "product", productId: here.id, sections: ["more_from_seller"] }), "more_from_seller");
    expect(items.length).toBe(INDEX.sellerSize.get("Pyramid and Precious")! - 1);
    expect(items.every((i) => i.vendor === "Pyramid and Precious")).toBe(true);
    expect(items[0].type).toBe("Bracelets");
  });

  it("sellers you like: unseen products of those sellers, the favourite getting more places", () => {
    const result = run(silverEarringsVisit(NOW - 60 * MINUTE), { sections: ["sellers"] });
    const items = list(result, "sellers");
    const perSeller = sellerSpread(items).sellers;
    expect(Object.keys(perSeller).sort()).toEqual(["Art Palace", "Wear Zing"]);
    expect(perSeller["Art Palace"]).toBeGreaterThan(perSeller["Wear Zing"]);
    expect(titles(items)).not.toContain(product("Amethyst Drop Earrings").title); // already seen
    expect(run([], { sections: ["sellers"] }).sections).toEqual([]); // no seller liked yet

    // On the home page the lists above it have already used some of the favourite seller's products: it still leads this one.
    const home = list(run(silverEarringsVisit(NOW - 60 * MINUTE)), "sellers");
    expect(home[0].vendor).toBe("Art Palace");
    expect(sellerSpread(home).sellers["Art Palace"]).toBeGreaterThan(sellerSpread(home).sellers["Wear Zing"]);
  });

  it("new: only products on sale for under 30 days, matching ones first", () => {
    const result = run(silverEarringsVisit(NOW - 60 * MINUTE), { sections: ["new"] });
    const items = list(result, "new");
    expect(result.sections[0].title).toBe("New, and matching your interests");
    expect(items.length).toBeGreaterThanOrEqual(8);
    for (const item of items) expect((NOW - byId(item.id).since) / DAY).toBeLessThan(30);
    expect(byId(items[0].id).category).toBe("Jewellery");
    expect(run([], { sections: ["new"] }).sections[0].title).toBe("New arrivals");
    expectSellerRules(result);
  });

  it("popular: in the collection being viewed, or in the visitor's own top types", () => {
    const candles = run([], { placement: "collection", collectionTitle: "Candles" });
    expect(candles.sections[0]).toMatchObject({ key: "popular", title: "Popular in Candles" });
    expect(list(candles, "popular")[0].title).toBe("Bubble Candle"); // the one buyers looked at
    expect(list(candles, "popular").every((i) => i.type === "Candles")).toBe(true);

    const jewellery = run([], { placement: "collection", collectionTitle: "Jewellery" });
    expect(jewellery.sections[0].title).toBe("Popular in Jewellery");
    expectSellerRules(jewellery);

    const mine = run(silverEarringsVisit(NOW - 60 * MINUTE), { sections: ["popular"] });
    expect(mine.sections[0].title).toBe("Popular in Earrings");
    expect(list(mine, "popular")[0].title).toContain("Turquoise Drop Earrings");

    expect(run([], { sections: ["popular"] }).sections[0].title).toBe("Popular right now");
    expect(run([], { placement: "collection", collectionTitle: "Zzz Unknown" }).sections[0].title).toBe("Popular right now");
  });

  it("search: every recent search gets its turn, a typing slip still matches, the latest search leads", () => {
    const result = run([search("bamboo", NOW - 3 * MINUTE), search("earings", NOW - MINUTE)], { placement: "search" });
    const items = list(result, "search");
    expect(result.sections[0]).toMatchObject({ key: "search", title: "Related to your searches" });
    expect(items[0].reason).toBe(`Matches your search "earings"`);
    expect(items[0].type).toBe("Earrings");
    // Every bamboo product comes from one seller, so the earlier search gets that seller's three places.
    const bamboo = items.filter((i) => i.reason.includes("bamboo"));
    expect(bamboo).toHaveLength(3);
    expect(bamboo.every((i) => i.title.toLowerCase().includes("bamboo"))).toBe(true);
    expect(items.indexOf(bamboo[0])).toBeLessThan(4); // it takes its turn early, not after the latest search is used up
    expect(count(items, (i) => i.reason.includes("earings"))).toBe(9);
    expectSellerRules(result);
  });

  it("search: prefers products matching all the words, and falls back to the kind of product searched for", () => {
    const both = list(run([search("turquoise ring", NOW)], { placement: "search" }), "search");
    expect(both[0].title).toBe("Turquoise Ring 925 Sterling Silver for Women");

    const none = run([search("zircon tiara", NOW)], { placement: "search", sections: ["search"] });
    expect(none.sections).toEqual([]);
    const kind = list(run([search("xyz bracelets", NOW)], { placement: "search", sections: ["search"] }), "search");
    expect(kind.length).toBeGreaterThan(3);
    expect(kind.every((i) => i.type === "Bracelets")).toBe(true);
  });
});

describe("robustness", () => {
  it("answers the same question the same way", () => {
    const events = [...silverEarringsVisit(NOW - 60 * MINUTE), search("bamboo", NOW - 5 * MINUTE)];
    expect(run(events)).toEqual(run(events));
  });

  it("respects the size asked for", () => {
    expect(list(run([], { limit: 4 }), "for_you")).toHaveLength(4);
    expect(list(run([], { limit: 500 }), "for_you")).toHaveLength(24);
    expect(list(run([], { limit: 0 }), "for_you")).toHaveLength(1);
    const eight = run(silverEarringsVisit(NOW - 60 * MINUTE), { limit: 8 });
    expect(sellerSpread(list(eight, "for_you")).most).toBeLessThanOrEqual(sellerLimit(8)); // 2 of 8
  });

  it("leaves a list short rather than break the seller rules, but never too short to show", () => {
    // Nine candles, eight of them from one seller.
    const answer = run([], { placement: "collection", collectionTitle: "Candles" });
    const candles = list(answer, "popular");
    expect(candles).toHaveLength(4);
    expect(sellerSpread(candles).sellers).toEqual({ Ashnur: 3, "The Bamboo Bae": 1 });
    expect(answer.sections[0].toppedUp).toBe(true); // and says so
    expect(run([]).sections.some((s) => s.toppedUp)).toBe(false); // ordinary lists never need it

    // A shop with a single seller still gets a list.
    const solo = buildIndex(ROWS.filter((row) => row.vendor === "Ashnur"), [], NOW);
    const result = recommend(solo, buildProfile([], solo, { now: NOW }), { placement: "home", now: NOW });
    expect(result.sections[0]).toMatchObject({ key: "for_you", toppedUp: true });
    expect(result.sections[0].items).toHaveLength(4);
  });

  it("returns nothing for an empty catalogue or an unknown product", () => {
    const empty = buildIndex([], [], NOW);
    expect(recommend(empty, buildProfile([], empty, { now: NOW }), { placement: "home", now: NOW }).sections).toEqual([]);
    expect(run([], { placement: "product", productId: "424242" }).sections).toEqual([]);
  });

  it("ignores events about products it does not know", () => {
    const result = run([event("product_viewed", NOW, { productId: "424242" }), event("product_added_to_cart", NOW, { productId: "424243" })]);
    expect(result.share).toBe(0);
    expect(list(result, "for_you")).toHaveLength(12);
  });

  it("ranks a catalogue the size of Setu Store's in a few milliseconds", () => {
    // 6,000 products: the fixture repeated, with one seller holding most of it, as on the live store.
    const rows: ProductRow[] = [];
    for (let copy = 0; rows.length < 6000; copy++) {
      for (const row of ROWS) rows.push({ ...row, id: String(100_000 + rows.length), handle: `${row.handle}-${copy}`, vendor: copy % 3 === 0 ? row.vendor : "Art Palace" });
    }
    const index = buildIndex(rows, [], NOW);
    const events = silverEarringsVisit(NOW - 60 * MINUTE).map((e) => (e.productId ? { ...e, productId: String(100_000 + Number(e.productId) - 1001) } : e));
    const profile = buildProfile(events, index, { now: NOW });
    recommend(index, profile, { placement: "home", now: NOW, seed: "warm-up" });

    const started = performance.now();
    const runs = 5;
    let result!: Result;
    for (let i = 0; i < runs; i++) result = recommend(index, profile, { placement: "home", now: NOW, seed: `visitor-${i}` });
    const each = (performance.now() - started) / runs;
    console.log(`ranking 6,000 products, four lists: ${each.toFixed(1)} ms per request`);

    expect(result.sections.map((s) => s.key)).toEqual(["for_you", "similar", "sellers", "new"]);
    expectSellerRules(result);
    expect(each).toBeLessThan(400); // generous: shared CI machines are slow
  });
});

describe("searching by a seller's name", () => {
  it("finds that seller's products, after products with the word in their own title", () => {
    const bySeller = list(run([search("pyramid", NOW)], { placement: "search", sections: ["search"], limit: 24 }), "search");
    expect(bySeller.length).toBeGreaterThan(0);
    expect(bySeller.every((i) => i.vendor === "Pyramid and Precious")).toBe(true);

    const index = INDEX;
    expect(index.bySellerToken.get("bamboo")!.length).toBe(8);
    expect(index.byToken.get("bamboo")!.length).toBe(5);
  });
});
