import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configureOrderQueue, drainOrderQueue, enqueueOrder } from "../app/lib/orders/queue.server";
import { catchUpOrders, CHANGED_ORDERS_QUERY } from "../app/lib/orders/catch-up.server";
import { fullSync, type AdminGraphql } from "../app/lib/orders/sync.server";
import type { ShopifyOrder } from "../app/lib/orders/map";
import fixture from "./fixtures/dev-orders-2026-11-20.json";
import { fakeShopify } from "./helpers/fake-shopify";

const db = new PrismaClient();
const shop = "orders-queue-test.myshopify.com";
const orders = () => structuredClone(fixture.orders) as ShopifyOrder[];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const names = async () => [...new Set((await db.vendorOrderLine.findMany({ where: { shop }, select: { orderName: true } })).map((l) => l.orderName))].sort();

/** Shopify, taking 40 ms for each order, and noting how many are read at once. */
function slow(list: ShopifyOrder[]) {
  const real = fakeShopify(list), at = new Map<string, number>();
  const seen = { most: 0, sameTwice: false, reads: 0 };
  const graphql = (async (query: string, o?: { variables?: Record<string, unknown> }) => {
    if (query === CHANGED_ORDERS_QUERY) return { json: async () => ({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map(({ id, updatedAt }) => ({ id, updatedAt })) } } }) };
    const id = String(o?.variables?.id);
    if (!o?.variables?.lineCursor) seen.reads++;
    at.set(id, (at.get(id) ?? 0) + 1);
    if (at.get(id)! > 1) seen.sameTwice = true;
    seen.most = Math.max(seen.most, [...at.values()].filter((n) => n > 0).length);
    const answer = await (await real(query, o)).json();
    await wait(40);
    at.set(id, at.get(id)! - 1);
    return { json: async () => answer };
  }) as AdminGraphql;
  return { graphql, seen };
}

beforeAll(async () => {
  await db.vendorOrderLine.deleteMany({ where: { shop } });
  configureOrderQueue({ debounceMs: 10, retryDelayMs: 10 });
});
afterAll(async () => {
  await db.vendorOrderLine.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.syncState.deleteMany({ where: { shop } });
  await db.$disconnect();
});

describe("a rush of orders", () => {
  it("reads several side by side, one order never twice at the same time, and none is lost", async () => {
    const list = orders(), s = slow(list);
    for (const o of list) enqueueOrder(db, s.graphql, shop, o.id, "webhook:orders/create");
    await wait(30); // reading has begun: the same orders change again
    for (const o of list) enqueueOrder(db, s.graphql, shop, o.id, "webhook:orders/updated");
    await drainOrderQueue(shop);
    expect(await names()).toEqual(["#1001", "#1002", "#1003", "#1004", "#1005"]);
    expect(s.seen.most).toBe(3);
    expect(s.seen.sameTwice).toBe(false);
    expect(s.seen.reads).toBeGreaterThan(list.length); // what changed meanwhile was read again
  });

  it("the catch-up and a webhook asking for the same order take turns", async () => {
    const list = orders().slice(0, 1), s = slow(list);
    await db.vendorOrderLine.deleteMany({ where: { shop } });
    enqueueOrder(db, s.graphql, shop, list[0].id, "webhook:orders/create");
    await wait(20);
    await catchUpOrders(db, s.graphql, shop, 2, new Date());
    await drainOrderQueue(shop);
    expect(s.seen.sameTwice).toBe(false);
    expect(await names()).toEqual(["#1001"]);
  });

  it("right after a start nothing is too fresh: an order of seconds ago whose webhook died with the app is read", async () => {
    const list = orders(), now = new Date();
    await fullSync(db, fakeShopify(list.slice(1)), shop, "test", now);
    list[0].updatedAt = new Date(now.getTime() - 2000).toISOString();
    expect((await names()).includes("#1001")).toBe(false);
    expect(await catchUpOrders(db, slow(list).graphql, shop, 2, now)).toMatchObject({ read: 0 }); // while running: the webhook's to deal with
    expect(await catchUpOrders(db, slow(list).graphql, shop, 2, now, -60_000)).toMatchObject({ read: 1 });
    expect((await names()).includes("#1001")).toBe(true);
  });
});
