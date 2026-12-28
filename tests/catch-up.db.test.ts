import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { catchUpOrders, CHANGED_ORDERS_QUERY } from "../app/lib/orders/catch-up.server";
import { fullSync, type AdminGraphql } from "../app/lib/orders/sync.server";
import { enableVendor } from "../app/lib/vendors/vendors.server";
import { clearOldRecords } from "../app/lib/housekeeping.server";
import type { ShopifyOrder } from "../app/lib/orders/map";
import fixture from "./fixtures/dev-orders-2026-11-20.json";
import { fakeShopify } from "./helpers/fake-shopify";

const db = new PrismaClient();
const shop = "catch-up-test.myshopify.com";
const NOW = new Date("2026-11-20T12:00:00Z");
const orders = () => structuredClone(fixture.orders) as ShopifyOrder[];

/** Shopify, with the list of changed orders beside the ordinary order reads. `asked` counts the orders read in full. */
function store(list: ShopifyOrder[], fail = new Set<string>()) {
  const real = fakeShopify(list);
  const s = { asked: [] as string[], since: "" };
  const graphql = (async (query: string, o?: { variables?: Record<string, unknown> }) => {
    if (query === CHANGED_ORDERS_QUERY) {
      s.since = String(o?.variables?.query);
      return { json: async () => ({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map(({ id, updatedAt }) => ({ id, updatedAt })) } } }) };
    }
    const id = String(o?.variables?.id);
    s.asked.push(id);
    if (fail.has(id)) throw new Error("no answer");
    return real(query, o);
  }) as AdminGraphql;
  return { s, graphql };
}
const names = async () => [...new Set((await db.vendorOrderLine.findMany({ where: { shop }, select: { orderName: true } })).map((l) => l.orderName))].sort();

afterAll(() => db.$disconnect());
beforeEach(async () => {
  await db.vendorOrderLine.deleteMany({ where: { shop } });
  await db.syncState.deleteMany({ where: { shop } });
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
});

describe("catching up on orders the app missed", () => {
  it("reads an order whose webhook was lost, mails its seller once, and leaves the rest alone", async () => {
    const list = orders();
    await fullSync(db, fakeShopify(list.filter((o) => o.name !== "#1004")), shop, "test", NOW);
    const v = await enableVendor(db, shop, "Ashnur", "test");
    await db.vendorUser.create({ data: { shop, vendorId: v.id, email: "owner@ashnur.example", status: "active", role: "owner" } });

    const { s, graphql } = store(list);
    expect(await catchUpOrders(db, graphql, shop, 2, NOW)).toEqual({ checked: 5, read: 1, failed: 0 });
    expect(new Set(s.asked)).toEqual(new Set([list[3].id]));
    expect(s.since).toBe("updated_at:>='2026-11-18T12:00:00.000Z'");
    expect(await names()).toEqual(["#1001", "#1002", "#1003", "#1004", "#1005"]);
    const mailed = await db.mailMessage.count({ where: { shop, template: "order_new" } });
    expect(mailed).toBe(1);

    s.asked = [];
    expect(await catchUpOrders(db, graphql, shop, 2, NOW)).toEqual({ checked: 5, read: 0, failed: 0 });
    expect(s.asked).toEqual([]);
    expect(await db.mailMessage.count({ where: { shop, template: "order_new" } })).toBe(mailed);
  });

  it("reads an order that changed since it was stored", async () => {
    const list = orders();
    await fullSync(db, fakeShopify(list), shop, "test", NOW);
    list[3].updatedAt = "2026-11-20T11:00:00Z";
    list[3].lineItems.nodes[2].unfulfilledQuantity = 0;
    expect(await catchUpOrders(db, store(list).graphql, shop, 2, NOW)).toMatchObject({ read: 1 });
    expect(await db.vendorOrderLine.count({ where: { shop, orderName: "#1004", status: "fulfilled" } })).toBeGreaterThan(0);
  });

  it("leaves a change of the last two minutes to its webhook, and tries an order that failed again next time", async () => {
    const list = orders().slice(0, 2);
    list[0].updatedAt = new Date(NOW.getTime() - 30_000).toISOString();
    const quiet = console.error;
    console.error = () => {};
    try {
      expect(await catchUpOrders(db, store(list, new Set([list[1].id])).graphql, shop, 2, NOW)).toEqual({ checked: 1, read: 0, failed: 1 });
    } finally {
      console.error = quiet;
    }
    expect(await names()).toEqual([]);
    expect(await catchUpOrders(db, store(list).graphql, shop, 2, NOW)).toEqual({ checked: 1, read: 1, failed: 0 });
    expect(await names()).toEqual(["#1002"]);
  });
});

describe("clearing old records", () => {
  it("removes sign-in tries, ended sessions and used-up links past their time, and nothing newer", async () => {
    const day = 24 * 60 * 60 * 1000;
    const ago = (d: number) => new Date(NOW.getTime() - d * day);
    const u = await db.vendorUser.create({ data: { shop, email: "a@b.example", status: "pending" } });
    await db.loginAttempt.deleteMany({ where: { shop } });
    await db.loginAttempt.createMany({ data: [91, 89].map((d) => ({ shop, email: "a@b.example", success: false, createdAt: ago(d) })) });
    for (const d of [31, 29]) {
      await db.portalSession.create({ data: { tokenHash: `s${d}-${shop}`, vendorUserId: u.id, expiresAt: ago(d), lastSeenAt: ago(d) } });
      await db.passwordReset.create({ data: { tokenHash: `r${d}-${shop}`, vendorUserId: u.id, expiresAt: ago(d) } });
    }
    await clearOldRecords(db, NOW);
    expect(await db.loginAttempt.count({ where: { shop } })).toBe(1);
    expect(await db.portalSession.count({ where: { vendorUserId: u.id } })).toBe(1);
    expect(await db.passwordReset.count({ where: { vendorUserId: u.id } })).toBe(1);
    expect(await db.vendorUser.count({ where: { id: u.id } })).toBe(1);
    await db.loginAttempt.deleteMany({ where: { shop } });
  });
});
