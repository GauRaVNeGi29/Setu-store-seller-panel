/**
 * Writes a cleaned batch of events to the database.
 *
 * Rules (see the proposal, "Visitor tracking architecture"):
 *  - the same event id is stored once, however often it is delivered
 *  - a repeat view of one product within 30 seconds counts once
 *  - a session id belongs to the visitor that first used it
 *  - a visitor with many page views and no other activity is marked as a bot
 *  - reports about recommendations (seen, clicked) are also noted in the recommendation log
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { recordFeedback } from "../reco/log.server";
import type { CleanBatch, CleanEvent } from "./schema";

export const REPEAT_VIEW_WINDOW_MS = 30_000;
export const BOT_PAGE_VIEW_THRESHOLD = 60;

export type StoreResult = { stored: number; skipped: number };

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list) list.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

export async function storeBatch(db: PrismaClient, batch: CleanBatch, now: Date = new Date()): Promise<StoreResult> {
  const { shop } = batch;
  let stored = 0;

  for (const [visitorId, visitorEvents] of groupBy(batch.events, (e) => e.visitorId)) {
    const clientId = visitorEvents.find((e) => e.clientId)?.clientId ?? null;
    const customerId = visitorEvents.find((e) => e.customerId)?.customerId ?? null;

    await db.visitor.upsert({
      where: { shop_id: { shop, id: visitorId } },
      create: { shop, id: visitorId, clientId, customerId, firstSeenAt: now, lastSeenAt: now },
      update: { lastSeenAt: now, ...(clientId ? { clientId } : {}), ...(customerId ? { customerId } : {}) },
    });

    let storedForVisitor = 0;
    for (const [sessionId, sessionEvents] of groupBy(visitorEvents, (e) => e.sessionId)) {
      const first = sessionEvents[0];
      const session = await db.visitorSession.upsert({
        where: { shop_id: { shop, id: sessionId } },
        create: {
          shop,
          id: sessionId,
          visitorId,
          startedAt: now,
          lastEventAt: now,
          landingPath: first.path,
          referrer: first.referrer,
          utm: (first.utm ?? undefined) as Prisma.InputJsonValue | undefined,
        },
        update: { lastEventAt: now },
      });
      // Someone else's session id: do not attach these events to it.
      if (session.visitorId !== visitorId) continue;

      const fresh = await dropRepeatViews(db, shop, visitorId, sessionEvents, now);
      if (fresh.length === 0) continue;

      const { count } = await db.visitorEvent.createMany({
        data: fresh.map((e) => toRow(shop, e, now)),
        skipDuplicates: true,
      });
      if (count > 0) {
        await db.visitorSession.update({
          where: { shop_id: { shop, id: sessionId } },
          data: { eventCount: { increment: count } },
        });
      }
      storedForVisitor += count;
      // "This recommendation was seen" and "… was clicked" also update the recommendation log.
      if (fresh.some((e) => e.name.startsWith("setu:rec_"))) await recordFeedback(db, shop, fresh, now);
    }

    if (storedForVisitor > 0) {
      const visitor = await db.visitor.update({
        where: { shop_id: { shop, id: visitorId } },
        data: { eventCount: { increment: storedForVisitor } },
      });
      if (!visitor.isBot && visitor.eventCount >= BOT_PAGE_VIEW_THRESHOLD) {
        const interactions = await db.visitorEvent.count({ where: { shop, visitorId, name: { not: "page_viewed" } } });
        if (interactions === 0) {
          await db.visitor.update({
            where: { shop_id: { shop, id: visitorId } },
            data: { isBot: true, botReason: "page-views-only" },
          });
        }
      }
    }
    stored += storedForVisitor;
  }

  return { stored, skipped: batch.events.length - stored };
}

/** Removes product views that repeat one already seen in the last 30 seconds (page refreshes). */
async function dropRepeatViews(
  db: PrismaClient,
  shop: string,
  visitorId: string,
  events: CleanEvent[],
  now: Date,
): Promise<CleanEvent[]> {
  const viewed = events.filter((e) => e.name === "product_viewed" && e.productId !== null);
  if (viewed.length === 0) return events;

  const recent = await db.visitorEvent.findMany({
    where: {
      shop,
      visitorId,
      name: "product_viewed",
      productId: { in: viewed.map((e) => e.productId!) },
      receivedAt: { gte: new Date(now.getTime() - REPEAT_VIEW_WINDOW_MS) },
      // The same event delivered twice is handled by its id, not by this rule.
      id: { notIn: viewed.map((e) => e.id) },
    },
    select: { productId: true },
  });
  const seen = new Set(recent.map((r) => String(r.productId)));

  return events.filter((e) => {
    if (e.name !== "product_viewed" || e.productId === null) return true;
    const key = String(e.productId);
    if (seen.has(key)) return false;
    seen.add(key); // also collapses repeats inside this batch
    return true;
  });
}

function toRow(shop: string, e: CleanEvent, now: Date): Prisma.VisitorEventCreateManyInput {
  return {
    shop,
    id: e.id,
    visitorId: e.visitorId,
    sessionId: e.sessionId,
    name: e.name,
    occurredAt: e.occurredAt,
    receivedAt: now,
    path: e.path,
    productId: e.productId,
    variantId: e.variantId,
    collectionId: e.collectionId,
    seller: e.seller,
    query: e.query,
    payload: e.payload as Prisma.InputJsonValue,
  };
}
