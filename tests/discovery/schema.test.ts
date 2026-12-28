import { describe, expect, it } from "vitest";
import { cleanQuery, cleanReferrer, parseBatch, splitUrl, toId } from "../../app/lib/discovery/ingest/schema";

const NOW = new Date("2026-12-11T08:00:00Z");
const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const SHOP = "seller-panel-dev.myshopify.com";

const event = (over: Record<string, unknown> = {}) => ({
  id: "sh-abc12345-0001",
  name: "product_viewed",
  ts: "2026-12-11T07:59:58Z",
  vid: VID,
  sid: SID,
  cid: "client-1",
  url: "https://seller-panel-dev.myshopify.com/products/silver-earrings?variant=5&utm_source=google&utm_campaign=winter",
  ref: "https://www.google.com/search?q=private+words",
  data: { productId: "7513594", variantId: "gid://shopify/ProductVariant/99", vendor: "Urban Store", price: 650 },
  ...over,
});
const batch = (events: unknown[], over: Record<string, unknown> = {}) => ({ v: 1, shop: SHOP, events, ...over });

describe("toId", () => {
  it("reads plain numbers, numeric text and Shopify gids", () => {
    expect(toId("123")).toBe(123n);
    expect(toId(123)).toBe(123n);
    expect(toId("gid://shopify/Product/456")).toBe(456n);
  });
  it("refuses everything else", () => {
    for (const bad of ["", "abc", "12 OR 1=1", "-5", 0, 1.5, null, undefined, {}, "99999999999999999999"]) {
      expect(toId(bad)).toBeNull();
    }
  });
});

describe("cleanQuery", () => {
  it("tidies ordinary searches", () => {
    expect(cleanQuery("  Silver   EARRINGS ")).toBe("silver earrings");
    expect(cleanQuery("x".repeat(300))).toHaveLength(100);
  });
  it("does not keep text that looks personal", () => {
    expect(cleanQuery("order for buyer@example.test")).toBeNull();
    expect(cleanQuery("call 98765 43210")).toBeNull();
    expect(cleanQuery("   ")).toBeNull();
    expect(cleanQuery(42)).toBeNull();
  });
  it("keeps product searches that contain a few digits", () => {
    expect(cleanQuery("925 silver ring 18k")).toBe("925 silver ring 18k");
  });
});

describe("addresses", () => {
  it("keeps the path and campaign tags, drops the rest of the query string", () => {
    expect(splitUrl("https://x.test/products/a?variant=1&email=a@b.test&utm_source=ig")).toEqual({
      path: "/products/a",
      utm: { source: "ig" },
    });
    expect(splitUrl("https://x.test/")).toEqual({ path: "/", utm: null });
  });
  it("refuses non-web addresses", () => {
    expect(splitUrl("javascript:alert(1)")).toBeNull();
    expect(splitUrl("not a url")).toBeNull();
  });
  it("strips the query string from referrers", () => {
    expect(cleanReferrer("https://www.google.com/search?q=secret")).toBe("https://www.google.com/search");
    expect(cleanReferrer("")).toBeNull();
  });
});

describe("parseBatch", () => {
  it("accepts a well-formed event and pulls out the indexed fields", () => {
    const result = parseBatch(batch([event()]), NOW)!;
    expect(result.shop).toBe(SHOP);
    expect(result.rejected).toBe(0);
    expect(result.events[0]).toMatchObject({
      id: "sh-abc12345-0001",
      name: "product_viewed",
      visitorId: VID,
      sessionId: SID,
      clientId: "client-1",
      customerId: null,
      path: "/products/silver-earrings",
      referrer: "https://www.google.com/search",
      utm: { source: "google", campaign: "winter" },
      productId: 7513594n,
      variantId: 99n,
      seller: "Urban Store",
    });
    expect(result.events[0].occurredAt.toISOString()).toBe("2026-12-11T07:59:58.000Z");
  });

  it("refuses bodies that are not ours", () => {
    expect(parseBatch(null, NOW)).toBeNull();
    expect(parseBatch(batch([event()], { v: 2 }), NOW)).toBeNull();
    expect(parseBatch(batch([event()], { shop: "evil.example.com" }), NOW)).toBeNull();
    expect(parseBatch(batch([]), NOW)).toBeNull();
    expect(parseBatch(batch(Array.from({ length: 21 }, (_, i) => event({ id: `sh-abc12345-${i}` }))), NOW)).toBeNull();
  });

  it("drops bad events but keeps the good ones", () => {
    const result = parseBatch(
      batch([
        event(),
        event({ id: "sh-abc12345-0002", name: "made_up_event" }),
        event({ id: "sh-abc12345-0003", vid: "not-a-uuid" }),
        event({ id: "short" }),
        event({ id: "sh-abc12345-0004", url: "javascript:alert(1)" }),
        event(), // same id twice
      ]),
      NOW,
    )!;
    expect(result.events).toHaveLength(1);
    expect(result.rejected).toBe(5);
  });

  it("uses the server clock when the browser clock is unbelievable", () => {
    const future = parseBatch(batch([event({ ts: "2030-01-01T00:00:00Z" })]), NOW)!;
    const ancient = parseBatch(batch([event({ ts: "2020-01-01T00:00:00Z" })]), NOW)!;
    const garbage = parseBatch(batch([event({ ts: "yesterday" })]), NOW)!;
    for (const r of [future, ancient, garbage]) expect(r.events[0].occurredAt).toEqual(NOW);
  });

  it("cleans the search text inside the stored payload too", () => {
    const kept = parseBatch(batch([event({ name: "search_submitted", data: { query: " Silver  Earrings " } })]), NOW)!;
    expect(kept.events[0].query).toBe("silver earrings");
    expect(kept.events[0].payload.query).toBe("silver earrings");

    const personal = parseBatch(batch([event({ name: "search_submitted", data: { query: "buyer@example.test" } })]), NOW)!;
    expect(personal.events[0].query).toBeNull();
    expect(JSON.stringify(personal.events[0].payload)).not.toContain("example.test");
  });

  it("replaces oversized payloads", () => {
    const result = parseBatch(batch([event({ data: { blob: "x".repeat(5000) } })]), NOW)!;
    expect(result.events[0].payload).toEqual({ truncated: true });
  });

  it("reads the seller from a seller page address", () => {
    const result = parseBatch(
      batch([event({ name: "page_viewed", url: "https://x.test/pages/seller-profile/urban-store", data: {} })]),
      NOW,
    )!;
    expect(result.events[0].seller).toBe("urban-store");
  });

  it("reads a logged-in customer id", () => {
    const result = parseBatch(batch([event({ cust: "gid://shopify/Customer/777" })]), NOW)!;
    expect(result.events[0].customerId).toBe(777n);
  });
});
