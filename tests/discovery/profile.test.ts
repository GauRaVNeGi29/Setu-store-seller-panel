/**
 * The interest profile: weights, fading, the visit in progress, and the
 * guards from the proposal. Pure functions on a fixture catalogue.
 */
import { describe, expect, it } from "vitest";
import { buildProfile, decay, topValues, type EventRow } from "../../app/lib/discovery/reco/profile";
import {
  DAY,
  INDEX,
  MINUTE,
  NOW,
  addToCart,
  checkout,
  event,
  product,
  removeFromCart,
  search,
  sellerPage,
  silverEarringsVisit,
  view,
} from "./fixtures/catalogue";

const profile = (events: EventRow[], now = NOW, sessionId: string | null = "another-visit") => buildProfile(events, INDEX, { now, sessionId });
const score = (p: ReturnType<typeof profile>, dim: Parameters<typeof topValues>[1], value: string) => p.scores[dim].get(value) ?? 0;

describe("fading", () => {
  it("halves a score in 7 days and leaves 0.906 after one", () => {
    expect(decay(7 * DAY)).toBeCloseTo(0.5, 5);
    expect(decay(DAY)).toBeCloseTo(0.906, 3);
    expect(decay(0)).toBe(1);
  });

  it("weighs a three-week-old view at an eighth of today's", () => {
    const old = profile([view("Turquoise Ring", NOW - 21 * DAY)]);
    expect(score(old, "type", "Rings")).toBeCloseTo(0.125, 3);
    expect(old.n).toBeCloseTo(0.125, 3);
  });
});

describe("the proposal's worked example", () => {
  // Searches "silver earrings", views three silver earring products (two of them
  // Art Palace's), visits the Art Palace storefront, adds one pair to the cart.
  const thatDay = profile(silverEarringsVisit(NOW));

  it("scores earrings 2 + 3 + 4 = 9, silver 9 and the seller 2 views + 1 visit + 4 cart = 7", () => {
    expect(score(thatDay, "type", "Earrings")).toBeCloseTo(9.0, 1);
    expect(score(thatDay, "category", "Jewellery")).toBeCloseTo(9.0, 1);
    expect(score(thatDay, "material", "Sterling Silver")).toBeCloseTo(9.0, 1);
    expect(score(thatDay, "seller", "Art Palace")).toBeCloseTo(7.0, 1);
  });

  it("one day later the scores are 8.15 and 6.34", () => {
    const nextDay = profile(silverEarringsVisit(NOW), NOW + DAY);
    expect(score(nextDay, "type", "Earrings")).toBeCloseTo(8.15, 1);
    expect(score(nextDay, "material", "Sterling Silver")).toBeCloseTo(8.15, 1);
    expect(score(nextDay, "seller", "Art Palace")).toBeCloseTo(6.34, 1);
  });

  it("makes 67% of a list personal; a single product view makes 17%", () => {
    expect(thatDay.n).toBeCloseTo(10, 1); // search 2 + three views 3 + seller visit 1 + cart 4
    expect(thatDay.share).toBeCloseTo(0.67, 2);
    expect(profile([view("Turquoise Ring", NOW)]).share).toBeCloseTo(0.17, 2);
    expect(profile([]).share).toBe(0);
  });

  it("remembers what was viewed, searched and carted", () => {
    expect(thatDay.viewed.map((id) => INDEX.byId.get(id)!.title.split(" 925")[0])).toEqual([
      "925 Sterling Silver Minimalist Stud Earrings".split(" 925")[0],
      "Amethyst Drop Earrings",
      "Turquoise Stud Earrings",
    ]);
    expect(thatDay.searches).toEqual(["silver earrings"]);
    expect(thatDay.cart).toEqual([product("Turquoise Stud Earrings").id]);
    expect(thatDay.scores.keyword.get("silver earrings")).toBeCloseTo(2, 1);
    expect(thatDay.positives).toBe(6);
  });

  it("counts 'silver' in a search towards sterling silver and silver plate, but '925' only towards sterling", () => {
    const silver = profile([search("silver ring", NOW)]);
    expect([...silver.scores.material.keys()].sort()).toEqual(["Silver Plated", "Silver Tone", "Sterling Silver"]);
    const sterling = profile([search("925 ring", NOW)]);
    expect([...sterling.scores.material.keys()]).toEqual(["Sterling Silver"]);
  });
});

describe("the visit in progress", () => {
  it("counts double, without making us think we know more", () => {
    const during = profile(silverEarringsVisit(NOW, "this-visit"), NOW, "this-visit");
    expect(score(during, "type", "Earrings")).toBeCloseTo(18, 1);
    expect(during.n).toBeCloseTo(10, 1);
  });

  it("is the latest visit when the storefront does not say, as long as it is still warm", () => {
    const events = silverEarringsVisit(NOW - 5 * MINUTE, "this-visit");
    expect(score(buildProfile(events, INDEX, { now: NOW }), "type", "Earrings")).toBeCloseTo(18, 0);
    expect(score(buildProfile(events, INDEX, { now: NOW + 2 * 60 * MINUTE }), "type", "Earrings")).toBeCloseTo(9, 0);
  });

  it("lets today's interest overtake a stronger one from three weeks ago", () => {
    const p = profile(
      [
        ...["Organic Cotton", "Jute Shopping", "Recycled Cotton", "Canvas Tote Bag"].map((t, i) => view(t, NOW - 21 * DAY + i * MINUTE)),
        addToCart("Organic Cotton", NOW - 21 * DAY + 10 * MINUTE),
        view("Handmade Paper Journal", NOW - 3 * MINUTE, { sessionId: "this-visit" }),
        view("Handmade Paper Notebook", NOW - MINUTE, { sessionId: "this-visit" }),
      ],
      NOW,
      "this-visit",
    );
    expect(score(p, "type", "Tote Bags")).toBeCloseTo(1.0, 1); // (4 views + cart 4) × 1/8
    expect(score(p, "type", "Journals & Notebooks")).toBeCloseTo(4.0, 1); // 2 views × 2
    expect([...p.scores.type.keys()][0]).toBe("Journals & Notebooks");
  });
});

describe("event weights", () => {
  it("counts a repeat view at half, at most three times", () => {
    const views = Array.from({ length: 6 }, (_, i) => view("Turquoise Ring", NOW - (10 - i) * MINUTE));
    const p = profile(views);
    expect(score(p, "type", "Rings")).toBeCloseTo(1 + 3 * 0.5, 1);
    expect(p.n).toBeCloseTo(2.5, 1);
    expect(p.viewed).toEqual([product("Turquoise Ring").id]);
  });

  it("adds 4 for a cart, 5 for a checkout and 8 for an order, on every product of the order", () => {
    const p = profile([
      addToCart("Bubble Candle", NOW - 30 * MINUTE),
      checkout("checkout_started", ["Bubble Candle", "Rose Ball Candle"], NOW - 20 * MINUTE),
      checkout("checkout_completed", ["Bubble Candle", "Rose Ball Candle"], NOW - 10 * MINUTE),
    ]);
    expect(score(p, "type", "Candles")).toBeCloseTo(4 + 5 + 5 + 8 + 8, 0);
    expect(score(p, "seller", "Ashnur")).toBeCloseTo(30, 0);
    expect(p.n).toBeCloseTo(4 + 5 + 8, 0); // once per action, not per product
    expect(p.purchased.sort()).toEqual([product("Bubble Candle").id, product("Rose Ball Candle").id].sort());
    expect(p.cart).toEqual([]); // bought, so no longer in the cart
  });

  it("takes 2 off the product and 1 off its attributes on a removal, and never goes below zero", () => {
    const p = profile([addToCart("Turquoise Ring", NOW - 5 * MINUTE), removeFromCart("Turquoise Ring", NOW)]);
    expect(score(p, "type", "Rings")).toBeCloseTo(3, 1); // 4 − 1
    expect(p.cart).toEqual([]);
    expect(p.removed).toEqual([product("Turquoise Ring").id]);
    expect(p.n).toBeCloseTo(4, 1); // a removal does not make us know less

    // One "no" with nothing before it does not turn a category negative.
    const onlyRemoved = profile([removeFromCart("Turquoise Ring", NOW)]);
    expect(score(onlyRemoved, "type", "Rings")).toBe(0);
    expect(onlyRemoved.scores.type.size).toBe(0);

    // Put back: no longer "just removed".
    const back = profile([addToCart("Turquoise Ring", NOW - 9 * MINUTE), removeFromCart("Turquoise Ring", NOW - 5 * MINUTE), addToCart("Turquoise Ring", NOW)]);
    expect(back.removed).toEqual([]);
    // And eight days on the removal is forgotten.
    expect(profile([addToCart("Turquoise Ring", NOW - 5 * MINUTE), removeFromCart("Turquoise Ring", NOW)], NOW + 8 * DAY).removed).toEqual([]);
  });

  it("takes the cart page as the truth about the cart", () => {
    const p = profile([
      addToCart("Turquoise Ring", NOW - 9 * MINUTE),
      addToCart("Bubble Candle", NOW - 8 * MINUTE),
      event("cart_viewed", NOW, { payload: { lines: [{ productId: product("Bubble Candle").id }, { productId: `gid://shopify/Product/${product("Rose Ball Candle").id}` }] } }),
    ]);
    expect(p.cart.sort()).toEqual([product("Bubble Candle").id, product("Rose Ball Candle").id].sort());
  });

  it("counts a click in search results, but not other clicks (the view that follows is counted)", () => {
    const id = product("Turquoise Ring").id;
    const p = profile([
      event("setu:product_clicked", NOW - MINUTE, { productId: id, payload: { list: "search" } }),
      event("setu:product_clicked", NOW, { productId: id, payload: { list: "collection" } }),
    ]);
    expect(score(p, "type", "Rings")).toBeCloseTo(1.5, 1);
  });

  it("adds 1 for a visit to a seller's page, once per visit", () => {
    const p = profile([sellerPage("pyramid-and-precious", NOW - 2 * MINUTE), sellerPage("pyramid-and-precious", NOW - MINUTE), sellerPage("unknown-seller", NOW)]);
    expect([...p.scores.seller]).toEqual([["Pyramid and Precious", expect.closeTo(1, 1)]]);
  });

  it("reads a collection as its type or its seller, at 0.75", () => {
    const collection = (title: string, id: string, at: number) => event("collection_viewed", at, { collectionId: id, payload: { title } });
    const p = profile([collection("Earrings", "1", NOW - 3 * MINUTE), collection("Earrings", "1", NOW - 2 * MINUTE), collection("Art Palace", "2", NOW - MINUTE), collection("New In", "3", NOW)]);
    expect(score(p, "type", "Earrings")).toBeCloseTo(0.75, 2);
    expect(score(p, "category", "Jewellery")).toBeCloseTo(0.75, 2);
    expect(score(p, "seller", "Art Palace")).toBeCloseTo(0.75, 2);
    expect(p.n).toBeCloseTo(1.5, 2); // "New In" says nothing
  });

  it("reads filters at 1.5 each: type, seller, and option or tag values", () => {
    const p = profile([
      event("setu:collection_update", NOW, {
        payload: {
          filters: [
            { k: "type", v: "Rings" },
            { k: "vendor", v: "Art Palace" },
            { k: "option:Plating", v: "18k gold" },
            { k: "tag", v: "Moonstone" },
            { k: "price", v: "500-2000" },
            { k: "available", v: "true" },
          ],
        },
      }),
    ]);
    expect(score(p, "type", "Rings")).toBeCloseTo(1.5, 2);
    expect(score(p, "seller", "Art Palace")).toBeCloseTo(1.5, 2);
    expect(score(p, "material", "Gold Plated")).toBeCloseTo(1.5, 2);
    expect(score(p, "stone", "Moonstone")).toBeCloseTo(1.5, 2);
    expect(p.n).toBeCloseTo(6, 2);
  });

  it("reads the option chosen on a product page at 0.5", () => {
    const p = profile([event("setu:variant_selected", NOW, { productId: product("Gold Plated Moonstone Ring").id, payload: { options: [{ name: "Plating", value: "Rose Gold" }, { name: "Size", value: "7" }] } })]);
    expect([...p.scores.material]).toEqual([["Rose Gold Plated", expect.closeTo(0.5, 2)]]);
  });

  it("learns nothing from page views, menu clicks or the cart page", () => {
    const p = profile([event("page_viewed", NOW - 2 * MINUTE), event("setu:nav_clicked", NOW - MINUTE, { payload: { to: "/collections/all" } }), event("cart_viewed", NOW, { payload: { lines: [] } })]);
    expect(p.n).toBe(0);
    expect(p.positives).toBe(0);
    expect(p.events).toBe(3);
  });

  it("still counts the seller of a product that is not in the catalogue copy yet", () => {
    const p = profile([event("product_viewed", NOW, { productId: "999999", seller: "Art Palace" })]);
    expect(score(p, "seller", "Art Palace")).toBeCloseTo(1, 1);
    expect(p.scores.type.size).toBe(0);
  });
});

describe("searches", () => {
  it("counts where the typing ended, not every keystroke on the way", () => {
    const typed = (query: string, at: number) => event("setu:search_update", at, { query, payload: { query, predictive: true } });
    const p = profile([typed("sil", NOW - 50_000), typed("silver", NOW - 40_000), typed("silver ear", NOW - 30_000), typed("silver earrings", NOW - 20_000), search("silver earrings", NOW)]);
    expect(p.searches).toEqual(["silver earrings"]);
    expect(p.n).toBeCloseTo(2, 2);
    expect([...p.scores.keyword.keys()]).toEqual(["silver earrings"]);
  });

  it("keeps the latest three different searches in order, and counts a repeat in a later visit again", () => {
    const p = profile([
      search("bamboo", NOW - 3 * DAY, { sessionId: "a" }),
      search("turquoise ring", NOW - 2 * DAY, { sessionId: "b" }),
      search("candles", NOW - DAY, { sessionId: "c" }),
      search("bamboo", NOW, { sessionId: "d" }),
    ]);
    expect(p.searches).toEqual(["bamboo", "candles", "turquoise ring"]);
    expect(score(p, "material", "Bamboo")).toBeGreaterThan(2); // today's 2 plus what is left of the first
    expect(score(p, "stone", "Turquoise")).toBeGreaterThan(1);
    expect(score(p, "type", "Candles")).toBeGreaterThan(1.5);
  });

  it("ignores searches of one or two letters, and searches that name nothing in the catalogue", () => {
    expect(profile([search("ri", NOW)]).n).toBe(0);
    const p = profile([search("kjbc dsjmanxjsaixn", NOW - 3000), search("asdfgh", NOW - 2000), search("turqoise", NOW - 1000), search("pyramid", NOW)]);
    expect(p.searches).toEqual(["pyramid", "turqoise"]); // a typing slip of a real word and a seller's name still count
    expect(p.n).toBeCloseTo(4, 1);
  });
});

describe("housekeeping", () => {
  it("gives a new version whenever the visitor does something", () => {
    const before = profile([view("Turquoise Ring", NOW - MINUTE)]);
    const after = profile([view("Turquoise Ring", NOW - MINUTE), view("Amethyst Ring", NOW)]);
    expect(after.version).not.toBe(before.version);
    expect(profile([view("Turquoise Ring", NOW - MINUTE)]).version).toBe(before.version);
  });

  it("lists the strongest values first", () => {
    const p = profile(silverEarringsVisit(NOW));
    expect(topValues(p, "type", 2)).toEqual([{ value: "Earrings", score: expect.closeTo(9, 0) }]);
    expect(topValues(p, "seller", 3).map((v) => v.value)).toEqual(["Art Palace", "Wear Zing"]);
  });

  it("works with no events and with no catalogue", () => {
    expect(buildProfile([], null, { now: NOW })).toMatchObject({ n: 0, share: 0, viewed: [], cart: [], searches: [], lastSeenAt: null });
    expect(buildProfile(silverEarringsVisit(NOW), null, { now: NOW, sessionId: "x" }).scores.type.get("Earrings")).toBeCloseTo(2, 1); // the search alone
  });
});
