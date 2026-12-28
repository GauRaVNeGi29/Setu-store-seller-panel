/**
 * Recommendations end to end against a real Postgres: events stored the way
 * the pixel sends them, the catalogue read from the tables, the API route
 * called with a request signed the way Shopify signs app proxy requests.
 */
import { createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseBatch } from "../../app/lib/discovery/ingest/schema";
import { storeBatch } from "../../app/lib/discovery/ingest/store.server";
import { deleteCustomer, deleteShop, deleteVisitor, purgeExpired } from "../../app/lib/discovery/privacy.server";
import { forgetCatalogue, getCatalogue, loadCatalogue, markCatalogueStale } from "../../app/lib/discovery/reco/catalogue.server";
import { forgetFirstVisit, getFirstVisit, saveFirstVisit, saveLoggedInHeading } from "../../app/lib/discovery/reco/first-visit.server";
import { loadIgnored } from "../../app/lib/discovery/reco/log.server";
import { firstVisitPage, loggedInPage, newVisitorPreview, recentVisitors, visitorPreview } from "../../app/lib/discovery/reco/preview.server";
import { loadEvents, recommendFor } from "../../app/lib/discovery/reco/recommend.server";
import FirstVisitPage, { merge } from "../../app/routes/app.recommendations.first-visit";
import LoggedInPage from "../../app/routes/app.recommendations.logged-in";
import VisitorPage from "../../app/routes/app.recommendations.visitors.$id";
import VisitorsPage from "../../app/routes/app.recommendations.visitors._index";
import { loader as recs } from "../../app/routes/proxy.recs";
import { INDEX, ROWS, product } from "./fixtures/catalogue";

// Made-up app credentials, set before the app's own files load, so that the tests can sign app proxy requests the way Shopify does.
vi.hoisted(() => {
  Object.assign(process.env, { SHOPIFY_API_KEY: "test-key", SHOPIFY_API_SECRET: "test-secret", SHOPIFY_APP_URL: "https://seller-panel.test", SCOPES: "read_products" });
});

const db = new PrismaClient();
const SHOP = "seller-panel-dev.myshopify.com";
const NOW = new Date("2026-12-14T08:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

const PHONE = "11111111-1111-4111-8111-111111111111";
const LAPTOP = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const uuid = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`;

let n = 0;
type Sent = { name: string; vid?: string; sid?: string; data?: Record<string, unknown>; cust?: string; url?: string };
/** Stores events exactly as the pixel would send them, as if received at `when`. */
async function send(when: Date, ...events: Sent[]) {
  const batch = parseBatch(
    { v: 1, shop: SHOP, events: events.map((e) => ({ id: `ev-${String(++n).padStart(8, "0")}`, vid: PHONE, sid: uuid(1), url: `https://${SHOP}/`, data: {}, ...e })) },
    when,
  )!;
  expect(batch.rejected).toBe(0);
  return storeBatch(db, batch, when);
}
const gid = (title: string) => `gid://shopify/Product/${product(title).id}`;
const product_ = (title: string) => product(title).id;
const viewed = (title: string, over: Partial<Sent> = {}): Sent => ({ name: "product_viewed", data: { productId: gid(title), vendor: product(title).vendor }, ...over });
const carted = (title: string, over: Partial<Sent> = {}): Sent => ({ name: "product_added_to_cart", data: { productId: gid(title), vendor: product(title).vendor }, ...over });

/** The proposal's example visit, stored through the real ingest path, ending two hours before NOW. */
async function silverEarringsVisit(vid = PHONE, sid = uuid(1)) {
  const who = { vid, sid };
  await send(at(-130 * MINUTE), { name: "search_submitted", data: { query: "Silver Earrings", resultCount: 12 }, url: `https://${SHOP}/search?q=silver+earrings`, ...who });
  await send(at(-128 * MINUTE), viewed("Turquoise Stud Earrings", who));
  await send(at(-126 * MINUTE), viewed("Amethyst Drop Earrings", who));
  await send(at(-124 * MINUTE), viewed("925 Sterling Silver Minimalist Stud Earrings", who));
  await send(at(-122 * MINUTE), { name: "page_viewed", url: `https://${SHOP}/pages/seller-profile/art-palace`, ...who });
  await send(at(-120 * MINUTE), carted("Turquoise Stud Earrings", who));
}

async function seedCatalogue() {
  await db.catalogueProduct.createMany({
    data: ROWS.map((row) => ({
      shop: SHOP,
      id: BigInt(row.id),
      handle: row.handle,
      title: row.title,
      vendor: row.vendor,
      rawType: "",
      status: "ACTIVE",
      tags: [],
      published: true,
      available: row.available,
      minPrice: row.price,
      currency: "INR",
      category: row.category,
      type: row.type,
      shopifyCreatedAt: new Date(row.createdAt),
      shopifyUpdatedAt: new Date(row.createdAt),
      publishedAt: row.publishedAt ? new Date(row.publishedAt) : null,
    })),
  });
  await db.catalogueAttribute.createMany({
    data: ROWS.flatMap((row) => [
      { shop: SHOP, productId: BigInt(row.id), dimension: "category", value: row.category, source: "title" },
      { shop: SHOP, productId: BigInt(row.id), dimension: "type", value: row.type, source: "title" },
      ...row.attrs.map((attr) => {
        const [dimension, ...value] = attr.split(":");
        return { shop: SHOP, productId: BigInt(row.id), dimension, value: value.join(":"), source: "title" };
      }),
    ]),
  });
}

async function clear() {
  await db.firstVisitList.deleteMany();
  forgetFirstVisit();
  await db.recRequest.deleteMany();
  await db.visitor.deleteMany();
  await db.deletionLog.deleteMany();
}

// The app reads the clock itself in these tests (as it does in real use), so the
// clock stands still at the moment the fixtures were written for. Without this
// the visitors' interests faded a little more every day the tests were run,
// until an expectation broke. Only the date is held; timers and the database run as usual.
vi.useFakeTimers({ toFake: ["Date"], now: NOW.getTime() + 60 * MINUTE });
afterAll(() => void vi.useRealTimers());

beforeAll(async () => {
  await db.catalogueProduct.deleteMany();
  await seedCatalogue();
});
beforeEach(async () => {
  await clear();
  forgetCatalogue();
});
afterAll(async () => {
  await clear();
  await db.catalogueProduct.deleteMany();
  await db.$disconnect();
});

describe("the catalogue in memory", () => {
  it("is read from the catalogue copy with every cleaned attribute", async () => {
    const index = await loadCatalogue(db, SHOP, NOW);
    expect(index.products).toHaveLength(ROWS.length);
    for (const title of ["Turquoise Stud Earrings", "Mandala Cork Soy Wax Candle", "Gold Star Nose Stud", "Canvas Zip Pouch"]) {
      const expected = product(title);
      const { tokens, ...read } = index.byId.get(expected.id)!;
      expect({ ...read, materials: [...read.materials].sort(), styles: [...read.styles].sort() }).toEqual({
        ...read,
        handle: expected.handle,
        vendor: expected.vendor,
        category: expected.category,
        type: expected.type,
        band: expected.band,
        price: expected.price,
        since: expected.since,
        stones: expected.stones,
        materials: [...expected.materials].sort(),
        styles: [...expected.styles].sort(),
      });
      expect([...tokens].sort()).toEqual([...expected.tokens].sort());
    }
    expect(index.sellerSize.get("Art Palace")).toBe(44);
    expect(index.sellerBySlug.get("pyramid-and-precious")).toBe("Pyramid and Precious");
  });

  it("counts people, not page loads, and never bots, for popularity", async () => {
    const ring = "Turquoise Ring";
    // Three people view the ring; one of them five times and adds it to the cart.
    for (let i = 0; i < 5; i++) await send(at(-(60 - i) * MINUTE), viewed(ring, { vid: uuid(101), sid: uuid(201) }));
    await send(at(-50 * MINUTE), carted(ring, { vid: uuid(101), sid: uuid(201) }));
    await send(at(-40 * MINUTE), viewed(ring, { vid: uuid(102), sid: uuid(202) }));
    await send(at(-30 * MINUTE), viewed(ring, { vid: uuid(103), sid: uuid(203) }));
    // A crawler views it as well, and someone viewed another product 40 days ago.
    await send(at(-20 * MINUTE), viewed(ring, { vid: uuid(104), sid: uuid(204) }));
    await db.visitor.update({ where: { shop_id: { shop: SHOP, id: uuid(104) } }, data: { isBot: true, botReason: "test" } });
    await send(at(-40 * DAY), viewed("Bubble Candle", { vid: uuid(105), sid: uuid(205) }));

    const index = await loadCatalogue(db, SHOP, NOW);
    expect(index.byId.get(product(ring).id)).toMatchObject({ views: 3 + 3 * 1, popularity: 1 });
    expect(index.byId.get(product("Bubble Candle").id)).toMatchObject({ views: 0, popularity: 0 }); // older than 30 days
  });

  it("is kept between requests, and refreshed behind the scenes after a product changes", async () => {
    const first = await getCatalogue(db, SHOP, NOW);
    expect(await getCatalogue(db, SHOP, NOW)).toBe(first); // no second read

    const id = BigInt(product("Bubble Candle").id);
    await db.catalogueProduct.update({ where: { shop_id: { shop: SHOP, id } }, data: { available: false } });
    markCatalogueStale(SHOP);
    expect(await getCatalogue(db, SHOP, NOW)).toBe(first); // answered at once from the copy in hand …
    await expect.poll(async () => (await getCatalogue(db, SHOP, NOW)).byId.get(String(id))?.available).toBe(false); // … and current a moment later

    await db.catalogueProduct.update({ where: { shop_id: { shop: SHOP, id } }, data: { available: true } });
  });
});

describe("a visitor's events", () => {
  it("are read newest first, with the customer's other browsers, without bots or old events", async () => {
    await send(at(-70 * DAY), viewed("Bubble Candle")); // too old to matter
    await send(at(-3 * DAY), viewed("Turquoise Ring", { cust: "777" }));
    await send(at(-2 * DAY), viewed("Bubble Candle", { vid: LAPTOP, sid: uuid(2), cust: "777" }));
    await send(at(-DAY), viewed("Organic Cotton Canvas Tote Bag", { vid: OTHER, sid: uuid(3) })); // someone else

    const mine = await loadEvents(db, SHOP, { visitorId: PHONE }, NOW);
    expect(mine.map((e) => [e.name, e.productId])).toEqual([
      ["product_viewed", product("Bubble Candle").id],
      ["product_viewed", product("Turquoise Ring").id],
    ]);
    expect(mine[0]).toMatchObject({ at: NOW.getTime() - 2 * DAY, sessionId: uuid(2), seller: "Ashnur", payload: { productId: gid("Bubble Candle") } });
    expect(await loadEvents(db, SHOP, { customerId: 777n }, NOW)).toHaveLength(2); // found by the customer id alone
    expect(await loadEvents(db, SHOP, { visitorId: OTHER }, NOW)).toHaveLength(1);
    expect(await loadEvents(db, SHOP, {}, NOW)).toEqual([]);
    expect(await loadEvents(db, "another-shop.myshopify.com", { visitorId: PHONE }, NOW)).toEqual([]);

    await db.visitor.update({ where: { shop_id: { shop: SHOP, id: OTHER } }, data: { isBot: true } });
    expect(await loadEvents(db, SHOP, { visitorId: OTHER }, NOW)).toEqual([]);
  });
});

describe("recommendFor", () => {
  it("turns the stored visit into the proposal's profile and a personalised home page", async () => {
    await silverEarringsVisit();
    const answer = await recommendFor(db, { shop: SHOP, placement: "home", visitorId: PHONE, sessionId: uuid(9), log: "off", now: NOW });

    expect(answer.profile.scores.type.get("Earrings")).toBeCloseTo(9 * 0.988, 1); // two hours on
    expect(answer.profile.scores.seller.get("Art Palace")).toBeCloseTo(7 * 0.988, 1);
    expect(answer.profile.searches).toEqual(["silver earrings"]);
    expect(answer.share).toBeCloseTo(0.66, 2);
    expect(answer.sections.map((s) => s.key)).toEqual(["for_you", "similar", "sellers", "new"]);
    expect(answer.sections[0].title).toBe("Recommended for you");
    expect(answer.sections[0].items[0]).toMatchObject({ type: "Earrings", vendor: "Art Palace", source: "personal" });
    expect(answer.sections.flatMap((s) => s.items.map((i) => i.id))).not.toContain(product("Turquoise Stud Earrings").id); // in the cart
    expect(answer.requestId).toBeNull();
    expect(await db.recRequest.count()).toBe(0);
  });

  it("answers someone unknown, or someone who did not consent, with the non-personal lists", async () => {
    const answer = await recommendFor(db, { shop: SHOP, placement: "home", log: "await", now: NOW });
    expect(answer.share).toBe(0);
    expect(answer.sections[0]).toMatchObject({ key: "for_you", title: "Popular and new" });
    expect(answer.sections[0].items).toHaveLength(12);
    expect(await db.recRequest.findUniqueOrThrow({ where: { id: answer.requestId! } })).toMatchObject({ visitorId: null, placement: "home", personalShare: 0 });

    const unknown = await recommendFor(db, { shop: SHOP, placement: "home", visitorId: OTHER, log: "off", now: NOW });
    expect(unknown.share).toBe(0);
  });

  it("gives a logged-in customer one profile across their browsers", async () => {
    await send(at(-60 * MINUTE), viewed("Turquoise Ring", { cust: "777" }), viewed("Moonstone Ring", { cust: "777" }));
    await send(at(-30 * MINUTE), viewed("Bubble Candle", { vid: LAPTOP, sid: uuid(2), cust: "777" }));
    const onLaptop = await recommendFor(db, { shop: SHOP, placement: "home", visitorId: LAPTOP, log: "off", now: NOW });
    expect([...onLaptop.profile.scores.type.keys()].sort()).toEqual(["Candles", "Rings"]);
    // A browser that has never been seen, but is logged in as the same customer.
    const fresh = await recommendFor(db, { shop: SHOP, placement: "home", visitorId: OTHER, customerId: 777n, log: "off", now: NOW });
    expect(fresh.profile.viewed).toHaveLength(3);
  });

  it("ignores a visitor marked as a bot", async () => {
    await silverEarringsVisit();
    await db.visitor.update({ where: { shop_id: { shop: SHOP, id: PHONE } }, data: { isBot: true } });
    expect((await recommendFor(db, { shop: SHOP, placement: "home", visitorId: PHONE, log: "off", now: NOW })).share).toBe(0);
  });
});

describe("the recommendation log", () => {
  it("records every answer with its products, in order", async () => {
    await silverEarringsVisit();
    const answer = await recommendFor(db, { shop: SHOP, placement: "product", visitorId: PHONE, sessionId: uuid(9), productId: product("Turquoise Ring").id, log: "await", now: NOW });

    const request = await db.recRequest.findUniqueOrThrow({ where: { id: answer.requestId! }, include: { items: { orderBy: [{ section: "asc" }, { position: "asc" }] } } });
    expect(request).toMatchObject({ shop: SHOP, visitorId: PHONE, sessionId: uuid(9), placement: "product", contextProductId: BigInt(product("Turquoise Ring").id), algorithm: "v1", createdAt: NOW });
    expect(request.personalShare).toBeCloseTo(0.66, 2);
    expect(request.items).toHaveLength(answer.sections.reduce((sum, s) => sum + s.items.length, 0));
    const similar = answer.sections.find((s) => s.key === "similar")!;
    expect(request.items.filter((i) => i.section === "similar").map((i) => String(i.productId))).toEqual(similar.items.map((i) => i.id));
    expect(request.items.every((i) => i.impressedAt === null && i.clickedAt === null)).toBe(true);
  });

  it("notes what the storefront reports as seen and clicked, once, and only for the visitor who was shown it", async () => {
    const answer = await recommendFor(db, { shop: SHOP, placement: "home", visitorId: PHONE, log: "await", now: NOW, sections: ["for_you"] });
    const [first, second, third] = answer.sections[0].items;
    const report = (name: string, data: Record<string, unknown>, vid = PHONE) => send(at(MINUTE), { name, vid, sid: vid === PHONE ? uuid(1) : uuid(3), data: { requestId: answer.requestId, ...data } });
    const item = (id: string) => db.recItem.findFirstOrThrow({ where: { requestId: answer.requestId!, productId: BigInt(id) } });

    await report("setu:rec_impression", { productIds: [first.id, second.id] });
    expect((await item(first.id)).impressedAt).toEqual(at(MINUTE));
    expect((await item(second.id)).impressedAt).toEqual(at(MINUTE));
    expect((await item(third.id)).impressedAt).toBeNull();

    await report("setu:rec_clicked", { productId: third.id, position: 3 }); // a click implies it was seen
    expect(await item(third.id)).toMatchObject({ impressedAt: at(MINUTE), clickedAt: at(MINUTE) });

    // Someone else cannot report on this visitor's answer, and a made-up answer id changes nothing.
    await report("setu:rec_clicked", { productId: first.id }, OTHER);
    expect((await item(first.id)).clickedAt).toBeNull();
    await send(at(MINUTE), { name: "setu:rec_clicked", data: { requestId: uuid(999), productId: first.id } });
    await send(at(MINUTE), { name: "setu:rec_clicked", data: { requestId: "not-an-id", productId: first.id } });
    expect((await item(first.id)).clickedAt).toBeNull();
    expect(await db.visitorEvent.count({ where: { name: { startsWith: "setu:rec_" } } })).toBe(5); // the events themselves are all kept
  });

  it("leaves out a product shown three times in a week without a click", async () => {
    const ask = (now: Date) => recommendFor(db, { shop: SHOP, placement: "home", visitorId: PHONE, log: "await", now, sections: ["for_you"] });
    // The same list three days running would rotate, so three answers on the same day: the same product leads each time.
    let lead = "";
    for (let i = 0; i < 3; i++) {
      const answer = await ask(at(i * MINUTE));
      lead = answer.sections[0].items[0].id;
      await send(at(i * MINUTE + 1000), { name: "setu:rec_impression", data: { requestId: answer.requestId, productIds: [lead, answer.sections[0].items[1].id].slice(0, i === 2 ? 1 : 2) } });
    }
    expect(await loadIgnored(db, SHOP, PHONE, at(10 * MINUTE))).toEqual([lead]); // the second product was seen only twice
    const fourth = await ask(at(10 * MINUTE));
    expect(fourth.sections[0].items.map((i) => i.id)).not.toContain(lead);
    expect(fourth.sections[0].items).toHaveLength(12);

    // Eight days later it may be shown again; and a click at any point would have kept it in.
    expect(await loadIgnored(db, SHOP, PHONE, at(8 * DAY))).toEqual([]);
    await send(at(11 * MINUTE), { name: "setu:rec_clicked", data: { requestId: fourth.requestId, productId: fourth.sections[0].items[0].id } });
    await db.recItem.updateMany({ where: { productId: BigInt(lead), request: { visitorId: PHONE } }, data: { clickedAt: at(0) } });
    expect(await loadIgnored(db, SHOP, PHONE, at(12 * MINUTE))).toEqual([]);
  });

  it("is erased with the visitor, the customer or the shop, and after 90 days", async () => {
    const ask = (visitorId: string | null, now = NOW) => recommendFor(db, { shop: SHOP, placement: "home", visitorId, log: "await", now, sections: ["for_you"] });
    await send(at(-MINUTE), viewed("Turquoise Ring"), viewed("Bubble Candle", { vid: LAPTOP, sid: uuid(2), cust: "777" }));
    await ask(PHONE);
    await ask(LAPTOP);
    await ask(null);
    await ask(null, at(-100 * DAY));
    expect(await db.recRequest.count()).toBe(4);
    expect(await db.recItem.count()).toBe(48);

    await deleteVisitor(db, SHOP, PHONE, "consent_withdrawn");
    expect(await db.recRequest.count({ where: { visitorId: PHONE } })).toBe(0);
    expect(await db.recItem.count()).toBe(36); // the items went with their answer

    await deleteCustomer(db, SHOP, 777n, "customers/redact");
    expect(await db.recRequest.count({ where: { visitorId: LAPTOP } })).toBe(0);

    await purgeExpired(db, NOW);
    expect((await db.recRequest.findMany()).map((r) => r.createdAt)).toEqual([NOW]); // the 100-day-old answer is gone

    await saveFirstVisit(db, SHOP, { heading: "Our favourites", productIds: [product_("Bubble Candle")] });
    await deleteShop(db, SHOP, "shop/redact");
    expect(await db.recRequest.count()).toBe(0);
    expect(await db.firstVisitList.count()).toBe(0);
    expect(await getFirstVisit(db, SHOP)).toBeNull(); // and not kept in memory either
    await seedCatalogue(); // the shop's catalogue copy went too: put it back for the tests that follow
  });
});

describe("the team's preview", () => {
  it("lists recent visitors and shows one visitor's interests, lists and latest activity", async () => {
    await silverEarringsVisit();
    await send(at(-5 * MINUTE), viewed("Bubble Candle", { vid: LAPTOP, sid: uuid(2), cust: "777" }));

    const visitors = await recentVisitors(db, SHOP);
    expect(visitors.map((v) => [v.id, v.events, v.loggedIn])).toEqual([
      [LAPTOP, 1, true],
      [PHONE, 6, false],
    ]);

    const preview = (await visitorPreview(db, SHOP, PHONE))!;
    expect(preview.knowledge).toMatchObject({ positives: 6, eventsRead: 6 });
    expect(preview.knowledge.personalShare).toBeGreaterThan(60);
    expect(preview.interests.find((row) => row.dimension === "type")!.values[0].value).toBe("Earrings");
    expect(preview.interests.find((row) => row.dimension === "keyword")!.values[0].value).toBe("silver earrings");
    expect(preview.facts.cart).toEqual([product("Turquoise Stud Earrings").title]);
    expect(preview.home.map((s) => s.key)).toEqual(["for_you", "similar", "sellers", "new", "again"]);
    // The earrings in their cart: the row of what they ordered or put in the cart before.
    expect(preview.home[4]).toMatchObject({ title: "Pick up where you left off", items: [{ title: product("Turquoise Stud Earrings").title, source: "carted" }] });
    expect(preview.home[0].spread.limit).toBeNull(); // no limit per seller
    expect(preview.home[0].spread.most).toBeGreaterThan(3); // the best matches, whoever sells them
    expect(preview.product!.title).toBe(product("925 Sterling Silver Minimalist Stud Earrings").title); // the product viewed last
    expect(preview.product!.sections[0].key).toBe("similar");
    expect(preview.activity[0]).toMatchObject({ what: "Added to cart", detail: product("Turquoise Stud Earrings").title });
    expect(preview.activity.map((a) => a.what)).toContain("Searched");
    expect(() => JSON.stringify(preview)).not.toThrow(); // plain data for the page
    expect(await db.recRequest.count()).toBe(0); // looking does not write anything

    expect(await visitorPreview(db, SHOP, OTHER)).toBeNull();
    expect((await newVisitorPreview(db, SHOP))[0]).toMatchObject({ key: "for_you", title: "Popular and new" });
  });
});

describe("the Visitors pages", () => {
  /** Renders a page the way the server does, with `data` as what its loader returned. */
  function render(Page: ComponentType, data: unknown): string {
    const Stub = createRoutesStub([{ id: "page", path: "/", Component: Page, loader: () => data }]);
    return renderToString(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: { page: data } } }));
  }
  const text = (html: string) => html.replace(/<!--.*?-->/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'");

  it("show the list of visitors and what a first-time visitor would get", async () => {
    await silverEarringsVisit();
    const html = text(render(VisitorsPage, { shop: SHOP, visitors: await recentVisitors(db, SHOP), preview: await newVisitorPreview(db, SHOP) }));
    expect(html).toContain("Recent visitors");
    expect(html).toContain(`href="/app/recommendations/visitors/${PHONE}"`);
    expect(html).toContain("Popular and new");
    expect(html).toContain(`href="https://${SHOP}/products/p-`);
    expect(html).toContain("There is no limit per seller");
    expect(html).not.toContain("(limit");
    expect((html.match(/<tr/g) ?? []).length).toBeGreaterThanOrEqual(15); // the visitor, twelve products, two header rows

    expect(text(render(VisitorsPage, { shop: SHOP, visitors: [], preview: [] }))).toContain("No visitors yet.");
  });

  it("show one visitor's interests, both sets of lists and their activity", async () => {
    await silverEarringsVisit();
    const html = text(render(VisitorPage, { shop: SHOP, ...(await visitorPreview(db, SHOP, PHONE))! }));
    for (const expected of [
      "6 events",
      "of a list is chosen for them",
      "Earrings (8.",
      "Searched for: silver earrings",
      "In the cart (never recommended): Turquoise Stud Earrings 925 Sterling Silver for Women",
      "Recommended for you",
      "Based on your recent browsing",
      "More from sellers you like",
      "There is no limit per seller: the best products are shown, whoever sells them.",
      `What they would see on the page of "925 Sterling Silver Minimalist Stud Earrings"`,
      "Similar products",
      "Added to cart",
      "Their interests",
      "Exploration",
    ]) {
      expect(html, expected).toContain(expected);
    }
    expect(html).not.toContain("undefined");
    expect(html).not.toContain("NaN");

    // A visitor about whom nothing is known yet.
    await send(at(-MINUTE), { name: "page_viewed", vid: OTHER, sid: uuid(3) });
    const blank = text(render(VisitorPage, { shop: SHOP, ...(await visitorPreview(db, SHOP, OTHER))! }));
    expect(blank).toContain("Nothing yet.");
    expect(blank).toContain("Popular and new");
    expect(blank).not.toContain("What they would see on the page of");
  });
});

describe("what the team sets for first-time visitors", () => {
  const candle = product_("Bubble Candle");
  const ring = product_("Turquoise Ring");
  const bangle = product_("Brass Bangle Gold Plated");
  function render(Page: ComponentType, data: unknown): string {
    const Stub = createRoutesStub([{ id: "page", path: "/", Component: Page, loader: () => data, action: () => null }]);
    return renderToString(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: { page: data } } }))
      .replace(/<!--.*?-->/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'");
  }

  it("stores the heading and the products in their order, tidied up", async () => {
    expect(await getFirstVisit(db, SHOP)).toBeNull();
    const result = await saveFirstVisit(db, SHOP, {
      heading: "  Our\tfavourites \n this week ",
      productIds: [`gid://shopify/Product/${ring}`, candle, Number(bangle), ring], // as the picker gives them, as numbers, and one twice
      fill: false,
    });
    expect(result).toEqual({ ok: true, saved: { heading: "Our favourites this week", productIds: [ring, candle, bangle], fill: false } });
    expect(await getFirstVisit(db, SHOP)).toEqual({ heading: "Our favourites this week", productIds: [ring, candle, bangle], fill: false, loggedInHeading: null });
    forgetFirstVisit(); // read from the table, not from memory
    expect(await getFirstVisit(db, SHOP)).toEqual({ heading: "Our favourites this week", productIds: [ring, candle, bangle], fill: false, loggedInHeading: null });

    // Saving again replaces everything; an empty heading and no products is the automatic row.
    expect(await saveFirstVisit(db, SHOP, { heading: "", productIds: [] })).toEqual({ ok: true, saved: { heading: null, productIds: [], fill: true } });
    expect(await db.firstVisitList.count()).toBe(1);
  });

  it("refuses what it cannot use, and keeps what was saved before", async () => {
    await saveFirstVisit(db, SHOP, { heading: "Our favourites", productIds: [candle] });
    for (const [input, message] of [
      [null, "Nothing to save."],
      ["text", "Nothing to save."],
      [{ heading: "x".repeat(61), productIds: [] }, "at most 60 characters"],
      [{ heading: "", productIds: "1,2" }, "could not be read"],
      [{ heading: "", productIds: [candle, "not-a-product"] }, "could not be read"],
      [{ heading: "", productIds: [candle, -5] }, "could not be read"],
      [{ heading: "", productIds: Array.from({ length: 25 }, (_, i) => String(5000 + i)) }, "At most 24 products"],
    ] as [unknown, string][]) {
      const result = await saveFirstVisit(db, SHOP, input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      expect(result.ok === false && result.error).toContain(message);
    }
    expect(await getFirstVisit(db, SHOP)).toEqual({ heading: "Our favourites", productIds: [candle], fill: true, loggedInHeading: null });
  });

  it("gives the page the picks with a note on any that cannot be shown, and the row as visitors get it", async () => {
    await db.catalogueProduct.update({ where: { shop_id: { shop: SHOP, id: BigInt(ring) } }, data: { available: false } });
    try {
      await saveFirstVisit(db, SHOP, { heading: "Our favourites", productIds: [candle, ring, "424242", bangle] });
      const page = await firstVisitPage(db, SHOP);
      expect(page).toMatchObject({ heading: "Our favourites", defaultHeading: "Popular and new", fill: true, maxPicks: 24, maxHeading: 60 });
      expect(page.picks).toEqual([
        { id: candle, title: product("Bubble Candle").title, vendor: product("Bubble Candle").vendor, state: "ok" },
        { id: ring, title: product("Turquoise Ring").title, vendor: product("Turquoise Ring").vendor, state: "unavailable" },
        { id: "424242", title: "Product 424242", vendor: "", state: "missing" },
        { id: bangle, title: product("Brass Bangle Gold Plated").title, vendor: product("Brass Bangle Gold Plated").vendor, state: "ok" },
      ]);
      expect(page.preview.map((s) => [s.key, s.title])).toEqual([["for_you", "Our favourites"]]);
      expect(page.preview[0].items.slice(0, 2).map((i) => i.id)).toEqual([candle, bangle]); // the two that can be shown
      expect(() => JSON.stringify(page)).not.toThrow();
      expect(await db.recRequest.count()).toBe(0); // looking does not write anything

      const html = render(FirstVisitPage, { shop: SHOP, ...page });
      for (const expected of [
        "First-time visitors",
        `value="Our favourites"`,
        `placeholder="Popular and new"`,
        "Products shown first (4 of at most 24)",
        product("Bubble Candle").title,
        "Not on sale right now",
        "Not in the app's copy of the catalogue yet",
        "Add or change products",
        "Fill the remaining places automatically",
        "What a first-time visitor gets on the home page now",
        "Hand-picked",
        "Picked by the team",
      ]) {
        expect(html, expected).toContain(expected);
      }
      expect(html).toMatch(/<s-checkbox[^>]* checked=/); // filling is on
      expect(html).not.toContain("not saved yet");
      expect(html).not.toContain("undefined");
    } finally {
      await db.catalogueProduct.update({ where: { shop_id: { shop: SHOP, id: BigInt(ring) } }, data: { available: true } });
    }

    // Nothing set yet: an empty page that explains itself.
    await db.firstVisitList.deleteMany();
    forgetFirstVisit();
    forgetCatalogue();
    const empty = render(FirstVisitPage, { shop: SHOP, ...(await firstVisitPage(db, SHOP)) });
    expect(empty).toContain("No products picked: the whole row is chosen automatically.");
    expect(empty).toContain("Add products");
    expect(empty).toContain("Popular and new");
    expect(empty).not.toContain("Hand-picked");
  });

  it("turns the product picker's selection into the new list: order kept, new products at the end, unticked ones gone", () => {
    const current = [
      { id: "1", title: "One", vendor: "A", state: "ok" as const },
      { id: "2", title: "Two", vendor: "B", state: "unavailable" as const },
      { id: "3", title: "Three", vendor: "C", state: "ok" as const },
    ];
    const picked = (id: string, title: string) => ({ id: `gid://shopify/Product/${id}`, title, vendor: "V" });
    expect(merge(current, [picked("9", "Nine"), picked("3", "Three"), picked("1", "One"), picked("7", "Seven")])).toEqual([
      current[0],
      current[2],
      { id: "9", title: "Nine", vendor: "V", state: "new" },
      { id: "7", title: "Seven", vendor: "V", state: "new" },
    ]);
    expect(merge(current, [])).toEqual([]);
    expect(merge([], [picked("5", "Five")])).toEqual([{ id: "5", title: "Five", vendor: "V", state: "new" }]);
  });
});

describe("the team's heading for logged-in customers", () => {
  function render(Page: ComponentType, data: unknown): string {
    const Stub = createRoutesStub([{ id: "page", path: "/", Component: Page, loader: () => data, action: () => null }]);
    return renderToString(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: { page: data } } }))
      .replace(/<!--.*?-->/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'");
  }

  it("is stored on its own: saving it leaves the first-time settings alone, and the other way round", async () => {
    await saveFirstVisit(db, SHOP, { heading: "Our favourites", productIds: [product_("Bubble Candle")], fill: false });
    expect(await saveLoggedInHeading(db, SHOP, { heading: "  Picked for   you, {name} " })).toEqual({ ok: true, saved: "Picked for you, {name}" });
    const both = { heading: "Our favourites", productIds: [product_("Bubble Candle")], fill: false, loggedInHeading: "Picked for you, {name}" };
    expect(await getFirstVisit(db, SHOP)).toEqual(both);
    await saveFirstVisit(db, SHOP, { heading: "This week", productIds: [], fill: true });
    expect(await getFirstVisit(db, SHOP)).toEqual({ heading: "This week", productIds: [], fill: true, loggedInHeading: "Picked for you, {name}" });
    forgetFirstVisit(); // as stored, not as remembered
    expect((await getFirstVisit(db, SHOP))!.loggedInHeading).toBe("Picked for you, {name}");

    // Emptied again: back to the usual headings.
    expect(await saveLoggedInHeading(db, SHOP, { heading: "" })).toEqual({ ok: true, saved: null });
    expect((await getFirstVisit(db, SHOP))!.loggedInHeading).toBeNull();

    // With nothing saved before, it creates the settings with the automatic first-time row.
    await db.firstVisitList.deleteMany();
    forgetFirstVisit();
    await saveLoggedInHeading(db, SHOP, { heading: "Welcome back" });
    expect(await getFirstVisit(db, SHOP)).toEqual({ heading: null, productIds: [], fill: true, loggedInHeading: "Welcome back" });
  });

  it("refuses a heading it cannot use", async () => {
    for (const [input, message] of [
      [null, "Nothing to save."],
      [{ heading: "x".repeat(61) }, "at most 60 characters"],
      [{ heading: "Hello {first_name}" }, "write {name} exactly like that"],
      [{ heading: "Hello {{ customer.email }}" }, "write {name} exactly like that"],
      [{ heading: "{name}" }, "needs some words besides the name"],
    ] as [unknown, string][]) {
      const result = await saveLoggedInHeading(db, SHOP, input);
      expect(result.ok, JSON.stringify(input)).toBe(false);
      expect(result.ok === false && result.error).toContain(message);
    }
    expect(await db.firstVisitList.count()).toBe(0);
  });

  it("has a page that shows how the saved heading reads with and without a name", async () => {
    expect(await loggedInPage(db, SHOP)).toEqual({ heading: "", maxHeading: 60, nameMark: "{name}", example: null });
    const empty = render(LoggedInPage, await loggedInPage(db, SHOP));
    expect(empty).toContain("Logged-in customers");
    expect(empty).toContain("Nothing saved: logged-in customers get the same headings as everyone else.");
    expect(empty).toContain(`placeholder="Picked for you, {name}"`);

    await saveLoggedInHeading(db, SHOP, { heading: "Picked for you, {name}" });
    const page = await loggedInPage(db, SHOP);
    expect(page).toEqual({ heading: "Picked for you, {name}", maxHeading: 60, nameMark: "{name}", example: { named: "Picked for you, Priya", unnamed: "Picked for you" } });
    const html = render(LoggedInPage, page);
    for (const expected of [`value="Picked for you, {name}"`, `a customer called Priya reads "Picked for you, Priya"`, `reads "Picked for you".`, "Ordered or added to the cart before", "this app never receives it"]) {
      expect(html, expected).toContain(expected);
    }
    expect(html).not.toContain("undefined");
  });
});

describe("GET /apps/setu-seller/recs", () => {
  /** A request as Shopify's app proxy forwards it: its own parameters added, then signed with the app's secret. */
  function proxied(params: Record<string, string>, options: { secret?: string; shop?: string } = {}) {
    const all: Record<string, string> = {
      ...params,
      shop: options.shop ?? SHOP,
      path_prefix: "/apps/setu-seller",
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const message = Object.entries(all)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("");
    const signature = createHmac("sha256", options.secret ?? "test-secret").update(message).digest("hex");
    return new Request(`https://discovery.test/proxy/recs?${new URLSearchParams({ ...all, signature })}`);
  }
  const call = async (request: Request) => {
    try {
      return await recs({ request, params: {}, context: {} } as Parameters<typeof recs>[0]);
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  };

  it("answers a signed request with product ids in order, and logs it", async () => {
    await silverEarringsVisit();
    const response = await call(proxied({ placement: "home", vid: PHONE, sid: uuid(9) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();

    expect(body.personal_share).toBeGreaterThan(0.6);
    expect(body.profile_version).toMatch(/^6\./);
    expect(body.sections.map((s: { key: string }) => s.key)).toEqual(["for_you", "similar", "sellers", "new"]);
    expect(Object.keys(body.sections[0].items[0]).sort()).toEqual(["handle", "id", "source"]); // nothing else leaves the server
    expect(body.sections[0].items).toHaveLength(12);
    await expect.poll(() => db.recRequest.count({ where: { id: body.request_id, visitorId: PHONE, placement: "home" } })).toBe(1); // written after answering
    await expect.poll(() => db.recItem.count({ where: { requestId: body.request_id } })).toBeGreaterThan(20);
  });

  it("reads the page it is asked for: product, cart contents, products to leave out, size", async () => {
    const ring = product("Turquoise Ring");
    const onProduct = await (await call(proxied({ placement: "product", product: `gid://shopify/Product/${ring.id}`, limit: "4" }))).json();
    expect(onProduct.sections.map((s: { key: string }) => s.key)).toEqual(["similar", "complementary", "more_from_seller"]);
    expect(onProduct.sections.every((s: { items: unknown[] }) => s.items.length <= 4)).toBe(true);

    const candle = product("Bubble Candle").id;
    const first = (await (await call(proxied({ placement: "collection", collection_title: "Candles" }))).json()).sections[0];
    expect(first).toMatchObject({ key: "popular", title: "Popular in Candles" });
    const without = (await (await call(proxied({ placement: "collection", collection_title: "Candles", exclude: `${candle},junk` }))).json()).sections[0];
    expect(without.items.map((i: { id: string }) => i.id)).not.toContain(candle);

    const cart = await (await call(proxied({ placement: "cart", cart: candle }))).json();
    expect(cart.sections[0]).toMatchObject({ key: "complementary", title: "Goes well with your cart" });

    const chosen = await (await call(proxied({ placement: "nonsense", sections: "new,bogus", vid: "not-a-uuid", limit: "abc" }))).json();
    expect(chosen.sections.map((s: { key: string }) => s.key)).toEqual(["new"]); // unknown values are ignored, not errors
    await expect.poll(() => db.recRequest.count()).toBe(5);
  });

  it("answers the storefront rows with Liquid for Shopify to fill in: one list, handles only", async () => {
    await silverEarringsVisit();
    const response = await call(proxied({ render: "cards", placement: "home", list: "for_you", vid: PHONE, sid: uuid(9), limit: "8" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/liquid");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(body.startsWith("{% layout none %}")).toBe(true); // a fragment, not a whole store page
    expect(body).toContain(`data-section="for_you" data-title="Recommended for you"`);
    expect(body.match(/all_products\['p-\d+'\]/g)).toHaveLength(8);
    expect(body).not.toContain("Sterling Silver"); // no titles, no prices: Shopify supplies them

    const requestId = /data-request-id="([0-9a-f-]{36})"/.exec(body)![1];
    await expect.poll(() => db.recItem.count({ where: { requestId, section: "for_you" } })).toBe(8);
    expect(await db.recItem.count({ where: { requestId } })).toBe(8); // only the list that was asked for

    // Without saying which list: the first one for that page. Never more products than Liquid can look up.
    const product = await (await call(proxied({ render: "cards", placement: "product", product: product_("Turquoise Ring"), limit: "500" }))).text();
    expect(product).toContain(`data-section="similar"`);
    expect(product.match(/all_products\[/g)!.length).toBeLessThanOrEqual(20);
    // Nothing to show: an empty answer the script understands, and nothing logged for it.
    const nothing = await (await call(proxied({ render: "cards", placement: "cart", list: "complementary", cart: "" }))).text();
    // A list that does not exist is not an error: the page's own list is used.
    expect(await (await call(proxied({ render: "cards", placement: "home", list: "nonsense" }))).text()).toContain(`data-section="for_you"`);
    expect(nothing).toContain("data-setu-rec-result data-empty");
    await expect.poll(() => db.recRequest.count()).toBe(3);
  });

  it("uses the customer id Shopify adds for a logged-in buyer, but only in a browser that accepted tracking", async () => {
    await send(at(-60 * MINUTE), viewed("Turquoise Ring", { cust: "777" }), carted("Turquoise Ring", { cust: "777" }));
    // A new browser of the same customer, with consent: it knows them at once.
    const consented = await (await call(proxied({ placement: "home", vid: OTHER, logged_in_customer_id: "777" }))).json();
    expect(consented.personal_share).toBeGreaterThan(0.4);
    // The same customer in a browser without consent (no visitor id): nothing personal, and no id in the log.
    const without = await (await call(proxied({ placement: "home", sid: uuid(5), logged_in_customer_id: "777" }))).json();
    expect(without.personal_share).toBe(0);
    await expect.poll(() => db.recRequest.count()).toBe(2); // let the log entries land before the next test starts
    expect(await db.recRequest.findUniqueOrThrow({ where: { id: without.request_id } })).toMatchObject({ visitorId: null, sessionId: null });
  });

  it("refuses a request that Shopify did not sign, and a shop that is not allowed", async () => {
    expect((await call(proxied({ placement: "home" }, { secret: "someone-elses-secret" }))).status).toBe(400);
    expect((await call(new Request(`https://discovery.test/proxy/recs?shop=${SHOP}&placement=home`))).status).toBe(400);
    const tampered = proxied({ placement: "home", vid: PHONE });
    expect((await call(new Request(tampered.url.replace(PHONE, LAPTOP)))).status).toBe(400);
    expect((await call(proxied({ placement: "home" }, { shop: "q0zr1f-0m.myshopify.com" }))).status).toBe(403); // the live store
    expect(await db.recRequest.count()).toBe(0);
  });

  it("carries what the team set for first-time visitors: the heading and the picked products first, and the log says which were picked", async () => {
    const [ring, candle, bangle] = [product_("Turquoise Ring"), product_("Bubble Candle"), product_("Brass Bangle Gold Plated")];
    await saveFirstVisit(db, SHOP, { heading: `Our "favourites" & more`, productIds: [ring, candle, bangle] });

    const body = await (await call(proxied({ render: "cards", placement: "home", list: "for_you", limit: "12" }))).text();
    expect(body).toContain(`data-title="Our &quot;favourites&quot; &amp; more"`);
    const handles = [...body.matchAll(/all_products\['(p-\d+)'\]/g)].map((m) => m[1]);
    expect(handles).toHaveLength(12);
    expect(handles.slice(0, 3)).toEqual([product("Turquoise Ring").handle, product("Bubble Candle").handle, product("Brass Bangle Gold Plated").handle]);

    const requestId = /data-request-id="([0-9a-f-]{36})"/.exec(body)![1];
    await expect.poll(() => db.recItem.count({ where: { requestId } })).toBe(12);
    const logged = await db.recItem.findMany({ where: { requestId }, orderBy: { position: "asc" } });
    expect(logged.slice(0, 3).map((item) => [String(item.productId), item.source])).toEqual([
      [ring, "curated"],
      [candle, "curated"],
      [bangle, "curated"],
    ]);
    expect(logged.slice(3).every((item) => item.source === "popular" || item.source === "new")).toBe(true);

    // The JSON answer carries it too.
    const json = await (await call(proxied({ placement: "home" }))).json();
    expect(json.sections[0]).toMatchObject({ key: "for_you", title: `Our "favourites" & more` });
    expect(json.sections[0].items.slice(0, 3).map((item: { source: string }) => item.source)).toEqual(["curated", "curated", "curated"]);

    // A visitor we know gets their own row, not the team's.
    await silverEarringsVisit();
    const known = await (await call(proxied({ render: "cards", placement: "home", list: "for_you", vid: PHONE, sid: uuid(9) }))).text();
    expect(known).toContain(`data-title="Recommended for you"`);

    // A change is live with the next request: no waiting for the five minutes in memory.
    await saveFirstVisit(db, SHOP, { heading: "", productIds: [] });
    expect(await (await call(proxied({ render: "cards", placement: "home", list: "for_you" }))).text()).toContain(`data-title="Popular and new"`);
  });

  it("gives a logged-in customer the team's heading, with their name left for Shopify to fill in", async () => {
    await saveLoggedInHeading(db, SHOP, { heading: "Picked for you, {name}" });

    // Logged in (Shopify adds the customer id to the request), tracking not accepted: the heading still applies.
    const loggedIn = await (await call(proxied({ render: "cards", placement: "home", list: "for_you", logged_in_customer_id: "777" }))).text();
    expect(loggedIn).toContain(`data-title="{%- if customer.first_name != blank -%}Picked for you, {{ customer.first_name | escape }}{%- else -%}Picked for you{%- endif -%}"`);
    // Not logged in: the usual heading.
    const guest = await (await call(proxied({ render: "cards", placement: "home", list: "for_you" }))).text();
    expect(guest).toContain(`data-title="Popular and new"`);
    expect(guest).not.toContain("customer.first_name");
    // An empty customer id is not a login.
    expect(await (await call(proxied({ render: "cards", placement: "home", list: "for_you", logged_in_customer_id: "" }))).text()).toContain(`data-title="Popular and new"`);

    // A logged-in customer we know: their own products, the team's heading. Other rows keep their headings.
    await silverEarringsVisit();
    const known = await (await call(proxied({ placement: "home", vid: PHONE, sid: uuid(9), logged_in_customer_id: "777" }))).json();
    expect(known.sections.map((section: { title: string }) => section.title)).toEqual(["Picked for you", "Based on your recent browsing", "More from sellers you like", "New, and matching your interests"]);
    expect(known.personal_share).toBeGreaterThan(0.5);
  });

  it("answers the row of what a visitor ordered or put in the cart before", async () => {
    await silverEarringsVisit(); // ends with a pair of earrings in the cart
    await send(at(-30 * MINUTE), { name: "checkout_completed", data: { lines: [{ productId: gid("Bubble Candle"), quantity: 2 }] } });

    const body = await (await call(proxied({ render: "cards", placement: "home", list: "again", vid: PHONE, sid: uuid(9) }))).text();
    expect(body).toContain(`data-section="again" data-title="Your orders and cart picks"`);
    expect([...body.matchAll(/all_products\['(p-\d+)'\]/g)].map((m) => m[1])).toEqual([product("Bubble Candle").handle, product("Turquoise Stud Earrings").handle]);

    const requestId = /data-request-id="([0-9a-f-]{36})"/.exec(body)![1];
    await expect.poll(() => db.recItem.count({ where: { requestId } })).toBe(2);
    expect((await db.recItem.findMany({ where: { requestId }, orderBy: { position: "asc" } })).map((item) => item.source)).toEqual(["ordered", "carted"]);

    // On the cart page, what is in the cart right there is left out.
    const onCart = await (await call(proxied({ render: "cards", placement: "cart", list: "again", vid: PHONE, sid: uuid(9), cart: product_("Turquoise Stud Earrings") }))).text();
    expect([...onCart.matchAll(/all_products\['(p-\d+)'\]/g)].map((m) => m[1])).toEqual([product("Bubble Candle").handle]);

    // Someone we cannot recognise (no visitor id: tracking not accepted) has no such row: it hides.
    const stranger = await (await call(proxied({ render: "cards", placement: "home", list: "again" }))).text();
    expect(stranger).toContain("data-setu-rec-result data-empty");
    // The main row still leaves both products out.
    const main = await (await call(proxied({ render: "cards", placement: "home", list: "for_you", vid: PHONE, sid: uuid(9), limit: "20" }))).text();
    expect(main).not.toContain(`'${product("Bubble Candle").handle}'`);
    expect(main).not.toContain(`'${product("Turquoise Stud Earrings").handle}'`);
  });

  it("answers a row of several lines: sixteen products", async () => {
    const body = await (await call(proxied({ render: "cards", placement: "home", list: "for_you", limit: "16" }))).text();
    const handles = [...body.matchAll(/all_products\['(p-\d+)'\]/g)].map((m) => m[1]);
    expect(handles).toHaveLength(16);
    expect(new Set(handles).size).toBe(16);
  });
});

describe("sanity", () => {
  it("the fixture and the database hold the same catalogue", async () => {
    const index = await loadCatalogue(db, SHOP, NOW);
    expect(index.available.map((p) => p.id).sort()).toEqual(INDEX.available.map((p) => p.id).sort());
  });
});
