/**
 * The setting in force since 15 Dec 2026 (owner's decision): no limits per
 * seller. A list holds the best products, whoever sells them, even when that
 * means many from one seller. Everything else still applies: nothing from the
 * cart, no repeats on a page, variety of product kinds, exploration.
 *
 * The rules that spread places across sellers are still in the code behind one
 * switch (SELLER_SPREAD in config) and are tested in rank.test.ts and journeys.test.ts.
 */
import { describe, expect, it } from "vitest";
import { buildIndex } from "../../app/lib/discovery/reco/catalogue";
import { SELLER_SPREAD } from "../../app/lib/discovery/reco/config";
import { buildProfile, type EventRow } from "../../app/lib/discovery/reco/profile";
import { recommend, sellerSpread, type Context, type Reco, type Result, type SectionKey } from "../../app/lib/discovery/reco/rank";
import { DAY, INDEX, MINUTE, NOW, POPULARITY, ROWS, SPREAD_INDEX, addToCart, product, search, silverEarringsVisit, view } from "./fixtures/catalogue";

const run = (events: EventRow[], ctx: Partial<Context> = {}): Result =>
  recommend(INDEX, buildProfile(events, INDEX, { now: ctx.now ?? NOW, sessionId: "another-visit" }), { placement: "home", now: NOW, seed: "visitor-1", ...ctx });
const list = (result: Result, key: SectionKey): Reco[] => result.sections.find((s) => s.key === key)?.items ?? [];
const count = (items: Reco[], test: (item: Reco) => boolean) => items.filter(test).length;
const ALL: SectionKey[] = ["for_you", "similar", "complementary", "new", "popular", "search"];

/** Someone who only ever looks at one large seller's earrings. */
const artPalaceEarrings = INDEX.available.filter((p) => p.vendor === "Art Palace" && p.type === "Earrings");
const fan = artPalaceEarrings.slice(0, 4).map((p, i) => view(p.title, NOW - (30 - i) * MINUTE));

describe("no limits per seller", () => {
  it("is the setting in force", () => {
    expect(SELLER_SPREAD).toBe(false);
    expect(run(fan).sections).toEqual(run(fan, { sellerSpread: false }).sections);
    expect(run(fan).sections).not.toEqual(run(fan, { sellerSpread: true }).sections);
  });

  it("gives a visitor the best matches even when one seller makes nearly all of them", () => {
    expect(artPalaceEarrings.length).toBeGreaterThan(8); // the fixture has enough for this test to mean something
    const home = list(run(fan), "for_you");
    expect(home).toHaveLength(12);
    const personal = home.filter((i) => i.source === "personal");
    // Every personal place goes to the best match; with the limits on, this seller got 3 of 12 and 2 of the first 8.
    expect(count(personal, (i) => i.vendor === "Art Palace")).toBeGreaterThan(3);
    expect(sellerSpread(home).mostInFirstSlots).toBeGreaterThan(2);
    const limited = list(run(fan, { sellerSpread: true }), "for_you");
    expect(count(home, (i) => i.vendor === "Art Palace")).toBeGreaterThan(count(limited, (i) => i.vendor === "Art Palace"));
    // Best first: among the personal places, no later one scores higher than an earlier one.
    for (let i = 1; i < personal.length; i++) expect(personal[i].score).toBeLessThanOrEqual(personal[i - 1].score);
  });

  it("applies to every list: similar, goes-with, new, popular and search", () => {
    const ring = product("Turquoise Ring");
    const onProduct = run(fan, { placement: "product", productId: ring.id });
    const similar = list(onProduct, "similar");
    expect(similar.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < similar.length; i++) expect(similar[i].score).toBeLessThanOrEqual(similar[i - 1].score); // by likeness alone
    for (const key of ["similar", "complementary", "new", "popular", "search"] as SectionKey[]) {
      const result = run([...fan, search("silver earrings", NOW - 5 * MINUTE)], { sections: [key], productId: key === "similar" || key === "complementary" ? ring.id : null });
      for (const section of result.sections) expect(section.toppedUp, `${key}: nothing to loosen, so never "topped up"`).toBeUndefined();
    }
    const found = list(run([search("earrings", NOW - 5 * MINUTE)], { placement: "search" }), "search");
    expect(sellerSpread(found).most).toBeGreaterThan(3); // most earrings in the fixture are one seller's
  });

  it("shows a first-time visitor the most popular and newest products, best first, without taking turns", () => {
    const home = list(run([]), "for_you");
    expect(home).toHaveLength(12);
    expect(home.every((i) => i.source === "popular" || i.source === "new")).toBe(true);
    for (let i = 1; i < home.length; i++) expect(home[i].score).toBeLessThanOrEqual(home[i - 1].score);
    // The products other buyers looked at most lead, whoever sells them.
    const top = [...INDEX.available].sort((a, b) => b.popularity - a.popularity).slice(0, 3).map((p) => p.id);
    expect(home.slice(0, 6).map((i) => i.id)).toEqual(expect.arrayContaining(top));
    // Equally good products still change places between days and visitors.
    expect(list(run([], { now: NOW + DAY }), "for_you").map((i) => i.id)).not.toEqual(home.map((i) => i.id));
    expect(list(run([], { seed: "visitor-2" }), "for_you").map((i) => i.id)).not.toEqual(home.map((i) => i.id));
    expect(list(run([]), "for_you").map((i) => i.id)).toEqual(home.map((i) => i.id)); // steady within the day
  });

  it("no longer marks a large seller's products down for the size of its catalogue", () => {
    // Jewellery in the fixture: 15 points for Art Palace's earrings, 9 for Urban Store's necklace, 3 for a small seller's bracelet.
    expect(product("Turquoise Drop Earrings").popularity).toBe(1);
    expect(product("Gold Tone Herringbone").popularity).toBeCloseTo(0.6, 5); // 9 of 15, by views alone
    expect(product("Amethyst Bead Bracelet").popularity).toBeCloseTo(0.2, 5); // 3 of 15
    // With spreading on, the same figures are adjusted for catalogue size.
    expect(SPREAD_INDEX.byId.get(product("Gold Tone Herringbone").id)!.popularity).toBeCloseTo(0.85, 2);
    expect(buildIndex(ROWS, POPULARITY, NOW).byId.get(product("Gold Tone Herringbone").id)!.popularity).toBeCloseTo(0.6, 5);
  });

  it("counts a new kind of product as 'something different', not a new seller", () => {
    const result = run(silverEarringsVisit(NOW - 2 * 60 * MINUTE), { sections: ALL });
    const explore = result.sections.flatMap((s) => s.items).filter((i) => i.source === "explore");
    expect(explore.length).toBeGreaterThan(0);
    expect(explore.every((i) => i.reason.startsWith("Something different:"))).toBe(true);
  });

  it("keeps everything else: nothing from the cart, no repeats, variety of kinds, exploration, the lists about sellers", () => {
    const earrings = artPalaceEarrings.slice(0, 3);
    const events = [...fan, addToCart(earrings[0].title, NOW - 4 * MINUTE)];
    const result = run(events);
    const shown = result.sections.flatMap((s) => s.items);
    expect(new Set(shown.map((i) => i.id)).size).toBe(shown.length);
    expect(shown.map((i) => i.id)).not.toContain(earrings[0].id);
    for (const item of shown) expect(INDEX.byId.get(item.id)!.available).toBe(true);

    const home = list(result, "for_you");
    expect(count(home, (i) => i.type === "Earrings")).toBeLessThanOrEqual(Math.floor(0.6 * 12)); // no single kind fills the row
    expect(count(home, (i) => i.source !== "personal")).toBeGreaterThanOrEqual(3); // at least 2 in 10 places for discovery
    expect(result.sections.map((s) => s.key)).toContain("sellers"); // "More from sellers you like" is still there
    expect(list(result, "sellers").every((i) => i.vendor === "Art Palace")).toBe(true);
  });

  it("still handles a shop with one seller, and an empty one", () => {
    const solo = buildIndex(ROWS.filter((row) => row.vendor === "Ashnur"), [], NOW);
    const answer = recommend(solo, buildProfile([], solo, { now: NOW }), { placement: "home", now: NOW });
    expect(answer.sections[0].items.length).toBeGreaterThanOrEqual(4);
    expect(answer.sections[0].toppedUp).toBeUndefined();
    const empty = buildIndex([], [], NOW);
    expect(recommend(empty, buildProfile([], empty, { now: NOW }), { placement: "home", now: NOW }).sections).toEqual([]);
  });
});
