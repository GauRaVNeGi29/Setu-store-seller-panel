/**
 * Catalogue copy against a real Postgres and a stand-in for Shopify's Admin API.
 * Product titles and types are real ones from the Setu Store catalogue.
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { catalogueOverview } from "../../app/lib/discovery/catalogue/overview.server";
import {
  assignPriceBand,
  fullSync,
  recomputePriceBands,
  syncOne,
  toRecord,
  type Graphql,
  type ShopifyProduct,
} from "../../app/lib/discovery/catalogue/sync.server";
import { deleteShop } from "../../app/lib/discovery/privacy.server";

const db = new PrismaClient();
const SHOP = "seller-panel-dev.myshopify.com";

const product = (id: number, over: Partial<ShopifyProduct> = {}): ShopifyProduct => ({
  id: `gid://shopify/Product/${id}`,
  handle: `p-${id}`,
  title: "Teardrop Turquoise Studs 925 Sterling Silver Earrings",
  vendor: "Art Palace",
  productType: "Stud/Post Earrings",
  status: "ACTIVE",
  tags: [],
  createdAt: "2026-11-20T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
  onlineStoreUrl: `https://setustore.com/products/p-${id}`,
  totalInventory: 100,
  tracksInventory: true,
  description: "",
  priceRangeV2: { minVariantPrice: { amount: String(1000 + id), currencyCode: "INR" } },
  collections: { nodes: [{ title: "925 sterling silver" }] },
  metafields: { nodes: [] },
  ...over,
});

/** A pretend Admin API holding `products`, served 50 at a time like the real one. */
function shopify(products: ShopifyProduct[], options: { refuseLabels?: boolean; fail?: boolean } = {}) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const graphql: Graphql = async (query, opts) => {
    const variables = opts?.variables ?? {};
    calls.push({ query, variables });
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    if (options.fail) return json({ errors: [{ message: "Internal error" }] });
    if (options.refuseLabels && query.includes("metafields")) {
      return json({ errors: [{ message: "Access denied for references field. Required access: `read_metaobjects` access scope." }] });
    }
    if (query.includes("DiscoveryProduct(")) {
      return json({ data: { product: products.find((p) => p.id === variables.id) ?? null } });
    }
    const start = variables.cursor ? Number(variables.cursor) : 0;
    const nodes = products.slice(start, start + 50);
    const next = start + 50;
    return json({ data: { products: { pageInfo: { hasNextPage: next < products.length, endCursor: String(next) }, nodes } } });
  };
  return { graphql, calls };
}

const attributes = async (id: number) =>
  (await db.catalogueAttribute.findMany({ where: { shop: SHOP, productId: BigInt(id) }, orderBy: [{ dimension: "asc" }, { value: "asc" }] })).map(
    (a) => `${a.dimension}:${a.value}`,
  );

beforeEach(async () => {
  await db.catalogueProduct.deleteMany();
  await db.catalogueSync.deleteMany();
});
afterAll(async () => {
  await db.catalogueProduct.deleteMany();
  await db.catalogueSync.deleteMany();
  await db.$disconnect();
});

describe("toRecord", () => {
  it("marks a product available only when active, published and in stock", () => {
    const available = (over: Partial<ShopifyProduct>) => toRecord(product(1, over))!.row.available;
    expect(available({})).toBe(true);
    expect(available({ status: "DRAFT" })).toBe(false);
    expect(available({ onlineStoreUrl: null })).toBe(false);
    // A password-protected store gives no storefront address, only the publish date.
    expect(available({ onlineStoreUrl: null, publishedAt: "2026-11-20T10:00:00Z" })).toBe(true);
    expect(available({ onlineStoreUrl: null, publishedAt: null })).toBe(false);
    expect(available({ totalInventory: 0 })).toBe(false);
    expect(available({ totalInventory: 0, tracksInventory: false })).toBe(true); // stock not tracked
  });

  it("reads the labels of Shopify's material and gemstone fields", () => {
    const record = toRecord(
      product(1, {
        title: "Aurora Earrings",
        metafields: {
          nodes: [
            { namespace: "shopify", key: "jewelry-material", value: "[]", references: { nodes: [{ displayName: "Sterling silver" }] } },
            { namespace: "shopify", key: "gemstone-type", value: "[]", references: { nodes: [{ displayName: "Amethyst" }] } },
            { namespace: "reviews", key: "rating", value: "4.5", references: null },
          ],
        },
      }),
    )!;
    expect(record.attributes.filter((a) => a.source === "metafield").map((a) => `${a.dimension}:${a.value}`)).toEqual([
      "material:Sterling Silver",
      "stone:Amethyst",
    ]);
  });

  it("refuses a product without a readable id", () => {
    expect(toRecord(product(1, { id: "nonsense" }))).toBeNull();
  });
});

describe("fullSync", () => {
  it("copies every page, with cleaned attributes", async () => {
    const catalogue = Array.from({ length: 120 }, (_, i) => product(i + 1));
    catalogue[0] = product(1, { title: "Gold Tone Herringbone Chain Necklace ― Minimalist Flat Snake", productType: "Rings", vendor: "Urban Store", tags: ["#koreanjewellery"] });
    const { graphql, calls } = shopify(catalogue);

    const result = await fullSync(db, graphql, SHOP);
    expect(result).toEqual({ products: 120, removed: 0, withoutLabels: false });
    expect(calls).toHaveLength(3); // 50 + 50 + 20
    expect(await db.catalogueProduct.count({ where: { shop: SHOP } })).toBe(120);

    const necklace = await db.catalogueProduct.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: 1n } } });
    expect(necklace).toMatchObject({ vendor: "Urban Store", rawType: "Rings", category: "Jewellery", type: "Necklaces & Pendants", available: true });
    expect(await attributes(1)).toEqual([
      "category:Jewellery",
      "material:Gold Tone",
      "price_band:low",
      "style:Korean",
      "style:Minimalist",
      "type:Necklaces & Pendants",
    ]);

    const state = await db.catalogueSync.findUniqueOrThrow({ where: { shop: SHOP } });
    expect(state).toMatchObject({ running: false, products: 120, removed: 0, lastError: null });
    expect(state.lastFullSyncAt).not.toBeNull();
  });

  it("updates changed products and removes ones that no longer exist", async () => {
    await fullSync(db, shopify([product(1), product(2), product(3)]).graphql, SHOP);

    const changed = product(2, { title: "Bubble Candle", productType: "Shaped Candle", vendor: "Ashnur", totalInventory: 0 });
    const result = await fullSync(db, shopify([product(1), changed]).graphql, SHOP);
    expect(result).toMatchObject({ products: 2, removed: 1 });

    expect(await db.catalogueProduct.count()).toBe(2);
    const candle = await db.catalogueProduct.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: 2n } } });
    expect(candle).toMatchObject({ category: "Home & Living", type: "Candles", vendor: "Ashnur", available: false });
    // Old attributes are replaced, not added to.
    expect(await attributes(2)).toEqual(["category:Home & Living", "material:Wax", "type:Candles"]);
    expect(await db.catalogueAttribute.count({ where: { productId: 3n } })).toBe(0);
  });

  it("still syncs when the store has not approved reading metaobject labels", async () => {
    const { graphql, calls } = shopify([product(1), product(2)], { refuseLabels: true });
    const result = await fullSync(db, graphql, SHOP);
    expect(result).toMatchObject({ products: 2, withoutLabels: true });
    expect(calls).toHaveLength(2); // one refused, one without labels
    expect(await db.catalogueProduct.count()).toBe(2);
  });

  it("records the error and leaves the existing copy alone when Shopify fails", async () => {
    await fullSync(db, shopify([product(1)]).graphql, SHOP);
    await expect(fullSync(db, shopify([], { fail: true }).graphql, SHOP)).rejects.toThrow("Internal error");
    expect(await db.catalogueProduct.count()).toBe(1);
    expect(await db.catalogueSync.findUniqueOrThrow({ where: { shop: SHOP } })).toMatchObject({ running: false, lastError: "Internal error" });
  });

  it("refuses to start while another sync is running, unless that one is stale", async () => {
    const now = new Date("2026-12-11T08:00:00Z");
    await db.catalogueSync.create({ data: { shop: SHOP, running: true, startedAt: new Date(now.getTime() - 60_000) } });
    await expect(fullSync(db, shopify([product(1)]).graphql, SHOP, { now: () => now })).rejects.toThrow("already running");

    await db.catalogueSync.update({ where: { shop: SHOP }, data: { startedAt: new Date(now.getTime() - 4 * 60_000) } });
    await expect(fullSync(db, shopify([product(1)]).graphql, SHOP, { now: () => now })).resolves.toMatchObject({ products: 1 });
  });

  it("a copy cut off by a restart is shown as interrupted, not as running for ever", async () => {
    await db.catalogueSync.create({ data: { shop: SHOP, running: true, startedAt: new Date(Date.now() - 30_000) } });
    expect((await catalogueOverview(db, SHOP)).sync).toMatchObject({ running: true, interrupted: false });
    await db.catalogueSync.update({ where: { shop: SHOP }, data: { startedAt: new Date(Date.now() - 10 * 60_000) } });
    expect((await catalogueOverview(db, SHOP)).sync).toMatchObject({ running: false, interrupted: true });
  });

  it("a long copy keeps saying it is alive, so a second one can't start beside it", async () => {
    let clock = Date.parse("2026-12-11T08:00:00Z");
    const seen: number[] = [];
    const many = shopify(Array.from({ length: 30 }, (_, i) => product(i + 1))).graphql;
    // Every look at the clock moves it on by ten seconds: the whole copy takes far longer than the silence allowed.
    const now = () => new Date((clock += 10_000));
    const watch = setInterval(() => void db.catalogueSync.findUnique({ where: { shop: SHOP } }).then((s) => s?.startedAt && seen.push(s.startedAt.getTime())), 5);
    await fullSync(db, many, SHOP, { now });
    clearInterval(watch);
    expect(clock - Date.parse("2026-12-11T08:00:00Z")).toBeGreaterThan(3 * 60_000);
    expect(Math.max(...seen) - Math.min(...seen)).toBeGreaterThan(3 * 60_000);
    expect(await db.catalogueSync.findUniqueOrThrow({ where: { shop: SHOP } })).toMatchObject({ running: false, products: 30 });
  });
});

describe("price bands", () => {
  it("splits each category into thirds by price, and leaves small categories as mid", async () => {
    const earrings = Array.from({ length: 9 }, (_, i) => product(i + 1)); // prices 1001…1009
    const candles = [10, 11].map((id) => product(id, { title: "Rose Candle", productType: "Floral Candle" }));
    const soldOut = product(12, { totalInventory: 0 });
    await fullSync(db, shopify([...earrings, ...candles, soldOut]).graphql, SHOP);

    const bands = await db.catalogueAttribute.findMany({ where: { dimension: "price_band" }, orderBy: { productId: "asc" } });
    expect(bands.map((b) => `${b.productId}:${b.value}`)).toEqual([
      "1:low", "2:low", "3:low", "4:mid", "5:mid", "6:mid", "7:high", "8:high", "9:high",
      "10:mid", "11:mid", // only two candles: no meaningful thirds
    ]);

    await recomputePriceBands(db, SHOP); // safe to repeat
    expect(await db.catalogueAttribute.count({ where: { dimension: "price_band" } })).toBe(11);
  });
});

describe("product webhooks", () => {
  it("re-reads one product and keeps its price band", async () => {
    await fullSync(db, shopify(Array.from({ length: 9 }, (_, i) => product(i + 1))).graphql, SHOP);
    const edited = product(1, { title: "Turquoise Boho Ring 925 Silver Adjustable Open Band", productType: "Cocktail/Statement Ring" });

    expect(await syncOne(db, shopify([edited]).graphql, SHOP, 1n)).toBe("updated");
    expect(await attributes(1)).toEqual([
      "category:Jewellery",
      "material:Sterling Silver",
      "price_band:low",
      "stone:Turquoise",
      "style:Boho",
      "style:Statement", // from Shopify's product type, "Cocktail/Statement Ring"
      "type:Rings",
    ]);
  });

  it("gives a product that arrives by webhook a price band straight away", async () => {
    const earrings = Array.from({ length: 9 }, (_, i) => product(i + 1)); // prices 1001…1009: thirds end at 1003 and 1006
    await fullSync(db, shopify(earrings).graphql, SHOP);
    const band = async (id: number) => (await attributes(id)).find((a) => a.startsWith("price_band:")) ?? null;
    const arrive = async (id: number, over: Partial<ShopifyProduct>) => syncOne(db, shopify([product(id, over)]).graphql, SHOP, BigInt(id));
    const priced = (amount: string) => ({ priceRangeV2: { minVariantPrice: { amount, currencyCode: "INR" } } });

    await arrive(20, priced("400"));
    await arrive(21, priced("1005"));
    await arrive(22, priced("9000"));
    expect([await band(20), await band(21), await band(22)]).toEqual(["price_band:low", "price_band:mid", "price_band:high"]);

    // The first products of a category have nothing to be compared with: mid, as in a full sync.
    await arrive(30, { title: "Rose Candle", productType: "Floral Candle", ...priced("250") });
    expect(await band(30)).toBe("price_band:mid");

    // Not available, or no price: no band, exactly as in a full sync.
    await arrive(31, { totalInventory: 0 });
    await arrive(32, { priceRangeV2: null });
    expect([await band(31), await band(32)]).toEqual([null, null]);

    // A price change moves the product to its new band; asking twice changes nothing.
    await arrive(22, priced("500"));
    expect(await band(22)).toBe("price_band:low");
    await assignPriceBand(db, SHOP, 22n);
    expect(await db.catalogueAttribute.count({ where: { productId: 22n, dimension: "price_band" } })).toBe(1);
  });

  it("removes a product Shopify no longer has", async () => {
    await fullSync(db, shopify([product(1), product(2)]).graphql, SHOP);
    expect(await syncOne(db, shopify([product(1)]).graphql, SHOP, 2n)).toBe("removed");
    expect(await db.catalogueProduct.count()).toBe(1);
  });

});

describe("catalogue overview", () => {
  it("reports coverage, types, sellers and the products the rules could not place", async () => {
    await fullSync(
      db,
      shopify([
        product(1),
        product(2, { vendor: "Urban Store", title: "Golden Knot Statement Ring", productType: "Rings" }),
        product(3, { vendor: "Urban Store", title: "Aurora", productType: "Jewellery" }), // jewellery, but which kind?
        product(5, { vendor: "Ashnur", title: "Bubble Candle", productType: "Shaped Candle" }),
        product(4, { status: "DRAFT" }), // not available: ignored everywhere
      ]).graphql,
      SHOP,
    );
    const view = await catalogueOverview(db, SHOP);

    expect(view).toMatchObject({ products: 5, available: 4, unplacedCount: 1 });
    expect(view.unplaced).toEqual([{ id: "3", title: "Aurora", vendor: "Urban Store", rawType: "Jewellery" }]);
    expect(view.sellers).toEqual([
      { vendor: "Urban Store", products: 2, percent: 50 },
      { vendor: "Art Palace", products: 1, percent: 25 },
      { vendor: "Ashnur", products: 1, percent: 25 },
    ]);
    const coverage = Object.fromEntries(view.coverage.map((c) => [c.dimension, c.percent]));
    // The product filed under "Jewellery" counts for its category, not for a type.
    expect(coverage).toMatchObject({ category: 100, type: 75, material: 75, style: 25, price_band: 100 });
    // Stone is a share of the three jewellery products, not of all four: one of three has one.
    expect(view.coverage.find((c) => c.dimension === "stone")).toEqual({ dimension: "stone", products: 1, of: 3, percent: 33.3 });
    expect(view.coverage.find((c) => c.dimension === "material")).toMatchObject({ products: 3, of: 4 });
    expect(view.types).toEqual(
      expect.arrayContaining([
        { category: "Jewellery", type: "Earrings", products: 1 },
        { category: "Jewellery", type: "Rings", products: 1 },
        { category: "Jewellery", type: "Other", products: 1 },
        { category: "Home & Living", type: "Candles", products: 1 },
      ]),
    );
    expect(() => JSON.stringify(view)).not.toThrow();
  });
});

describe("housekeeping", () => {
  it("erasing a shop removes its catalogue copy", async () => {
    await fullSync(db, shopify([product(1)]).graphql, SHOP);
    await deleteShop(db, SHOP, "shop/redact");
    expect(await db.catalogueProduct.count()).toBe(0);
    expect(await db.catalogueSync.count()).toBe(0);
    await db.deletionLog.deleteMany();
  });
});
