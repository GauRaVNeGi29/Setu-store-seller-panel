import type { PrismaClient } from "@prisma/client";
import { isAllowedShop } from "../guard.server";
import { gidToId } from "./map";
import { call, syncOrder, type AdminGraphql } from "./sync.server";

/**
 * Finds order changes the app missed. A webhook is answered at once and the
 * order is read a moment later from memory (queue.server.ts), so a restart in
 * between, an outage, or Shopify being unreachable three times in a row would
 * leave a seller without an order nobody tells them about.
 *
 * It asks Shopify only for the ids of recently changed orders and when they
 * changed, and re-reads those that differ from what is stored, the same way a
 * webhook does: sellers are mailed about a new order they missed, once.
 *
 * Right after a start it leaves nothing out, not even a change of seconds ago:
 * whoever was in line when the app stopped is in nobody's memory any more. It
 * looks twice then, because Shopify lists a change only some moments later.
 */

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
export const CATCH_UP_EVERY_MS = 15 * MINUTE;
/** After a start the app may have been away for a while, so it looks further back. */
export const FIRST_LOOK_DAYS = 14;
export const LOOK_DAYS = 2;
/** While the app is running, a change this fresh is the webhook's to deal with. */
const SETTLE_MS = 2 * MINUTE;
/** When it looks after a start. */
const FIRST_LOOKS_MS = [10 * 1000, 3 * MINUTE];

export const CHANGED_ORDERS_QUERY = `#graphql
  query SetuChangedOrders($query: String!, $cursor: String) {
    orders(first: 100, after: $cursor, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { id updatedAt }
    }
  }`;

type Changed = { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string; updatedAt: string }[] } };

/** Orders read here that left nothing to store (no items), with the change they were read at: not read again until they change. */
const settled = new Map<string, string>();

export async function catchUpOrders(db: PrismaClient, graphql: AdminGraphql, shop: string, days = LOOK_DAYS, now = new Date(), settleMs = SETTLE_MS) {
  const since = new Date(now.getTime() - days * DAY).toISOString();
  const out = { checked: 0, read: 0, failed: 0 };
  let cursor: string | null = null;
  do {
    const data: Changed = await call<Changed>(graphql, CHANGED_ORDERS_QUERY, { query: `updated_at:>='${since}'`, cursor });
    const nodes = data.orders.nodes.filter((o) => new Date(o.updatedAt).getTime() <= now.getTime() - settleMs);
    const stored = new Map((await db.vendorOrderLine.findMany({
      where: { shop, orderId: { in: nodes.map((o) => gidToId(o.id)) } }, distinct: ["orderId"], select: { orderId: true, orderUpdatedAt: true },
    })).map((l) => [l.orderId, l.orderUpdatedAt.getTime()]));
    for (const o of nodes) {
      out.checked++;
      const have = stored.get(gidToId(o.id));
      if (have !== undefined ? have >= new Date(o.updatedAt).getTime() : settled.get(o.id) === o.updatedAt) continue;
      try {
        await syncOrder(db, graphql, shop, o.id, "catch-up", now);
        settled.set(o.id, o.updatedAt);
        out.read++;
      } catch (e) {
        out.failed++; // the next round tries again
        console.error(`[vendor-portal] catch-up could not read ${o.id} for ${shop}`, e);
      }
    }
    cursor = data.orders.pageInfo.hasNextPage ? data.orders.pageInfo.endCursor : null;
  } while (cursor);
  if (out.read) console.log(`[vendor-portal] catch-up read ${out.read} changed ${out.read === 1 ? "order" : "orders"} for ${shop}`);
  return out;
}

let clock: ReturnType<typeof setInterval> | null = null;

/** Starts the catch-up for the portal's store. Called once when the server starts. */
export function startOrderClock(db: PrismaClient, env: Record<string, string | undefined> = process.env) {
  if (clock || env.NODE_ENV === "test" || env.VITEST || process.env.VITEST) return;
  const shop = (env.PORTAL_SHOP ?? "").trim().toLowerCase();
  if (!shop || !isAllowedShop(shop, env)) return;
  let days = FIRST_LOOK_DAYS;
  let busy = false;
  const tick = async (settleMs?: number) => {
    if (busy) return;
    busy = true;
    try {
      // Before the first full read there is nothing to catch up with; that read covers everything.
      const ready = (await db.session.count({ where: { shop } })) && (await db.syncState.findUnique({ where: { shop } }))?.lastFullSyncAt;
      if (!ready) return;
      const { productAdmin } = await import("../products/portal.server");
      await catchUpOrders(db, await productAdmin(shop), shop, days, new Date(), settleMs);
      days = LOOK_DAYS;
    } catch (e) {
      console.error("[vendor-portal] catching up on orders failed:", e);
    } finally {
      busy = false;
    }
  };
  clock = setInterval(() => tick(), CATCH_UP_EVERY_MS);
  clock.unref?.();
  // The clocks of Shopify and this server may differ a little: "nothing is too fresh" includes a change stamped a minute ahead.
  for (const ms of FIRST_LOOKS_MS) setTimeout(() => tick(-MINUTE), ms).unref?.();
}
