import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableVendor } from "../app/lib/vendors/vendors.server";
import { MARKET_STATUSES, SHOPIFY_STATUS_FOR, isPublished, settleWithShopify, statusFromShopify, teamMove, vendorMove, type ProductContent } from "../app/lib/products/rules";
import { changedFields, contentApproved, fingerprint, needsReview } from "../app/lib/products/content.server";
import {
  APP_NAMESPACE, ProductError, approvalChannels, configureProductCalls, deleteProduct, ensureProductDefinitions, publishTo, readProduct, readSummary,
  resetChannelCache, resetDefinitionCache, salesChannels, saveProduct, setShopifyStatus, toProductSetInput, unpublishFrom, writeStatusCopy,
} from "../app/lib/products/shopify.server";
import { fillIndex, fillSettled, indexOverview, reindexProduct, removeFromIndex } from "../app/lib/products/index.server";
import { configureProductQueue, drainProductQueue } from "../app/lib/products/queue.server";
import { checkProductWriting } from "../app/lib/products/selfcheck.server";
import { LOCATION, ONLINE, POS, fakeProductStore } from "./helpers/fake-products";

/**
 * Vendor products, step 1 (foundation): the status rules, the comparison of
 * two versions, the Shopify product layer against a stand-in, the product
 * index, the product webhook and "Read products from the store".
 * Shop = PORTAL_SHOP from vitest.config.ts.
 */

const shop = "seller-panel-dev.myshopify.com";
const who = { store: fakeProductStore(), webhook: null as null | Record<string, unknown> };
vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: "team@setustore.test" } } }, admin: { graphql: who.store.graphql } }),
    webhook: async () => ({ ...who.webhook, admin: { graphql: who.store.graphql } }),
  },
  unauthenticated: { admin: async () => { throw new Error("not used"); } },
}));
const webhook = await import("../app/routes/webhooks.products");
const vendorsPage = await import("../app/routes/app.vendors");

const db = new PrismaClient();
configureProductCalls({ pauseMs: 1 });
configureProductQueue({ debounceMs: 5, retryDelayMs: 5 });

async function cleanup() {
  await db.vendor.deleteMany({ where: { shop } }); // products, submissions and import jobs go with their vendor
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(async () => {
  await cleanup();
  who.store = fakeProductStore();
  resetChannelCache();
  resetDefinitionCache();
});
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const content = (over: Partial<ProductContent> = {}): ProductContent => ({
  title: "Ribbed Pillar Candle", descriptionHtml: "<p>Hand poured.</p>", productType: "Pillar Candle", categoryId: null, tags: ["Candles", "B2B"], handle: null,
  seoTitle: null, seoDescription: null,
  options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }],
  media: [{ url: "https://cdn.example/candle.jpg", alt: "Green candle" }],
  variants: [
    { options: ["5-49 units"], sku: "ASH-PIL-01", price: "330.00", compareAtPrice: "400.00", quantity: 50, hsCode: "340600", weight: 250, weightUnit: "GRAMS" },
    { options: ["50-99 units"], sku: "ASH-PIL-01", price: "300.00", quantity: 50, hsCode: "340600", weight: 250, weightUnit: "GRAMS" },
  ],
  metafields: [],
  ...over,
});
const save = { vendor: "Ashnur", status: "DRAFT" as const, locationId: LOCATION, writeQuantities: true };
const row = (id: bigint) => db.marketplaceProduct.findUniqueOrThrow({ where: { shop_shopifyProductId: { shop, shopifyProductId: id } } });
const num = (gid: string) => BigInt(gid.split("/").pop()!);

describe("status rules", () => {
  it("every marketplace status maps to one Shopify status; waiting and disapproved are Draft and unpublished", () => {
    expect(SHOPIFY_STATUS_FOR).toEqual({ active: "ACTIVE", unlisted: "UNLISTED", draft: "DRAFT", requires_approval: "DRAFT", disapproved: "DRAFT", archived: "ARCHIVED" });
    expect(MARKET_STATUSES.filter(isPublished)).toEqual(["active", "unlisted"]);
    expect((["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"] as const).map(statusFromShopify)).toEqual(["active", "draft", "archived", "unlisted"]);
  });

  it("a vendor can never set Active, Disapproved or Archived, from any status", () => {
    for (const from of MARKET_STATUSES) {
      for (const to of ["active", "disapproved", "archived"] as const) {
        expect(vendorMove(from, to, { contentApproved: true }).ok, `${from} to ${to}`).toBe(false);
      }
    }
    expect(vendorMove("draft", "active", { contentApproved: true })).toEqual({ ok: false, error: "Only Setu Store can make a product Active. Submit it for approval instead." });
  });

  it("a vendor can unpublish, withdraw, submit, and make an approved Active product Unlisted", () => {
    const yes = { contentApproved: true }, no = { contentApproved: false };
    expect(vendorMove("active", "draft", yes).ok).toBe(true);
    expect(vendorMove("unlisted", "draft", yes).ok).toBe(true);
    expect(vendorMove("requires_approval", "draft", no).ok).toBe(true); // withdraw
    for (const from of ["draft", "unlisted", "disapproved"] as const) expect(vendorMove(from, "requires_approval", no).ok).toBe(true);
    expect(vendorMove("active", "unlisted", yes).ok).toBe(true);
    expect(vendorMove("active", "unlisted", no)).toEqual({ ok: false, error: "This product has changes that aren't approved yet, so it can't be Unlisted." });
    for (const from of ["draft", "requires_approval", "disapproved"] as const) expect(vendorMove(from, "unlisted", yes).ok, from).toBe(false);
    expect(vendorMove("archived", "draft", yes).ok).toBe(false);
  });

  it("the team can set any status", () => {
    for (const from of MARKET_STATUSES) for (const to of MARKET_STATUSES) expect(teamMove(from, to).ok).toBe(from !== to);
  });

  it("a change made in Shopify admin: followed for approved products, flagged for waiting ones", () => {
    expect(settleWithShopify("active", "DRAFT")).toEqual({ status: "draft", outOfStep: false });
    expect(settleWithShopify("draft", "ACTIVE")).toEqual({ status: "active", outOfStep: false });
    expect(settleWithShopify("active", "UNLISTED")).toEqual({ status: "unlisted", outOfStep: false });
    expect(settleWithShopify("requires_approval", "DRAFT")).toEqual({ status: "requires_approval", outOfStep: false });
    expect(settleWithShopify("requires_approval", "ACTIVE")).toEqual({ status: "requires_approval", outOfStep: true });
    expect(settleWithShopify("disapproved", "UNLISTED")).toEqual({ status: "disapproved", outOfStep: true });
    expect(settleWithShopify("disapproved", "ARCHIVED")).toEqual({ status: "archived", outOfStep: false });
  });
});

describe("what needs review", () => {
  it("title, price, compare-at price and stock can change without review; the fingerprint stays the same", () => {
    const a = content();
    const b = content({ title: "Ribbed Pillar Candle, Large", variants: [{ ...a.variants[0], price: "345.00", compareAtPrice: null, quantity: 7 }, { ...a.variants[1], price: "310.00", quantity: 0 }] });
    expect(fingerprint(b)).toBe(fingerprint(a));
    expect(needsReview(a, b)).toBe(false);
    const changes = changedFields(a, b);
    expect(changes.map((c) => c.field)).toEqual([
      "Title", "Price of 5-49 units", "Compare-at price of 5-49 units", "Stock of 5-49 units", "Price of 50-99 units", "Stock of 50-99 units",
    ]);
    expect(changes.every((c) => c.reviewFree)).toBe(true);
    expect(changes[1]).toMatchObject({ from: "330.00", to: "345.00" });
  });

  it("every other change needs review, and is named in words", () => {
    const a = content();
    const cases: [string, ProductContent][] = [
      ["Description", content({ descriptionHtml: "<p>Hand poured in Jaipur.</p>" })],
      ["Product type", content({ productType: "Candles" })],
      ["Tags", content({ tags: ["Candles"] })],
      ["Search title", content({ seoTitle: "Pillar candle wholesale" })],
      ["Pictures and video", content({ media: [...a.media, { url: "https://cdn.example/2.jpg" }] })],
      ["Options", content({ options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units", "100+ units"] }] })],
      ["SKU of 5-49 units", content({ variants: [{ ...a.variants[0], sku: "ASH-PIL-02" }, a.variants[1]] })],
      ["HS code of 50-99 units", content({ variants: [a.variants[0], { ...a.variants[1], hsCode: "34060010" }] })],
      ["Weight of 5-49 units", content({ variants: [{ ...a.variants[0], weight: 300 }, a.variants[1]] })],
      ["Variant 100+ units", content({ variants: [...a.variants, { options: ["100+ units"], price: "280.00" }] })],
      ["Variant 50-99 units", content({ variants: [a.variants[0]] })],
    ];
    for (const [field, b] of cases) {
      expect(needsReview(a, b), field).toBe(true);
      const hit = changedFields(a, b).find((c) => c.field === field);
      expect(hit, field).toBeTruthy();
      expect(hit!.reviewFree, field).toBe(false);
    }
    expect(fingerprint(content({ tags: ["B2B", " Candles "] }))).toBe(fingerprint(a)); // order and spaces don't count
  });

  it("content is approved when it matches what was approved; a product live before the panel counts until it is edited", () => {
    const a = content();
    expect(contentApproved({ everApproved: false, approvedFingerprint: null }, a)).toBe(false);
    expect(contentApproved({ everApproved: true, approvedFingerprint: null }, null)).toBe(true);
    expect(contentApproved({ everApproved: true, approvedFingerprint: fingerprint(a) }, content({ title: "New name" }))).toBe(true);
    expect(contentApproved({ everApproved: true, approvedFingerprint: fingerprint(a) }, content({ descriptionHtml: "<p>New</p>" }))).toBe(false);
  });
});

describe("the Shopify product layer", () => {
  it("what is sent: the vendor's own name, complete variants, and never collections or metafields", () => {
    const input = toProductSetInput(content({ handle: " pillar " }), { ...save, vendor: "Ashnur" });
    expect(input.vendor).toBe("Ashnur");
    expect(input.status).toBe("DRAFT");
    expect(Object.keys(input)).not.toContain("collections");
    expect(Object.keys(input)).not.toContain("metafields");
    expect(input.handle).toBe("pillar");
    expect(input.productOptions).toEqual([{ name: "Order Quantity", position: 1, values: [{ name: "5-49 units" }, { name: "50-99 units" }] }]);
    const variants = input.variants as Record<string, unknown>[];
    expect(variants[0]).toMatchObject({
      position: 1, optionValues: [{ optionName: "Order Quantity", name: "5-49 units" }], price: "330.00", compareAtPrice: "400.00", sku: "ASH-PIL-01",
      inventoryItem: { tracked: true, requiresShipping: true, harmonizedSystemCode: "340600", measurement: { weight: { value: 250, unit: "GRAMS" } } },
      inventoryQuantities: [{ locationId: LOCATION, name: "available", quantity: 50 }],
    });
    // The stock connection manages this vendor's stock: quantities are left out.
    const managed = toProductSetInput(content(), { ...save, writeQuantities: false }).variants as Record<string, unknown>[];
    expect(managed.every((v) => !("inventoryQuantities" in v))).toBe(true);
    // A product without options gets Shopify's placeholder option.
    const plain = toProductSetInput(content({ options: [], variants: [{ options: [], price: "99" }] }), save);
    expect(plain.productOptions).toEqual([{ name: "Title", position: 1, values: [{ name: "Default Title" }] }]);
    expect((plain.variants as Record<string, unknown>[])[0].optionValues).toEqual([{ optionName: "Title", name: "Default Title" }]);
  });

  it("a product is created as Draft, unpublished, and reads back as it was written", async () => {
    const { graphql, products } = who.store;
    const saved = await saveProduct(graphql, content(), { ...save, customId: "mp_1" });
    expect(saved.status).toBe("DRAFT");
    const stored = products.get(saved.gid)!;
    expect([stored.vendor, stored.status, [...stored.published]]).toEqual(["Ashnur", "DRAFT", []]);
    expect(stored.metafields.get(`${APP_NAMESPACE}.product_id`)).toBe("mp_1");

    const read = (await readProduct(graphql, shop, saved.id))!;
    expect(read.summary).toMatchObject({ title: "Ribbed Pillar Candle", vendor: "Ashnur", status: "DRAFT", published: false, variantCount: 2, priceMin: "300.00", priceMax: "330.00", inventoryTotal: 100, skus: ["ASH-PIL-01"] });
    expect(read.content.options).toEqual(content().options);
    expect(read.content.variants.map((v) => [v.options, v.price, v.compareAtPrice, v.quantity, v.hsCode, v.weight])).toEqual([
      [["5-49 units"], "330.00", "400.00", 50, "340600", 250], [["50-99 units"], "300.00", null, 50, "340600", 250],
    ]);
    expect(read.content.media).toHaveLength(1);
    // Reading and writing back changes nothing that needs review.
    expect(fingerprint(read.content)).toBe(fingerprint({ ...content(), media: read.content.media, handle: read.content.handle }));
  });

  it("the same custom id sent twice makes one product", async () => {
    const { graphql, products } = who.store;
    const first = await saveProduct(graphql, content(), { ...save, customId: "mp_1" });
    const again = await saveProduct(graphql, content({ title: "Ribbed Pillar Candle" }), { ...save, customId: "mp_1" });
    expect(again.gid).toBe(first.gid);
    expect(products.size).toBe(1);
  });

  it("an edit keeps every variant id and picture, and leaves collections and other fields alone", async () => {
    const { graphql, products } = who.store;
    const saved = await saveProduct(graphql, content(), save);
    products.get(saved.gid)!.collections = ["gid://shopify/Collection/9"];
    products.get(saved.gid)!.metafields.set("shopify.jewelry-material", "gold");
    const before = (await readProduct(graphql, shop, saved.id))!.content;

    const edited: ProductContent = { ...before, descriptionHtml: "<p>New words.</p>", variants: [...before.variants, { options: ["100+ units"], price: "280.00", quantity: 5 }], options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units", "100+ units"] }] };
    await saveProduct(graphql, edited, { ...save, id: saved.id });
    const after = (await readProduct(graphql, shop, saved.id))!.content;
    expect(after.variants.slice(0, 2).map((v) => v.id)).toEqual(before.variants.map((v) => v.id));
    expect(after.variants).toHaveLength(3);
    expect(after.media.map((m) => m.id)).toEqual(before.media.map((m) => m.id));
    expect(products.get(saved.gid)!.collections).toEqual(["gid://shopify/Collection/9"]);
    expect(products.get(saved.gid)!.metafields.get("shopify.jewelry-material")).toBe("gold");
  });

  it("a product with more variants and pictures than one page is read whole", async () => {
    const { graphql, seed } = who.store;
    const values = Array.from({ length: 130 }, (_, i) => `Size ${i + 1}`);
    const p = seed({ title: "Many sizes", vendor: "Ashnur", options: [{ name: "Size", values }], media: Array.from({ length: 105 }, (_, i) => ({ id: `gid://shopify/MediaImage/${i + 1}`, alt: null, url: `https://cdn.example/${i}.jpg`, type: "IMAGE" })) }, values.map((_, i) => ({ sku: `S-${i + 1}` })));
    const read = (await readProduct(graphql, shop, num(p.id)))!;
    expect(read.content.variants).toHaveLength(130);
    expect(new Set(read.content.variants.map((v) => v.id)).size).toBe(130);
    expect(read.content.variants.at(-1)).toMatchObject({ options: ["Size 130"], sku: "S-130" });
    expect(read.content.media).toHaveLength(105);
  });

  it("a rejected product saves nothing and says what Shopify said", async () => {
    const { graphql, products } = who.store;
    const err = await saveProduct(graphql, content({ title: " " }), save).catch((e) => e);
    expect(err).toBeInstanceOf(ProductError);
    expect((err as ProductError).message).toBe("Shopify didn't accept the product: Title can't be blank");
    expect((err as ProductError).userErrors[0].field).toEqual(["input", "title"]);
    expect(products.size).toBe(0);

    // An edit that is rejected leaves the product exactly as it was.
    const saved = await saveProduct(graphql, content(), save);
    const before = JSON.stringify((await readProduct(graphql, shop, saved.id))!.content);
    const bad = (await readProduct(graphql, shop, saved.id))!.content;
    bad.descriptionHtml = "<p>Changed</p>";
    bad.variants[1].price = "-5";
    await expect(saveProduct(graphql, bad, { ...save, id: saved.id })).rejects.toThrow("Price must be a number of 0 or more");
    expect(JSON.stringify((await readProduct(graphql, shop, saved.id))!.content)).toBe(before);
  });

  it("a rate limit or a dropped connection is tried again; three failures give up as temporary", async () => {
    const { graphql, fail, products, callsOf } = who.store;
    fail("SetuProductSet", "throttled");
    fail("SetuProductSet", "network");
    const saved = await saveProduct(graphql, content(), save);
    expect(products.has(saved.gid)).toBe(true);
    expect(callsOf("SetuProductSet")).toHaveLength(3);

    fail("SetuProductStatus", "network", 3);
    const err = await setShopifyStatus(graphql, saved.id, "ACTIVE").catch((e) => e);
    expect(err).toBeInstanceOf(ProductError);
    expect((err as ProductError).temporary).toBe(true);
    expect(products.get(saved.gid)!.status).toBe("DRAFT");
  });

  it("status, channels, the status copy and delete", async () => {
    const { graphql, products } = who.store;
    const saved = await saveProduct(graphql, content(), save);
    const channels = await salesChannels(graphql, shop);
    expect(channels).toEqual({ online: ONLINE, pos: POS });
    expect(await setShopifyStatus(graphql, saved.id, "ACTIVE")).toBe("ACTIVE");
    await publishTo(graphql, saved.id, approvalChannels(channels));
    expect((await readSummary(graphql, shop, saved.id))!).toMatchObject({ status: "ACTIVE", published: true });
    expect([...products.get(saved.gid)!.published]).toEqual([ONLINE, POS]);
    await unpublishFrom(graphql, saved.id, approvalChannels(channels));
    expect((await readSummary(graphql, shop, saved.id))!.published).toBe(false);

    await writeStatusCopy(graphql, saved.id, "requires_approval");
    expect(products.get(saved.gid)!.metafields.get(`${APP_NAMESPACE}.approval_status`)).toBe("requires_approval");

    await deleteProduct(graphql, saved.id);
    expect(await readSummary(graphql, shop, saved.id)).toBeNull();
    await deleteProduct(graphql, saved.id); // already gone: not an error
  });

  it("a store without Point of Sale publishes to the Online Store alone; the app's fields are defined once", async () => {
    const store = fakeProductStore({ pos: false });
    expect(approvalChannels(await salesChannels(store.graphql, shop))).toEqual([ONLINE]);
    await ensureProductDefinitions(store.graphql, shop);
    expect([...store.definitions]).toEqual([`${APP_NAMESPACE}.product_id`, `${APP_NAMESPACE}.approval_status`]);
    resetDefinitionCache();
    await ensureProductDefinitions(store.graphql, shop); // both exist already: fine
    await ensureProductDefinitions(store.graphql, shop); // remembered: no further calls
    expect(store.callsOf("SetuProductDefinition")).toHaveLength(4);
  });
});

describe("the write check for the development store", () => {
  it("runs every step against the store, deletes its product again, and never runs on the live store", async () => {
    const lines = await checkProductWriting(who.store.graphql, shop);
    expect(lines.filter((l) => !l.ok)).toEqual([]);
    expect(lines.map((l) => l.check)).toEqual([
      "The app's two product fields are defined",
      "A product is created as Draft, not published",
      "Saving again with the same custom id finds the same product (no duplicate)",
      "A rejected save leaves the product exactly as it was",
      "An edit keeps the variant ids, and adds a third variant",
      "Approval: Active, published to the channels, confirmed by reading back",
      "One call takes a live product back to Draft together with an edit",
      "The status copy is written on the product",
      "The check product is deleted again",
    ]);
    expect(who.store.products.size).toBe(0);

    const live = fakeProductStore();
    expect(await checkProductWriting(live.graphql, "q0zr1f-0m.myshopify.com")).toEqual([{ check: "Development store only", ok: false, detail: "This check creates and deletes a product, so it never runs on the live store." }]);
    expect(live.calls).toHaveLength(0);
  });

  it("a failing step is reported and the product is still cleaned up", async () => {
    who.store.fail("SetuProductPublish", "userError");
    const lines = await checkProductWriting(who.store.graphql, shop);
    expect(lines.filter((l) => !l.ok).map((l) => [l.check, l.detail])).toEqual([["Approval: Active, published to the channels, confirmed by reading back", "Shopify didn't publish the product: Shopify refused this"]]);
    expect(lines.at(-1)).toMatchObject({ check: "The check product is deleted again", ok: true });
    expect(who.store.products.size).toBe(0);
  });
});

describe("the product index", () => {
  async function catalogue() {
    const ashnur = await enableVendor(db, shop, "Ashnur", "test");
    const urban = await enableVendor(db, shop, "Urban Store", "test");
    const { seed } = who.store;
    const a = seed({ title: "Ribbed Pillar Candle", vendor: "Ashnur", status: "ACTIVE", productType: "Pillar Candle" }, [{ sku: "ASH-PIL-01", price: "330.00", quantity: 50 }, { sku: "ASH-PIL-02", price: "300.00", quantity: 20, barcode: "8901234567890" }]);
    const b = seed({ title: "Jar Candle", vendor: "Ashnur", status: "DRAFT" });
    const c = seed({ title: "Brass Ring", vendor: "Urban Store", status: "UNLISTED" });
    const d = seed({ title: "Old Bangle", vendor: "Urban Store", status: "ARCHIVED" });
    const e = seed({ title: "Someone else's bag", vendor: "Optima Bags", status: "ACTIVE" }); // not a portal vendor
    const f = seed({ title: "Candle of a look-alike", vendor: "Ashnur Home", status: "ACTIVE" }); // matches the search for "Ashnur", is not Ashnur's
    return { ashnur, urban, a, b, c, d, e, f };
  }

  it("the first read lists every product of the portal's vendors with its Shopify status, and nobody else's", async () => {
    const { ashnur, a, b, c, d } = await catalogue();
    const result = await fillIndex(db, who.store.graphql, shop, "admin:team@setustore.test");
    expect(result).toMatchObject({ vendors: 2, seen: 4, created: 4, updated: 0, removed: 0 });

    const rows = await db.marketplaceProduct.findMany({ where: { shop }, orderBy: { title: "asc" } });
    expect(rows.map((r) => [r.title, r.status, r.shopifyStatus, r.everApproved, r.source])).toEqual([
      ["Brass Ring", "unlisted", "UNLISTED", true, "shopify"],
      ["Jar Candle", "draft", "DRAFT", false, "shopify"], // an existing draft stays Draft, not Requires approval
      ["Old Bangle", "archived", "ARCHIVED", false, "shopify"],
      ["Ribbed Pillar Candle", "active", "ACTIVE", true, "shopify"],
    ]);
    const candle = await row(num(a.id));
    expect(candle).toMatchObject({ vendorId: ashnur.id, published: true, variantCount: 2, inventoryTotal: 70, productType: "Pillar Candle", skus: ["ASH-PIL-01", "ASH-PIL-02"], syncState: "in_step", version: 1 });
    expect([String(candle.priceMin), String(candle.priceMax)]).toEqual(["300", "330"]);
    expect(candle.searchText).toBe("ribbed pillar candle ribbed-pillar-candle ash-pil-01 ash-pil-02 8901234567890");
    expect(await db.auditLog.count({ where: { shop, action: "product.index_filled" } })).toBe(1);

    // Reading again changes nothing and creates nothing twice.
    expect(await fillIndex(db, who.store.graphql, shop, "test")).toMatchObject({ seen: 4, created: 0, updated: 0, removed: 0 });
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(4);
    void b; void c; void d;
  });

  it("a product deleted in Shopify leaves the index on the next read; one deleted by webhook leaves at once", async () => {
    const { a, b } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");
    who.store.products.delete(b.id);
    expect(await fillIndex(db, who.store.graphql, shop, "test")).toMatchObject({ removed: 1 });
    expect(await db.marketplaceProduct.count({ where: { shop, shopifyProductId: num(b.id) } })).toBe(0);

    who.webhook = { shop, topic: "PRODUCTS_DELETE", payload: { id: Number(num(a.id)) } };
    await webhook.action({ request: new Request("https://app.test/webhooks/products", { method: "POST" }), params: {}, context: {} } as never);
    expect(await db.marketplaceProduct.count({ where: { shop, shopifyProductId: num(a.id) } })).toBe(0);
    const log = await db.auditLog.findMany({ where: { shop, action: "product.deleted" }, orderBy: { at: "asc" } });
    expect(log.map((l) => [(l.detail as { title: string }).title, l.actor])).toEqual([["Jar Candle", "test"], ["Ribbed Pillar Candle", "webhook:products/delete"]]);
    expect(await removeFromIndex(db, shop, 123n, "test")).toBe(false);
  });

  it("a product webhook re-reads the product; other stores and other vendors' products are ignored", async () => {
    const { a, e } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");
    const send = async (topic: string, id: string, from = shop) => {
      who.webhook = { shop: from, topic, payload: { id: Number(num(id)) } };
      await webhook.action({ request: new Request("https://app.test/webhooks/products", { method: "POST" }), params: {}, context: {} } as never);
      await drainProductQueue(from);
    };

    who.store.products.get(a.id)!.title = "Ribbed Pillar Candle XL";
    who.store.products.get(a.id)!.updatedAt = "2026-12-17T09:00:00.000Z";
    await send("PRODUCTS_UPDATE", a.id);
    expect((await row(num(a.id))).title).toBe("Ribbed Pillar Candle XL");

    const fresh = who.store.seed({ title: "New Votive", vendor: "Ashnur", status: "DRAFT" });
    await send("PRODUCTS_CREATE", fresh.id);
    expect(await row(num(fresh.id))).toMatchObject({ status: "draft", source: "shopify" });

    await send("PRODUCTS_UPDATE", e.id); // Optima Bags is not on the portal
    expect(await db.marketplaceProduct.count({ where: { shop, shopifyProductId: num(e.id) } })).toBe(0);

    const calls = who.store.calls.length;
    await send("PRODUCTS_UPDATE", a.id, "q0zr1f-0m.myshopify.com"); // the live store is not an allowed shop
    expect(who.store.calls.length).toBe(calls);
  });

  it("a waiting product made live in Shopify admin is flagged, not followed; back in Draft it is in step again", async () => {
    const { a } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");
    const id = num(a.id);
    await db.marketplaceProduct.update({ where: { shop_shopifyProductId: { shop, shopifyProductId: id } }, data: { status: "requires_approval", everApproved: false } });

    // Shopify still says ACTIVE: never approved here.
    who.store.products.get(a.id)!.updatedAt = "2026-12-17T10:00:00.000Z";
    expect(await reindexProduct(db, who.store.graphql, shop, id, "test")).toBe("updated");
    expect(await row(id)).toMatchObject({ status: "requires_approval", syncState: "out_of_step", everApproved: false, syncError: "Shopify shows this product as active, but it has not been approved here." });
    expect((await indexOverview(db, shop)).problems).toBe(1);

    who.store.products.get(a.id)!.status = "DRAFT";
    await reindexProduct(db, who.store.graphql, shop, id, "test");
    expect(await row(id)).toMatchObject({ status: "requires_approval", syncState: "in_step", syncError: null });
  });

  it("the team's changes in Shopify admin to approved products are followed: status, a new vendor, restoring a deleted one", async () => {
    const { a, c, urban } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");

    who.store.products.get(a.id)!.status = "ARCHIVED";
    await reindexProduct(db, who.store.graphql, shop, num(a.id), "test");
    expect((await row(num(a.id))).status).toBe("archived");

    who.store.products.get(a.id)!.vendor = "Urban Store";
    who.store.products.get(a.id)!.updatedAt = "2026-12-17T11:00:00.000Z";
    await reindexProduct(db, who.store.graphql, shop, num(a.id), "test");
    expect((await row(num(a.id))).vendorId).toBe(urban.id);

    who.store.products.get(a.id)!.vendor = "Optima Bags"; // no longer a portal vendor's product
    expect(await reindexProduct(db, who.store.graphql, shop, num(a.id), "test")).toBe("removed");

    // Deleted by the vendor (archived in Shopify, hidden); the team un-archives it in Shopify admin.
    await db.marketplaceProduct.update({ where: { shop_shopifyProductId: { shop, shopifyProductId: num(c.id) } }, data: { status: "archived", deletedAt: new Date(), deletedBy: "owner@urban.example" } });
    who.store.products.get(c.id)!.status = "DRAFT";
    await reindexProduct(db, who.store.graphql, shop, num(c.id), "test");
    expect(await row(num(c.id))).toMatchObject({ status: "draft", deletedAt: null, deletedBy: null });
  });

  it("while the app's own change is being written, a re-read copies what lists show and leaves the status alone", async () => {
    const { a } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");
    const id = num(a.id);
    await db.marketplaceProduct.update({ where: { shop_shopifyProductId: { shop, shopifyProductId: id } }, data: { status: "requires_approval", syncState: "writing" } });
    who.store.products.get(a.id)!.title = "Mid-write title";
    await reindexProduct(db, who.store.graphql, shop, id, "test");
    expect(await row(id)).toMatchObject({ title: "Mid-write title", status: "requires_approval", syncState: "writing" });
  });

  it("Vendors → Tools reads the products in the background and shows the result; deleting a vendor takes its index rows", async () => {
    const { ashnur } = await catalogue();
    const post = async () => (vendorsPage.action as (a: unknown) => Promise<{ ok: boolean; message?: string }>)({ request: new Request("https://app.test/app/vendors", { method: "POST", body: new URLSearchParams({ intent: "products_read" }) }), params: {}, context: {} });
    expect(await post()).toMatchObject({ ok: true, message: "Reading products from the store. Reload this page in a minute to see the result." });
    await fillSettled(shop);
    const seen = await indexOverview(db, shop);
    expect(seen).toMatchObject({ total: 4, byStatus: { active: 1, draft: 1, unlisted: 1, archived: 1 }, problems: 0, running: null });
    expect(seen.last).toMatchObject({ ok: true, detail: { created: 4 } });

    // If Shopify can't be read, the failure is recorded and shown.
    who.store.fail("SetuProductSummaries", "topLevel");
    await post();
    await fillSettled(shop);
    expect((await indexOverview(db, shop)).last).toMatchObject({ ok: false, detail: { error: "Shopify: Internal error" } });

    await db.vendor.delete({ where: { id: ashnur.id } });
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(2);
  });

  it("the database allows one waiting submission per product", async () => {
    const { a } = await catalogue();
    await fillIndex(db, who.store.graphql, shop, "test");
    const p = await row(num(a.id));
    const submit = (number: number, waiting: boolean) => db.productSubmission.create({ data: { shop, productId: p.id, number, kind: "edit", submittedBy: "owner@ashnur.example", waitingKey: waiting ? p.id : null, decision: waiting ? "waiting" : "disapproved" } });
    await submit(1, false);
    await submit(2, true);
    await expect(submit(3, true)).rejects.toThrow(/Unique constraint/);
    expect(await db.productSubmission.count({ where: { productId: p.id } })).toBe(2);
  });
});
