import type { PrismaClient } from "@prisma/client";
import { gidToId, orderToLines, type ShopifyOrder, type VendorLine } from "./map";
import { mailOrderChanges, mailSyncFailed } from "../mail/notify.server";

/**
 * Keeps VendorOrderLine in step with Shopify.
 *
 * Webhook payloads are never trusted for content: every webhook only names
 * an order, and the order is re-read from the Admin API (read-only). So the
 * stored lines always match Shopify at the moment of the read, whatever order
 * webhooks arrive in.
 */

export type AdminGraphql = (
  query: string,
  options?: { variables?: Record<string, unknown> },
) => Promise<{ json: () => Promise<{ data?: unknown; errors?: unknown }> }>;

const LINE_PAGE = 50;
const DAY = 24 * 60 * 60 * 1000;

/**
 * Without the extra permission read_all_orders, Shopify shows an app only the
 * orders of the last 60 days and answers "no such order" for older ones. So
 * for an order from before this moment, "Shopify doesn't have it" proves
 * nothing, and the seller's record of it is kept. One day is held back so an
 * order on the edge is never lost to a few minutes' difference. An order that
 * is really deleted is removed by the orders/delete webhook, whatever its age.
 */
export const SHOPIFY_SHOWS_DAYS = 60;
const outOfReach = (now: Date) => new Date(now.getTime() - (SHOPIFY_SHOWS_DAYS - 1) * DAY);

const ORDER_FIELDS = `
  id name createdAt updatedAt cancelledAt currencyCode
  displayFinancialStatus displayFulfillmentStatus
  lineItems(first: ${LINE_PAGE}, after: $lineCursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title variantTitle sku vendor quantity currentQuantity unfulfilledQuantity
      product { id } variant { id }
      originalUnitPriceSet { shopMoney { amount } }
      discountedTotalSet { shopMoney { amount } }
    }
  }
  refunds {
    id
    refundLineItems(first: 100) { nodes { quantity lineItem { id } subtotalSet { shopMoney { amount } } } }
  }
`;

export const ORDER_QUERY = `#graphql
  query SetuVendorOrder($id: ID!, $lineCursor: String) {
    order(id: $id) { ${ORDER_FIELDS} }
  }`;

export const ORDERS_PAGE_QUERY = `#graphql
  query SetuVendorOrdersPage($cursor: String, $lineCursor: String) {
    orders(first: 10, after: $cursor, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ORDER_FIELDS} }
    }
  }`;

type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type RawOrder = Omit<ShopifyOrder, "lineItems"> & { lineItems: Page<ShopifyOrder["lineItems"]["nodes"][number]> };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pauseMs = 2000;
/** Test hook. */
export const configureOrderReads = (o: { pauseMs?: number }) => { pauseMs = o.pauseMs ?? 2000; };
const TRIES = 6;
const throttled = (e: unknown) => /throttled/i.test(e instanceof Error ? `${e.message} ${JSON.stringify((e as { body?: unknown }).body ?? "")}` : JSON.stringify(e ?? ""));

/**
 * One question to Shopify. When Shopify asks the app to slow down
 * ("Throttled": its allowance refills by the second) it waits a little longer
 * each time and asks again, half a minute in all, so a long read of the order
 * history isn't thrown away for being quick.
 */
export async function call<T>(graphql: AdminGraphql, query: string, variables: Record<string, unknown>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let body: { data?: T; errors?: unknown };
    try {
      body = (await (await graphql(query, { variables })).json()) as { data?: T; errors?: unknown };
    } catch (e) {
      // Shopify's library throws the answer's errors instead of returning them.
      if (!throttled(e) || attempt >= TRIES) throw e;
      await wait(pauseMs * attempt);
      continue;
    }
    if (body.errors) {
      if (throttled(body.errors) && attempt < TRIES) { await wait(pauseMs * attempt); continue; }
      throw new Error(`Shopify GraphQL error: ${JSON.stringify(body.errors).slice(0, 500)}`);
    }
    if (!body.data) throw new Error("Shopify GraphQL returned no data");
    return body.data;
  }
}

/** Reads the remaining line items of an order with more than LINE_PAGE lines. */
async function completeLines(graphql: AdminGraphql, order: RawOrder): Promise<ShopifyOrder> {
  const nodes = [...order.lineItems.nodes];
  let page = order.lineItems.pageInfo;
  while (page.hasNextPage) {
    const data = await call<{ order: RawOrder | null }>(graphql, ORDER_QUERY, { id: order.id, lineCursor: page.endCursor });
    if (!data.order) break;
    nodes.push(...data.order.lineItems.nodes);
    page = data.order.lineItems.pageInfo;
  }
  return { ...order, lineItems: { nodes } };
}

export async function fetchOrder(graphql: AdminGraphql, orderGid: string): Promise<ShopifyOrder | null> {
  const data = await call<{ order: RawOrder | null }>(graphql, ORDER_QUERY, { id: orderGid, lineCursor: null });
  return data.order ? completeLines(graphql, data.order) : null;
}

const toRow = (shop: string, l: VendorLine) => ({ shop, ...l });

/** Replaces the stored lines of one order with what Shopify says now. Idempotent. */
export async function saveOrder(db: PrismaClient, shop: string, order: ShopifyOrder, actor: string) {
  const lines = orderToLines(order);
  const orderId = gidToId(order.id);
  const keep = lines.map((l) => l.lineItemId);
  await db.$transaction([
    db.vendorOrderLine.deleteMany({ where: { shop, orderId, lineItemId: { notIn: keep } } }),
    ...lines.map((l) =>
      db.vendorOrderLine.upsert({
        where: { shop_lineItemId: { shop, lineItemId: l.lineItemId } },
        create: toRow(shop, l),
        update: toRow(shop, l),
      }),
    ),
    db.auditLog.create({
      data: {
        shop, actor, action: "order.synced", target: `order:${orderId}`,
        detail: { name: order.name, lines: lines.length, vendors: [...new Set(lines.map((l) => l.vendorName))] },
      },
    }),
  ]);
  return lines;
}

export async function removeOrder(db: PrismaClient, shop: string, orderId: bigint, actor: string) {
  const { count } = await db.vendorOrderLine.deleteMany({ where: { shop, orderId } });
  await db.auditLog.create({ data: { shop, actor, action: "order.removed", target: `order:${orderId}`, detail: { lines: count } } });
  return count;
}

const underWay = new Map<string, Promise<unknown>>();
/** The webhooks and the catch-up can ask for the same order at the same moment: the second waits for the first, then reads what is new. */
async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const mine = (underWay.get(key) ?? Promise.resolve()).then(work, work);
  underWay.set(key, mine);
  try {
    return await mine;
  } finally {
    if (underWay.get(key) === mine) underWay.delete(key);
  }
}

/** Re-reads one order; removes it locally if Shopify no longer has it (and would show it if it did). */
export const syncOrder = (db: PrismaClient, graphql: AdminGraphql, shop: string, orderGid: string, actor: string, now = new Date()) =>
  oneAtATime(`${shop}|${orderGid}`, () => readOrder(db, graphql, shop, orderGid, actor, now));

async function readOrder(db: PrismaClient, graphql: AdminGraphql, shop: string, orderGid: string, actor: string, now: Date) {
  const order = await fetchOrder(graphql, orderGid);
  if (!order) {
    const id = gidToId(orderGid);
    const old = await db.vendorOrderLine.count({ where: { shop, orderId: id, orderCreatedAt: { lt: outOfReach(now) } } });
    if (old) return { kept: old };
    return { removed: await removeOrder(db, shop, id, actor) };
  }
  // This is the path a single order takes when Shopify reports a change, so it is
  // where vendors are mailed. The full resync below saves orders without mailing.
  const orderId = gidToId(order.id);
  const pick = { vendorName: true, lineItemId: true, title: true, variantTitle: true, quantity: true, currentQuantity: true, refundedAmount: true, orderCancelled: true, orderCreatedAt: true } as const;
  const before = await db.vendorOrderLine.findMany({ where: { shop, orderId }, select: pick });
  const lines = await saveOrder(db, shop, order, actor);
  const after = await db.vendorOrderLine.findMany({ where: { shop, orderId }, select: pick });
  await mailOrderChanges(db, shop, { id: orderId, name: order.name }, before, after, now);
  return { lines: lines.length };
}

/**
 * Reads every order and rebuilds the table: used on first install, by the
 * "Resync all orders" button, and to repair anything a missed webhook left
 * behind. Orders that exist locally but not in Shopify are removed, except
 * those too old for Shopify to show this app.
 */
export async function fullSync(db: PrismaClient, graphql: AdminGraphql, shop: string, actor: string, now = new Date()) {
  const seen = new Set<bigint>();
  let cursor: string | null = null;
  try {
    do {
      const data: { orders: Page<RawOrder> } = await call(graphql, ORDERS_PAGE_QUERY, { cursor, lineCursor: null });
      for (const raw of data.orders.nodes) {
        const order = await completeLines(graphql, raw);
        await saveOrder(db, shop, order, actor);
        seen.add(gidToId(order.id));
      }
      cursor = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
    } while (cursor);

    const stored = await db.vendorOrderLine.findMany({ where: { shop, orderCreatedAt: { gte: outOfReach(now) } }, select: { orderId: true }, distinct: ["orderId"] });
    for (const { orderId } of stored) if (!seen.has(orderId)) await removeOrder(db, shop, orderId, actor);

    await db.syncState.upsert({
      where: { shop },
      create: { shop, lastFullSyncAt: new Date(), lastFullSyncCount: seen.size, lastError: null },
      update: { lastFullSyncAt: new Date(), lastFullSyncCount: seen.size, lastError: null },
    });
    await db.auditLog.create({ data: { shop, actor, action: "sync.full", detail: { orders: seen.size } } });
    return { orders: seen.size };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db.syncState.upsert({ where: { shop }, create: { shop, lastError: message }, update: { lastError: message } });
    await mailSyncFailed(db, shop, message);
    throw e;
  }
}
