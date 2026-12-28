/**
 * For visitors who have been here before and for logged-in customers:
 * the row of what they ordered or put in the cart, and the team's own heading
 * for a logged-in customer's main row.
 */
import { describe, expect, it } from "vitest";
import { buildProfile, type EventRow } from "../../app/lib/discovery/reco/profile";
import { recommend, withoutName, type Context, type Reco, type Result, type SectionKey } from "../../app/lib/discovery/reco/rank";
import { DAY, INDEX, MINUTE, NOW, POPULARITY, ROWS, addToCart, checkout, event, product, removeFromCart, silverEarringsVisit, view } from "./fixtures/catalogue";
import { buildIndex } from "../../app/lib/discovery/reco/catalogue";

const profileOf = (events: EventRow[]) => buildProfile(events, INDEX, { now: NOW, sessionId: "another-visit" });
const run = (events: EventRow[], ctx: Partial<Context> = {}): Result => recommend(INDEX, profileOf(events), { placement: "home", now: NOW, seed: "visitor-1", ...ctx });
const list = (result: Result, key: SectionKey): Reco[] => result.sections.find((s) => s.key === key)?.items ?? [];
const again = (events: EventRow[], ctx: Partial<Context> = {}) => run(events, { sections: ["again"], ...ctx });
const id = (title: string) => product(title).id;

const candle = "Bubble Candle";
const ring = "Turquoise Ring";
const bangle = "Brass Bangle Gold Plated";
const studs = "Turquoise Stud Earrings";

/** Ordered a candle a month ago; put a ring in the cart last week and a bangle yesterday, then left. */
const history = [
  addToCart(candle, NOW - 30 * DAY - 10 * MINUTE),
  checkout("checkout_completed", [candle], NOW - 30 * DAY),
  addToCart(ring, NOW - 7 * DAY),
  addToCart(bangle, NOW - DAY),
];

describe("what a visitor ordered or put in the cart before", () => {
  it("is remembered in the profile, latest first, an order counting as an order", () => {
    expect(profileOf(history).history).toEqual([
      { id: id(bangle), at: NOW - DAY, how: "carted" },
      { id: id(ring), at: NOW - 7 * DAY, how: "carted" },
      { id: id(candle), at: NOW - 30 * DAY, how: "ordered" },
    ]);
    expect(profileOf([]).history).toEqual([]);
    expect(profileOf([view(ring, NOW - MINUTE)]).history).toEqual([]); // looking is not wanting
  });

  it("does not forget a product because the cart was emptied or ran out, but does when they took it out themselves", () => {
    // The cart page showed an empty cart (it expired): the ring is still something they wanted.
    const expired = [...history, event("cart_viewed", NOW - 60 * MINUTE, { payload: { lines: [] } })];
    expect(profileOf(expired).cart).toEqual([]);
    expect(profileOf(expired).history.map((h) => h.id)).toEqual([id(bangle), id(ring), id(candle)]);
    // They removed the ring themselves: gone from the list. Putting it back brings it back.
    const removed = [...history, removeFromCart(ring, NOW - 30 * MINUTE)];
    expect(profileOf(removed).history.map((h) => h.id)).toEqual([id(bangle), id(candle)]);
    const back = [...removed, addToCart(ring, NOW - 10 * MINUTE)];
    expect(profileOf(back).history[0]).toEqual({ id: id(ring), at: NOW - 10 * MINUTE, how: "carted" });
    // An order they removed from a later cart stays an order.
    const reordered = [...history, addToCart(candle, NOW - 50 * MINUTE), removeFromCart(candle, NOW - 40 * MINUTE)];
    expect(profileOf(reordered).history.find((h) => h.id === id(candle))).toMatchObject({ how: "ordered" });
  });

  it("makes a row of its own, latest first, which is the one place those products are shown", () => {
    const row = again(history);
    expect(row.sections).toHaveLength(1);
    expect(row.sections[0]).toMatchObject({ key: "again", title: "Your orders and cart picks" });
    expect(list(row, "again").map((i) => [i.title, i.source, i.reason])).toEqual([
      [product(bangle).title, "carted", "Added to the cart before"],
      [product(ring).title, "carted", "Added to the cart before"],
      [product(candle).title, "ordered", "Ordered before"],
    ]);
    // Every other row keeps leaving them out, as before.
    const others = run(history, { sections: ["for_you", "similar", "new", "popular"] }).sections.flatMap((s) => s.items.map((i) => i.id));
    for (const title of [candle, ring, bangle]) expect(others).not.toContain(id(title));
  });

  it("names the row after what is in it", () => {
    expect(again([addToCart(ring, NOW - DAY)]).sections[0].title).toBe("Pick up where you left off");
    expect(again([checkout("checkout_completed", [candle], NOW - DAY)]).sections[0].title).toBe("Order again");
    expect(again(history).sections[0].title).toBe("Your orders and cart picks");
  });

  it("is empty, so the row hides, for someone with no such products", () => {
    expect(again([]).sections).toEqual([]);
    expect(again([view(ring, NOW - MINUTE), view(candle, NOW - 2 * MINUTE)]).sections).toEqual([]);
  });

  it("leaves out what is sold out, what is on the page already and, on the cart page, what is in the cart", () => {
    const titles = (result: Result) => list(result, "again").map((i) => i.title);
    expect(titles(again(history, { exclude: [id(ring)] }))).toEqual([product(bangle).title, product(candle).title]);
    expect(titles(again(history, { placement: "product", productId: id(bangle) }))).toEqual([product(ring).title, product(candle).title]);
    // The cart page tells us what is in the cart right now.
    expect(titles(again(history, { placement: "cart", cartIds: [id(bangle)] }))).toEqual([product(ring).title, product(candle).title]);
    // Elsewhere a product still in the cart is shown: a reminder.
    expect(titles(again(history))).toContain(product(bangle).title);

    const soldOut = buildIndex(ROWS.map((row) => (row.id === id(ring) ? { ...row, available: false } : row)), POPULARITY, NOW);
    const result = recommend(soldOut, buildProfile(history, soldOut, { now: NOW }), { placement: "home", now: NOW, sections: ["again"] });
    expect(result.sections[0].items.map((i) => i.id)).toEqual([id(bangle), id(candle)]);
  });

  it("holds as many as the row has places, the latest ones", () => {
    const many = INDEX.available.slice(0, 20).map((p, i) => addToCart(p.title, NOW - (i + 1) * 60 * MINUTE));
    expect(list(again(many), "again")).toHaveLength(12);
    expect(list(again(many), "again")[0].id).toBe(INDEX.available[0].id);
    expect(list(again(many, { limit: 16 }), "again")).toHaveLength(16);
  });

  it("is not part of any page's usual rows: the team adds it as a row of its own", () => {
    for (const placement of ["home", "product", "collection", "cart", "search"] as const) {
      expect(run(history, { placement, productId: id(studs) }).sections.map((s) => s.key)).not.toContain("again");
    }
    // Asked for together with the main row, neither repeats the other.
    const both = run(history, { sections: ["again", "for_you"] });
    const shown = both.sections.flatMap((s) => s.items.map((i) => i.id));
    expect(new Set(shown).size).toBe(shown.length);
  });
});

describe("the team's heading for logged-in customers", () => {
  const heading = "Picked for you, {name}";

  it("replaces the main row's heading for a logged-in customer, whatever the row holds", () => {
    const known = run(silverEarringsVisit(NOW - 2 * 60 * MINUTE), { loggedInHeading: heading });
    expect(known.sections[0]).toMatchObject({ key: "for_you", title: "Picked for you", titleWithName: heading });
    expect(known.sections[0].items).toEqual(run(silverEarringsVisit(NOW - 2 * 60 * MINUTE)).sections[0].items); // only the heading changes

    // A logged-in customer we know nothing about yet: the first-time products, under their heading.
    const fresh = run([], { loggedInHeading: heading, firstVisit: { heading: "Our favourites", productIds: [id(candle)], fill: true } });
    expect(fresh.sections[0]).toMatchObject({ title: "Picked for you", titleWithName: heading });
    expect(fresh.sections[0].items[0]).toMatchObject({ id: id(candle), source: "curated" });
  });

  it("leaves everyone else, and every other row, alone", () => {
    expect(run([]).sections[0].title).toBe("Popular and new");
    expect(run([], { loggedInHeading: null }).sections[0].titleWithName).toBeUndefined();
    expect(run([], { loggedInHeading: "   " }).sections[0].title).toBe("Popular and new");
    const result = run(silverEarringsVisit(NOW - 2 * 60 * MINUTE), { loggedInHeading: heading });
    for (const section of result.sections.slice(1)) {
      expect(section.title).not.toContain("Picked for you");
      expect(section.titleWithName).toBeUndefined();
    }
  });

  it("works without a name in it", () => {
    const plain = run([], { loggedInHeading: "  Welcome   back " });
    expect(plain.sections[0].title).toBe("Welcome back");
    expect(plain.sections[0].titleWithName).toBeUndefined();
  });

  it("reads well for a customer whose name is not known", () => {
    expect(withoutName("Picked for you, {name}")).toBe("Picked for you");
    expect(withoutName("{name}, welcome back")).toBe("Welcome back");
    expect(withoutName("Hello {name}! Your picks")).toBe("Hello! Your picks");
    expect(withoutName("For {name} and {name} only")).toBe("For and only"); // odd, but nothing breaks
    expect(withoutName("{name}")).toBe("");
    expect(run([], { loggedInHeading: "{name}" }).sections[0].title).toBe("Popular and new"); // a name alone is no heading
  });
});
