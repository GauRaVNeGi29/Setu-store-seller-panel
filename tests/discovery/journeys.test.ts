/**
 * Ten scripted buyer journeys: the proposal's exit gate for this phase
 * ("review of results for ten scripted buyer journeys; no seller above the cap").
 *
 * Each journey is a list of events, then the lists the engine gives on the
 * pages the buyer would open next. Every answer is checked against the rules;
 * each journey also checks what it is about.
 *
 * Seller spreading is switched ON here (off in config since 15 Dec 2026; the
 * setting in force is covered by tests/no-seller-limits.test.ts).
 *
 * To read the lists themselves:  REVIEW=1 npx vitest run tests/journeys.test.ts --silent=false
 */
import { afterAll, describe, expect, it } from "vitest";
import { buildProfile, type EventRow } from "../../app/lib/discovery/reco/profile";
import { recommend as engine, sellerLimit, sellerSpread, type Context, type Reco, type Result, type SectionKey } from "../../app/lib/discovery/reco/rank";
import { DAY, SPREAD_INDEX as INDEX, MINUTE, NOW, addToCart, checkout, event, product, removeFromCart, search, sellerPage, silverEarringsVisit, view } from "./fixtures/catalogue";

const recommend = (index: typeof INDEX, profile: Parameters<typeof engine>[1], ctx: Context): Result => engine(index, profile, { sellerSpread: true, ...ctx });

const SELLER_LISTS = new Set<SectionKey>(["sellers", "more_from_seller"]);
const review: string[] = [];
const toppedUp: string[] = [];
let answers = 0;

/** One page opened by the buyer: asks the engine, checks every rule, keeps the lists for the review. */
function open(journey: string, events: EventRow[], ctx: Partial<Context> = {}, sessionId = "another-visit"): Result {
  const now = ctx.now ?? NOW;
  const profile = buildProfile(events, INDEX, { now, sessionId });
  const result = recommend(INDEX, profile, { placement: "home", now, seed: journey, ...ctx });
  answers++;

  const shown = result.sections.flatMap((s) => s.items);
  // No product twice on a page, nothing unavailable, nothing in the cart or already bought.
  expect(new Set(shown.map((i) => i.id)).size, `${journey}: repeats`).toBe(shown.length);
  for (const item of shown) {
    expect(INDEX.byId.get(item.id)?.available, `${journey}: ${item.title}`).toBe(true);
    expect([...(ctx.cartIds ?? profile.cart), ...profile.purchased, ...profile.removed], `${journey}: ${item.title}`).not.toContain(item.id);
  }
  // No seller above the cap. The one exception is flagged: a list only one or two
  // sellers have anything for is topped up to four products, never further.
  for (const section of result.sections) {
    if (SELLER_LISTS.has(section.key)) continue;
    if (section.toppedUp) {
      expect(section.items.length, `${journey} / ${section.key}: topped up`).toBeLessThanOrEqual(4);
      toppedUp.push(`${journey} / ${section.title}`);
      continue;
    }
    const spread = sellerSpread(section.items);
    expect(spread.mostInFirstSlots, `${journey} / ${section.key}: first 8 places`).toBeLessThanOrEqual(2);
    expect(spread.most, `${journey} / ${section.key}: places of one seller`).toBeLessThanOrEqual(sellerLimit(ctx.limit ?? 12));
  }

  review.push(`\n### ${journey} — ${ctx.placement ?? "home"} page (${Math.round(result.share * 100)}% personal)`);
  for (const section of result.sections) {
    review.push(`${section.title}${section.toppedUp ? " (topped up to four)" : ""}:`);
    section.items.slice(0, 8).forEach((item, i) => review.push(`  ${i + 1}. ${item.title.slice(0, 52).padEnd(52)} ${item.vendor.padEnd(20)} ${item.reason}`));
  }
  return result;
}

const list = (result: Result, key: SectionKey): Reco[] => result.sections.find((s) => s.key === key)?.items ?? [];
const count = (items: Reco[], test: (item: Reco) => boolean) => items.filter(test).length;
const categoryOf = (item: Reco) => INDEX.byId.get(item.id)!.category;

afterAll(() => {
  if (process.env.REVIEW) console.log(review.join("\n"));
});

describe("ten buyer journeys", () => {
  it("1. arrives for the first time and looks around", () => {
    const name = "1. First visit";
    const home = list(open(name, []), "for_you");
    expect(home).toHaveLength(12);
    expect(new Set(home.map((i) => i.vendor)).size).toBe(10);

    const onProduct = open(name, [], { placement: "product", productId: product("Turquoise Ring").id });
    expect(onProduct.sections.map((s) => s.key)).toEqual(["similar", "complementary", "more_from_seller"]);
    expect(list(onProduct, "similar")[0].type).toBe("Rings");

    const onCollection = open(name, [], { placement: "collection", collectionTitle: "Tote Bags" });
    expect(list(onCollection, "popular")[0].title).toBe("Organic Cotton Canvas Tote Bag");
  });

  it("2. looks for silver earrings (the proposal's example) and comes back the next day", () => {
    const name = "2. Silver earrings";
    const events = silverEarringsVisit(NOW - DAY);
    const result = open(name, events);
    const forYou = list(result, "for_you");
    expect(result.share).toBeCloseTo(0.64, 1); // 67% on the day, a little less a day later
    expect(result.sections.map((s) => s.title)).toEqual(["Recommended for you", "Based on your recent browsing", "More from sellers you like", "New, and matching your interests"]);
    expect(count(forYou.slice(0, 2), (i) => i.type === "Earrings" && i.reason.includes("Sterling Silver"))).toBe(2);
    expect(count(forYou, (i) => i.type === "Earrings")).toBe(7);
    expect(count(forYou, (i) => i.vendor === "Art Palace")).toBe(3);
    expect(count(forYou, (i) => i.source === "explore")).toBe(4);
    expect(list(result, "similar").every((i) => i.source === "similar")).toBe(true);
  });

  it("3. glances at one candle and leaves", () => {
    const result = open("3. One candle", [view("Rose Ball Candle", NOW - 2 * DAY)]);
    const forYou = list(result, "for_you");
    expect(result.share).toBeLessThan(0.2);
    expect(count(forYou, (i) => i.source === "personal")).toBe(2);
    expect(count(forYou, (i) => i.type === "Candles")).toBe(2); // a nudge, not a wall of candles
    expect(list(result, "similar").slice(0, 3).every((i) => i.type === "Candles")).toBe(true);
  });

  it("4. stocks a candle and home shelf, then opens the cart", () => {
    const name = "4. Candles and home";
    const events = [
      event("collection_viewed", NOW - 50 * MINUTE, { collectionId: "7", payload: { title: "Candles" } }),
      view("Bubble Candle", NOW - 45 * MINUTE),
      view("Lavender Soy Wax Candle", NOW - 40 * MINUTE),
      view("Vanilla Soy Wax Candle", NOW - 35 * MINUTE),
      addToCart("Bubble Candle", NOW - 30 * MINUTE),
      addToCart("Lavender Soy Wax Candle", NOW - 25 * MINUTE),
      view("Cork Coasters", NOW - 20 * MINUTE),
    ];
    const home = open(name, events);
    const personal = list(home, "for_you").filter((i) => i.source === "personal");
    expect(personal.length).toBeGreaterThanOrEqual(6);
    expect(personal.slice(0, 3).every((i) => i.type === "Candles")).toBe(true);
    expect(count(personal, (i) => categoryOf(i) === "Home & Living")).toBeGreaterThanOrEqual(6);

    const cart = open(name, events, { placement: "cart" });
    expect(cart.sections.map((s) => s.key)).toEqual(["complementary", "for_you", "sellers"]);
    expect(list(cart, "complementary").every((i) => ["Home Decor", "Gift Sets", "Kitchen & Dining"].includes(i.type))).toBe(true);
    expect(sellerSpread(list(cart, "sellers")).sellers).toHaveProperty("Ashnur");
  });

  it("5. compares rings, one product page after another", () => {
    const name = "5. Comparing rings";
    const events = ["Turquoise Ring", "Moonstone Ring", "Gold Plated Moonstone Ring"].map((t, i) => view(t, NOW - (9 - 3 * i) * MINUTE));
    const result = open(name, events, { placement: "product", productId: product("Gold Plated Moonstone Ring").id }, "earlier-visit");
    const similar = list(result, "similar");
    expect(similar[0].title).toBe("Moonstone Ring 925 Sterling Silver for Women"); // same stone, same type: seen, but the closest alternative
    expect(similar.slice(0, 4).every((i) => i.type === "Rings")).toBe(true); // rings first, from three sellers
    expect(new Set(similar.slice(0, 4).map((i) => i.vendor)).size).toBe(3);
    expect(similar.some((i) => i.type !== "Rings" && i.title.includes("Moonstone"))).toBe(true); // then the same stone in other forms
    expect(list(result, "complementary").some((i) => i.reason.includes("Gold Plated Moonstone Ring"))).toBe(true);
    expect(list(result, "more_from_seller").every((i) => i.vendor === "Wear Zing")).toBe(true);

    const home = list(open(name, events, {}, "earlier-visit"), "for_you");
    expect(home[0].type).toBe("Rings");
    expect(home[0].reason).toContain("Rings");
    expect(home.slice(0, 2).map((i) => i.title)).not.toContain("Moonstone Ring 925 Sterling Silver for Women"); // seen already: new ones first
  });

  it("6. comes back three weeks later wanting something else", () => {
    const name = "6. Back after three weeks";
    const events = [
      ...["Organic Cotton", "Jute Shopping", "Recycled Cotton", "Canvas Tote Bag"].map((t, i) => view(t, NOW - 21 * DAY + i * MINUTE)),
      addToCart("Organic Cotton", NOW - 21 * DAY + 10 * MINUTE),
      removeFromCart("Organic Cotton", NOW - 21 * DAY + 20 * MINUTE),
      view("Handmade Paper Journal", NOW - 4 * MINUTE, { sessionId: "today" }),
      view("Traditional print Paper Bahi", NOW - 2 * MINUTE, { sessionId: "today" }),
    ];
    const forYou = list(open(name, events, {}, "today"), "for_you");
    const personal = forYou.filter((i) => i.source === "personal");
    expect(personal[0].type).toBe("Journals & Notebooks");
    expect(personal.every((i) => categoryOf(i) === "Stationery" || i.vendor === "JAI AMAR PAPERS")).toBe(true);
    expect(forYou.some((i) => i.type === "Tote Bags" && i.source === "personal")).toBe(false); // the old interest has faded out of the list
    const profile = buildProfile(events, INDEX, { now: NOW, sessionId: "today" });
    expect(profile.scores.type.get("Tote Bags")).toBeGreaterThan(0.5); // but is not forgotten, should they look at bags again
    // A longer list obeys the same rules at its own size.
    open(name, events, { limit: 24, sections: ["for_you"] }, "today");
  });

  it("7. adds a ring to the cart and takes it out again", () => {
    const name = "7. Changed their mind";
    const ring = product("Amethyst Ring");
    const events = [view("Amethyst Ring", NOW - 30 * MINUTE), view("Garnet Ring", NOW - 25 * MINUTE), addToCart("Amethyst Ring", NOW - 20 * MINUTE), removeFromCart("Amethyst Ring", NOW - 10 * MINUTE)];
    const result = open(name, events, { sections: ["for_you", "similar", "sellers", "new", "popular"] });
    const shown = result.sections.flatMap((s) => s.items);
    expect(shown.map((i) => i.id)).not.toContain(ring.id); // that ring is left alone for a week …
    expect(count(list(result, "for_you"), (i) => i.type === "Rings")).toBeGreaterThanOrEqual(3); // … rings as such are not
    const later = open(name, events, { now: NOW + 8 * DAY, sections: ["similar"] });
    expect(later.sections.length).toBe(1);
  });

  it("8. places an order for bracelets", () => {
    const name = "8. After an order";
    const bought = ["Amethyst Bead Bracelet", "Rose Quartz Bead Bracelet"];
    const events = [
      ...bought.map((t, i) => view(t, NOW - (60 - i) * MINUTE)),
      ...bought.map((t, i) => addToCart(t, NOW - (50 - i) * MINUTE)),
      checkout("checkout_started", bought, NOW - 40 * MINUTE),
      checkout("checkout_completed", bought, NOW - 35 * MINUTE),
    ];
    const result = open(name, events);
    expect(result.share).toBeGreaterThan(0.75); // an order tells us a lot
    const shown = result.sections.flatMap((s) => s.items.map((i) => i.title));
    for (const title of bought) expect(shown).not.toContain(product(title).title);
    const forYou = list(result, "for_you");
    expect(forYou[0]).toMatchObject({ type: "Bracelets", vendor: "Pyramid and Precious" });
    expect(count(forYou, (i) => i.source !== "personal")).toBe(3); // the most personal a list ever gets: 9 of 12
  });

  it("9. searches instead of browsing", () => {
    const name = "9. Searcher";
    const events = [search("bamboo", NOW - 9 * MINUTE), search("turquoise ring", NOW - 5 * MINUTE), search("earings", NOW - MINUTE)];
    const result = open(name, events, { placement: "search" });
    const found = list(result, "search");
    expect(result.sections.map((s) => s.key)).toEqual(["search", "for_you"]);
    expect(found[0].reason).toContain("earings");
    expect(found.some((i) => i.title === "Turquoise Ring 925 Sterling Silver for Women")).toBe(true);
    expect(count(found, (i) => i.reason.includes("bamboo"))).toBeGreaterThanOrEqual(1);
    expect(new Set(found.map((i) => i.reason)).size).toBe(3); // all three searches are represented
    expect(result.share).toBeCloseTo(0.55, 1); // three searches: 6 points
  });

  it("10. only ever looks at one seller", () => {
    const name = "10. One seller only";
    const artPalace = INDEX.available.filter((p) => p.vendor === "Art Palace");
    const events = [sellerPage("art-palace", NOW - 3 * 60 * MINUTE), ...artPalace.slice(0, 24).map((p, i) => view(p.title, NOW - (170 - 5 * i) * MINUTE))];
    const result = open(name, events);
    const forYou = list(result, "for_you");
    expect(result.share).toBeGreaterThan(0.8);
    expect(count(forYou, (i) => i.vendor === "Art Palace")).toBe(3); // however strong the preference
    expect(new Set(forYou.map((i) => i.vendor)).size).toBeGreaterThanOrEqual(6);
    // Their favourite seller still has a list of its own.
    expect(list(result, "sellers").length).toBeGreaterThanOrEqual(8);
    expect(list(result, "sellers").every((i) => i.vendor === "Art Palace")).toBe(true);
  });

  it("checked every answer against the rules", () => {
    expect(answers).toBeGreaterThanOrEqual(15);
    // The lists that had to be topped up are narrow ones: a collection or a product only one or two sellers cover.
    expect(toppedUp.length).toBeLessThanOrEqual(4);
    for (const which of toppedUp) expect(which).not.toMatch(/Recommended for you|Popular and new|New/);
  });
});
