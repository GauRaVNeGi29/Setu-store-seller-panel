import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogueRow } from "./fixtures/rows";
import { CHANGED_GAP_MS, forgetCatalogue, getCatalogue, markCatalogueStale, noteProductChange } from "../../app/lib/discovery/reco/catalogue.server";
import { refuseJob } from "../../app/lib/jobs.server";
import { fillIndex } from "../../app/lib/products/index.server";
import { configureProductQueue, drainProductQueue } from "../../app/lib/products/queue.server";
import { configureProductCalls, resetChannelCache } from "../../app/lib/products/shopify.server";
import { enableVendor } from "../../app/lib/vendors/vendors.server";
import { fakeProductStore } from "../helpers/fake-products";

/**
 * Where the recommendations meet the rest of the Seller Panel: one product
 * webhook and one queue feed both the vendors' index and the recommendations'
 * catalogue copy; the scheduled jobs share one secret; Shopify's privacy
 * requests erase recommendation data and nothing else.
 */
const shop = "seller-panel-dev.myshopify.com";
const live = "q0zr1f-0m.myshopify.com";
const who = { store: fakeProductStore(), webhook: null as null | Record<string, unknown> };
vi.mock("../../app/shopify.server", () => ({
  authenticate: { webhook: async () => ({ ...who.webhook, admin: { graphql: who.store.graphql } }) },
  unauthenticated: { admin: async () => { throw new Error("not used"); } },
}));
const products = await import("../../app/routes/webhooks.products");
const compliance = await import("../../app/routes/webhooks.compliance");
const nightly = await import("../../app/routes/jobs.catalogue");
const retention = await import("../../app/routes/jobs.retention");

const db = new PrismaClient();
configureProductCalls({ pauseMs: 1 });
configureProductQueue({ debounceMs: 5, retryDelayMs: 5 });

async function cleanup() {
  await db.vendor.deleteMany({ where: { shop } });
  await db.catalogueProduct.deleteMany({ where: { shop } });
  await db.visitor.deleteMany({ where: { shop } });
  await db.firstVisitList.deleteMany({ where: { shop } });
  await db.session.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.deletionLog.deleteMany({});
}
beforeEach(async () => {
  await cleanup();
  who.store = fakeProductStore();
  resetChannelCache();
  forgetCatalogue();
});
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const num = (gid: string) => BigInt(gid.replace(/^.*\//, ""));
const args = (request: Request) => ({ request, params: {}, context: {} }) as never;
async function send(topic: string, gid: string, from = shop) {
  who.webhook = { shop: from, topic, payload: { id: Number(num(gid)) } };
  await products.action(args(new Request("https://app.test/webhooks/products", { method: "POST" })));
  await drainProductQueue(from);
}
const copy = (gid: string) => db.catalogueProduct.findUnique({ where: { shop_id: { shop, id: num(gid) } }, include: { attributes: true } });
const index = (gid: string) => db.marketplaceProduct.findUnique({ where: { shop_shopifyProductId: { shop, shopifyProductId: num(gid) } } });

describe("one product webhook, two copies", () => {
  it("updates the vendors' index and the recommendations' copy; a seller without portal access is only in the second", async () => {
    await enableVendor(db, shop, "Ashnur", "test");
    const candle = who.store.seed({ title: "Ribbed Pillar Candle", vendor: "Ashnur", productType: "Pillar Candle" });
    const ring = who.store.seed({ title: "Turquoise Statement Ring", vendor: "Art Palace", productType: "Rings" });
    await send("PRODUCTS_CREATE", candle.id);
    await send("PRODUCTS_CREATE", ring.id);
    expect(await index(candle.id)).toMatchObject({ title: "Ribbed Pillar Candle", status: "active" });
    expect(await copy(candle.id)).toMatchObject({ vendor: "Ashnur", available: true, type: "Candles" });
    expect(await index(ring.id)).toBeNull();
    expect(await copy(ring.id)).toMatchObject({ vendor: "Art Palace", available: true, category: "Jewellery", type: "Rings" });

    // Taken off sale (an edit that needs approval puts the product in Draft): still copied, never recommended.
    who.store.products.get(candle.id)!.status = "DRAFT";
    await send("PRODUCTS_UPDATE", candle.id);
    expect(await copy(candle.id)).toMatchObject({ status: "DRAFT", available: false });
  });

  it("a deleted product leaves both at once", async () => {
    await enableVendor(db, shop, "Ashnur", "test");
    const candle = who.store.seed({ title: "Jar Candle", vendor: "Ashnur" });
    await send("PRODUCTS_CREATE", candle.id);
    expect([await index(candle.id), await copy(candle.id)]).not.toContain(null);
    who.store.products.delete(candle.id);
    await send("PRODUCTS_DELETE", candle.id);
    expect([await index(candle.id), await copy(candle.id)]).toEqual([null, null]);
  });

  it("trouble with one copy leaves the other alone, and only the failed one is tried again", async () => {
    await enableVendor(db, shop, "Ashnur", "test");
    const a = who.store.seed({ title: "Votive", vendor: "Ashnur" });
    who.store.fail("DiscoveryProduct", "throttled", 2);
    await send("PRODUCTS_CREATE", a.id);
    expect(await copy(a.id)).not.toBeNull(); // the third try worked
    expect(who.store.callsOf("DiscoveryProduct").length).toBe(3);
    expect(who.store.callsOf("SetuProductSummary").length).toBe(1);

    const b = who.store.seed({ title: "Taper", vendor: "Ashnur" });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    who.store.fail("DiscoveryProduct", "topLevel", 3);
    await send("PRODUCTS_CREATE", b.id);
    expect(await index(b.id)).toMatchObject({ title: "Taper" }); // the vendor's product is there all the same
    expect(await copy(b.id)).toBeNull();
    expect(String(quiet.mock.calls[0]?.[0])).toContain("(recommendations)");
    quiet.mockRestore();
  });

  it("another store's webhook is ignored, the live store's included", async () => {
    const p = who.store.seed({ title: "Votive", vendor: "Ashnur" });
    await send("PRODUCTS_CREATE", p.id, live);
    await send("PRODUCTS_DELETE", p.id, live);
    expect(await db.catalogueProduct.count()).toBe(0);
    expect(who.store.calls.length).toBe(0);
  });
});

describe("how often the catalogue in memory is read again", () => {
  it("product changes: at most once a minute; a full read of the store: on the next request", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T08:00:00Z") });
    try {
      const at = (ms: number) => vi.setSystemTime(new Date(Date.parse("2026-12-28T08:00:00Z") + ms));
      const titles = async () => [...(await getCatalogue(db, shop)).byId.values()].map((p) => p.title);
      /** Asks once (which may start a refresh behind the answer), waits a moment, and asks again. */
      const settled = async () => { await titles(); await new Promise((r) => setTimeout(r, 60)); return titles(); };
      await db.catalogueProduct.create({ data: catalogueRow(shop, 1n, "First") });
      expect(await titles()).toEqual(["First"]);

      await db.catalogueProduct.update({ where: { shop_id: { shop, id: 1n } }, data: { title: "Second" } });
      at(5_000);
      noteProductChange(shop);
      expect(await settled()).toEqual(["First"]); // five seconds later: not yet
      at(CHANGED_GAP_MS);
      expect(await settled()).toEqual(["Second"]); // a minute after the last read

      await db.catalogueProduct.update({ where: { shop_id: { shop, id: 1n } }, data: { title: "Third" } });
      markCatalogueStale(shop);
      expect(await settled()).toEqual(["Third"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("scheduled jobs", () => {
  const call = (authorization?: string) => new Request("https://app.test/jobs/retention", { method: "POST", headers: authorization ? { authorization } : {} });

  it("are off without a secret, and refuse a wrong or missing one", () => {
    expect(refuseJob(call("Bearer x"), {})!.status).toBe(503);
    expect(refuseJob(call(), { SYNC_JOB_SECRET: "s3cret" })!.status).toBe(401);
    expect(refuseJob(call("Bearer s3cre"), { SYNC_JOB_SECRET: "s3cret" })!.status).toBe(401);
    expect(refuseJob(call("s3cret"), { SYNC_JOB_SECRET: "s3cret" })!.status).toBe(401);
    expect(refuseJob(call("Bearer s3cret"), { SYNC_JOB_SECRET: "s3cret" })).toBeNull();
  });

  it("both recommendation jobs ask for it; the clean-up removes what is past its time", async () => {
    const before = process.env.SYNC_JOB_SECRET;
    process.env.SYNC_JOB_SECRET = "s3cret";
    try {
      expect((await nightly.action(args(call("Bearer no")))).status).toBe(401);
      expect((await retention.action(args(call()))).status).toBe(401);
      await db.visitor.create({ data: { shop, id: "old", lastSeenAt: new Date(Date.now() - 400 * 86_400_000) } });
      await db.visitor.create({ data: { shop, id: "new" } });
      const r = await retention.action(args(call("Bearer s3cret")));
      expect([r.status, await r.json()]).toEqual([200, { ok: true, visitors: 1, events: 0 }]);
      expect((await db.visitor.findMany({ where: { shop } })).map((v) => v.id)).toEqual(["new"]);
    } finally {
      if (before === undefined) delete process.env.SYNC_JOB_SECRET;
      else process.env.SYNC_JOB_SECRET = before;
    }
  });
});

describe("Shopify's privacy requests", () => {
  const ask = async (topic: string, payload: object = {}) => {
    who.webhook = { shop, topic, payload };
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    await compliance.action(args(new Request("https://app.test/webhooks/compliance", { method: "POST" })));
    quiet.mockRestore();
  };

  it("erase a customer's browsing, or the store's recommendation data; vendors, their products and the sign-in stay", async () => {
    const v = await enableVendor(db, shop, "Ashnur", "test");
    const candle = who.store.seed({ title: "Jar Candle", vendor: "Ashnur" });
    await fillIndex(db, who.store.graphql, shop, "test");
    await send("PRODUCTS_UPDATE", candle.id);
    await db.session.create({ data: { id: `offline_${shop}`, shop, state: "", accessToken: "x" } });
    await db.firstVisitList.create({ data: { shop, heading: "Our picks", productIds: [num(candle.id)] } });
    await db.visitor.create({ data: { shop, id: "a", customerId: 777n } });
    await db.visitor.create({ data: { shop, id: "b", customerId: 888n } });

    await ask("CUSTOMERS_DATA_REQUEST", { customer: { id: 777 } });
    expect(await db.visitor.count({ where: { shop } })).toBe(2);
    await ask("CUSTOMERS_REDACT", { customer: { id: 777 } });
    expect((await db.visitor.findMany({ where: { shop } })).map((x) => x.id)).toEqual(["b"]);

    await ask("SHOP_REDACT");
    expect([await db.visitor.count({ where: { shop } }), await db.catalogueProduct.count({ where: { shop } }), await db.firstVisitList.count({ where: { shop } })]).toEqual([0, 0, 0]);
    expect(await db.vendor.count({ where: { id: v.id } })).toBe(1);
    expect(await index(candle.id)).not.toBeNull();
    expect(await db.session.count({ where: { shop } })).toBe(1);
    expect((await db.deletionLog.findMany({ orderBy: { id: "asc" } })).map((l) => l.reason)).toEqual(["customers/data_request", "customers/redact", "shop/redact"]);
  });
});
