import { describe, expect, it } from "vitest";
import { sessionCookie, uuid, validUuid, visitorCookie } from "../../extensions/setu-recommendations-pixel/src/ids";
import { STANDARD_EVENTS, mapCustom, mapStandard } from "../../extensions/setu-recommendations-pixel/src/map";
import { EVENT_NAMES, parseBatch } from "../../app/lib/discovery/ingest/schema";

const variant = {
  id: "99",
  sku: "UE-1",
  price: { amount: 650, currencyCode: "INR" },
  product: { id: "7513594", title: "Silver Earrings", vendor: "Urban Store", type: "Earrings" },
};

describe("pixel ids", () => {
  it("makes valid, different UUIDs", () => {
    const a = uuid();
    const b = uuid();
    expect(validUuid(a)).toBe(a);
    expect(a).not.toBe(b);
  });
  it("refuses anything that is not a UUID", () => {
    for (const bad of [null, undefined, "", "abc", 5, "11111111-1111-4111-8111-11111111111Z"]) expect(validUuid(bad)).toBeNull();
  });
  it("writes first-party cookies with the right lifetimes", () => {
    expect(visitorCookie("x")).toBe("_setu_vid=x; path=/; max-age=31536000; SameSite=Lax; Secure");
    expect(sessionCookie("y")).toBe("_setu_sid=y; path=/; max-age=1800; SameSite=Lax; Secure");
  });
});

describe("pixel event mapping", () => {
  it("product view", () => {
    expect(mapStandard("product_viewed", { productVariant: variant })).toEqual({
      productId: "7513594",
      variantId: "99",
      vendor: "Urban Store",
      type: "Earrings",
      title: "Silver Earrings",
      price: 650,
      currency: "INR",
      sku: "UE-1",
    });
  });

  it("collection view keeps at most 24 distinct products", () => {
    const productVariants = Array.from({ length: 60 }, (_, i) => ({ product: { id: String(Math.floor(i / 2)) } }));
    const out = mapStandard("collection_viewed", { collection: { id: "5", title: "Earrings", productVariants } });
    expect(out.collectionId).toBe("5");
    expect(out.productIds).toHaveLength(24);
    expect(new Set(out.productIds as string[]).size).toBe(24);
  });

  it("search keeps the query and counts results, including none", () => {
    expect(mapStandard("search_submitted", { searchResult: { query: "silver", productVariants: [variant] } })).toEqual({
      query: "silver",
      resultCount: 1,
      productIds: ["7513594"],
    });
    expect(mapStandard("search_submitted", { searchResult: { query: "zzz", productVariants: [] } })).toMatchObject({
      query: "zzz",
      resultCount: 0,
    });
  });

  it("cart add and remove", () => {
    const data = { cartLine: { quantity: 3, merchandise: variant } };
    expect(mapStandard("product_added_to_cart", data)).toMatchObject({ productId: "7513594", variantId: "99", quantity: 3 });
    expect(mapStandard("product_removed_from_cart", data)).toMatchObject({ productId: "7513594", quantity: 3 });
  });

  it("checkout carries lines and totals but no buyer details", () => {
    const checkout = {
      email: "buyer@example.test",
      shippingAddress: { address1: "1 Private Road" },
      order: { id: "5001" },
      currencyCode: "INR",
      subtotalPrice: { amount: 1950 },
      lineItems: [{ quantity: 3, variant }],
    };
    const out = mapStandard("checkout_completed", { checkout });
    expect(out).toEqual({
      orderId: "5001",
      lines: [{ productId: "7513594", variantId: "99", vendor: "Urban Store", quantity: 3, price: 650 }],
      subtotal: 1950,
      currency: "INR",
    });
    expect(JSON.stringify(out)).not.toMatch(/example\.test|Private Road/);
  });

  it("survives missing data", () => {
    for (const name of STANDARD_EVENTS) {
      expect(() => mapStandard(name, undefined)).not.toThrow();
      expect(() => mapStandard(name, {})).not.toThrow();
    }
  });

  it("custom events pass small objects and drop everything else", () => {
    expect(mapCustom({ query: "ring", filters: [], sortKey: undefined })).toEqual({ query: "ring", filters: [] });
    expect(mapCustom("text")).toEqual({});
    expect(mapCustom([1, 2])).toEqual({});
    expect(mapCustom({ blob: "x".repeat(4000) })).toEqual({});
  });
});

describe("pixel and server agree", () => {
  it("every standard event the pixel sends is accepted by the server", () => {
    for (const name of STANDARD_EVENTS) expect(EVENT_NAMES.has(name)).toBe(true);
  });

  it("a mapped product view round-trips through the server's validation", () => {
    const body = {
      v: 1,
      shop: "seller-panel-dev.myshopify.com",
      events: [
        {
          id: "sh-12345678-abcd",
          name: "product_viewed",
          ts: new Date().toISOString(),
          vid: uuid(),
          sid: uuid(),
          url: "https://seller-panel-dev.myshopify.com/products/silver-earrings",
          data: mapStandard("product_viewed", { productVariant: variant }),
        },
      ],
    };
    const parsed = parseBatch(JSON.parse(JSON.stringify(body)))!;
    expect(parsed.events[0]).toMatchObject({ productId: 7513594n, variantId: 99n, seller: "Urban Store" });
  });
});
