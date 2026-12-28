/**
 * Database tests: need a Postgres with the migrations applied
 * (TEST_DATABASE_URL, default postgresql://postgres@localhost:5432/setu_store_discovery_test).
 */
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { parseBatch } from "../../app/lib/discovery/ingest/schema";
import { BOT_PAGE_VIEW_THRESHOLD, storeBatch } from "../../app/lib/discovery/ingest/store.server";
import { overview } from "../../app/lib/discovery/overview.server";
import { deleteCustomer, deleteShop, deleteVisitor, logDataRequest, purgeExpired } from "../../app/lib/discovery/privacy.server";
import { action as ingest, loader as ingestLoader } from "../../app/routes/api.events";

const db = new PrismaClient();
const SHOP = "seller-panel-dev.myshopify.com";
const VID = "11111111-1111-4111-8111-111111111111";
const VID2 = "33333333-3333-4333-8333-333333333333";
const SID = "22222222-2222-4222-8222-222222222222";
const SID2 = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-11T08:00:00Z");
const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let n = 0;
const ev = (over: Record<string, unknown> = {}) => ({
  id: `sh-test-${String(++n).padStart(6, "0")}`,
  name: "page_viewed",
  vid: VID,
  sid: SID,
  url: `https://${SHOP}/`,
  data: {},
  ...over,
});
const view = (productId: number, over: Record<string, unknown> = {}) =>
  ev({ name: "product_viewed", url: `https://${SHOP}/products/p${productId}`, data: { productId: String(productId), vendor: "Urban Store" }, ...over });
const clean = (events: unknown[], now = NOW) => parseBatch({ v: 1, shop: SHOP, events }, now)!;
const plus = (ms: number) => new Date(NOW.getTime() + ms);

beforeEach(async () => {
  await db.visitor.deleteMany();
  await db.deletionLog.deleteMany();
});
afterAll(async () => {
  await db.visitor.deleteMany();
  await db.deletionLog.deleteMany();
  await db.$disconnect();
});

describe("storeBatch", () => {
  it("creates the visitor, the session and the events", async () => {
    const result = await storeBatch(
      db,
      clean([ev({ url: `https://${SHOP}/collections/rings?utm_source=google`, ref: "https://www.google.com/search?q=x", cid: "c-1" }), view(1)]),
      NOW,
    );
    expect(result).toEqual({ stored: 2, skipped: 0 });

    const visitor = await db.visitor.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: VID } } });
    expect(visitor).toMatchObject({ clientId: "c-1", customerId: null, eventCount: 2, isBot: false });

    const session = await db.visitorSession.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: SID } } });
    expect(session).toMatchObject({
      visitorId: VID,
      eventCount: 2,
      landingPath: "/collections/rings",
      referrer: "https://www.google.com/search",
      utm: { source: "google" },
    });

    const events = await db.visitorEvent.findMany({ where: { shop: SHOP }, orderBy: { id: "asc" } });
    expect(events.map((e) => e.name)).toEqual(["page_viewed", "product_viewed"]);
    expect(events[1]).toMatchObject({ productId: 1n, seller: "Urban Store", path: "/products/p1" });
  });

  it("stores the same event id only once", async () => {
    const event = view(1);
    await storeBatch(db, clean([event]), NOW);
    const again = await storeBatch(db, clean([event], plus(60_000)), plus(60_000));
    expect(again.stored).toBe(0);
    expect(await db.visitorEvent.count()).toBe(1);
    expect((await db.visitor.findFirstOrThrow()).eventCount).toBe(1);
  });

  it("counts a repeat view of one product within 30 seconds once", async () => {
    await storeBatch(db, clean([view(1)]), NOW);
    expect((await storeBatch(db, clean([view(1)], plus(10_000)), plus(10_000))).stored).toBe(0); // refresh
    expect((await storeBatch(db, clean([view(2)], plus(12_000)), plus(12_000))).stored).toBe(1); // other product
    expect((await storeBatch(db, clean([view(1)], plus(45_000)), plus(45_000))).stored).toBe(1); // later look
    expect((await storeBatch(db, clean([view(3), view(3)], plus(50_000)), plus(50_000))).stored).toBe(1); // twice in one batch
    expect(await db.visitorEvent.count({ where: { name: "product_viewed" } })).toBe(4);
  });

  it("keeps first-seen, moves last-seen, and starts a new session for a returning visitor", async () => {
    await storeBatch(db, clean([ev()]), NOW);
    const later = plus(3 * 86_400_000);
    await storeBatch(db, clean([ev({ sid: SID2 })], later), later);

    const visitor = await db.visitor.findFirstOrThrow({ include: { sessions: true } });
    expect(visitor.firstSeenAt).toEqual(NOW);
    expect(visitor.lastSeenAt).toEqual(later);
    expect(visitor.sessions).toHaveLength(2);
  });

  it("links the visitor to a customer once seen logged in, and keeps the link", async () => {
    await storeBatch(db, clean([ev()]), NOW);
    await storeBatch(db, clean([ev({ cust: "777" })]), NOW);
    await storeBatch(db, clean([ev()]), NOW); // logged out again
    expect((await db.visitor.findFirstOrThrow()).customerId).toBe(777n);
  });

  it("does not attach events to another visitor's session", async () => {
    await storeBatch(db, clean([ev()]), NOW);
    const result = await storeBatch(db, clean([ev({ vid: VID2 })]), NOW); // VID2 claims VID's session id
    expect(result.stored).toBe(0);
    expect(await db.visitorEvent.count({ where: { visitorId: VID2 } })).toBe(0);
  });

  it("marks a visitor with only page views as a bot, and leaves a browsing visitor alone", async () => {
    const pages = (vid: string, sid: string, count: number) =>
      Array.from({ length: count }, () => ev({ vid, sid }));
    for (let sent = 0; sent < BOT_PAGE_VIEW_THRESHOLD; sent += 20) {
      await storeBatch(db, clean(pages(VID, SID, 20)), NOW);
      await storeBatch(db, clean([...pages(VID2, SID2, 19), view(sent + 1, { vid: VID2, sid: SID2 })]), NOW);
    }
    const crawler = await db.visitor.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: VID } } });
    const buyer = await db.visitor.findUniqueOrThrow({ where: { shop_id: { shop: SHOP, id: VID2 } } });
    expect(crawler).toMatchObject({ isBot: true, botReason: "page-views-only" });
    expect(buyer.isBot).toBe(false);
  });
});

describe("POST /api/events", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    ingest({
      request: new Request("https://app.test/api/events", {
        method: "POST",
        headers: { "Content-Type": "text/plain", "User-Agent": BROWSER, ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      params: {},
      context: {},
    } as never);

  it("stores a valid batch and answers 204 with CORS headers", async () => {
    const response = (await post({ v: 1, shop: SHOP, events: [view(1)] })) as Response;
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await db.visitorEvent.count()).toBe(1);
  });

  it("answers 204 and stores nothing for bots, other shops, bad JSON and oversized bodies", async () => {
    const good = { v: 1, shop: SHOP, events: [view(1)] };
    const responses = (await Promise.all([
      post(good, { "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }),
      post({ ...good, shop: "q0zr1f-0m.myshopify.com" }), // the live store is not on the allow-list
      post("{not json"),
      post({ ...good, events: [view(2, { data: { blob: "x".repeat(20_000) } })] }),
    ])) as Response[];
    expect(responses.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    expect(await db.visitorEvent.count()).toBe(0);
  });

  it("answers OPTIONS for browsers that preflight", async () => {
    const response = (await ingestLoader({
      request: new Request("https://app.test/api/events", { method: "OPTIONS" }),
      params: {},
      context: {},
    } as never)) as Response;
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  });
});

describe("erasure and retention", () => {
  it("erases one visitor with sessions and events, and logs a hash only", async () => {
    await storeBatch(db, clean([ev(), view(1), ev({ vid: VID2, sid: SID2 })]), NOW);
    expect(await deleteVisitor(db, SHOP, VID, "consent_withdrawn")).toEqual({ visitors: 1, events: 2 });
    expect(await db.visitorEvent.count({ where: { visitorId: VID } })).toBe(0);
    expect(await db.visitorSession.count({ where: { visitorId: VID } })).toBe(0);
    expect(await db.visitorEvent.count({ where: { visitorId: VID2 } })).toBe(1);

    const log = await db.deletionLog.findFirstOrThrow();
    expect(log).toMatchObject({ subjectType: "visitor", reason: "consent_withdrawn", visitors: 1, events: 2 });
    expect(log.subjectHash).toMatch(/^[0-9a-f]{64}$/);
    expect(log.subjectHash).not.toContain(VID);
  });

  it("erasing an unknown visitor is harmless", async () => {
    expect(await deleteVisitor(db, SHOP, VID, "consent_withdrawn")).toEqual({ visitors: 0, events: 0 });
  });

  it("erases every browser linked to a customer", async () => {
    await storeBatch(db, clean([ev({ cust: "777" }), ev({ vid: VID2, sid: SID2, cust: "777" })]), NOW);
    expect(await logDataRequest(db, SHOP, 777n)).toEqual({ visitors: 2, events: 2 });
    expect(await db.visitor.count()).toBe(2); // a data request deletes nothing
    expect(await deleteCustomer(db, SHOP, 777n, "customers/redact")).toEqual({ visitors: 2, events: 2 });
    expect(await db.visitor.count()).toBe(0);
  });

  it("erases a whole shop", async () => {
    await storeBatch(db, clean([ev(), ev({ vid: VID2, sid: SID2 })]), NOW);
    expect(await deleteShop(db, SHOP, "shop/redact")).toEqual({ visitors: 2, events: 2 });
    expect(await db.visitorEvent.count()).toBe(0);
  });

  it("retention removes events after 90 days and visitors after 12 months", async () => {
    await storeBatch(db, clean([view(1)]), NOW);
    expect(await purgeExpired(db, plus(89 * 86_400_000))).toEqual({ visitors: 0, events: 0 });

    expect(await purgeExpired(db, plus(91 * 86_400_000))).toEqual({ visitors: 0, events: 1 });
    expect(await db.visitor.count()).toBe(1); // the visitor is remembered a little longer

    expect(await purgeExpired(db, plus(366 * 86_400_000))).toEqual({ visitors: 1, events: 0 });
    expect(await db.visitor.count()).toBe(0);
  });
});

describe("overview", () => {
  it("summarises what arrived, as plain JSON", async () => {
    await storeBatch(
      db,
      clean([ev(), view(5), ev({ name: "search_submitted", data: { query: "Silver Rings" } }), ev({ vid: VID2, sid: SID2, cust: "9" })]),
      NOW,
    );
    const stats = await overview(db, SHOP, plus(60_000));
    expect(stats).toMatchObject({ visitors: 2, botVisitors: 0, loggedInVisitors: 1, sessions7d: 2, events24h: 4, events7d: 4 });
    expect(stats.byName7d[0]).toEqual({ name: "page_viewed", count: 2 });
    expect(stats.recent.map((e) => e.detail)).toEqual(
      expect.arrayContaining(['search "silver rings"', "product 5 · seller Urban Store"]),
    );
    expect(() => JSON.stringify(stats)).not.toThrow();
  });
});
