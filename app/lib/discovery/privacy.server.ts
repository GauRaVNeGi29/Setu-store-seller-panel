/**
 * Erasure and retention.
 *
 *  - a visitor who withdraws consent is erased at once
 *  - Shopify's privacy webhooks erase a customer or the whole shop
 *  - a scheduled job removes events and the recommendation log after 90 days,
 *    and visitors 12 months after their last visit
 *
 * Every erasure leaves one DeletionLog row holding a hash, never the id itself.
 *
 * Recommendation data is deleted: visitors, what they did, what they were
 * recommended and the catalogue copy. A review an erased customer wrote stays,
 * because it is part of the seller's rating, but nothing in it says who wrote
 * it any more. Vendors, orders and the rest of the Seller Panel are never
 * touched from this file.
 */
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { forgetCatalogue } from "./reco/catalogue.server";
import { forgetFirstVisit } from "./reco/first-visit.server";
import { ANONYMOUS_AUTHOR } from "../reviews/rules";

export const EVENT_RETENTION_DAYS = 90;
export const VISITOR_RETENTION_DAYS = 365;

const DAY_MS = 86_400_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export type Erased = { visitors: number; events: number };

export async function deleteVisitor(db: PrismaClient, shop: string, visitorId: string, reason: string): Promise<Erased> {
  const events = await db.visitorEvent.count({ where: { shop, visitorId } });
  // Sessions and events go with the visitor (ON DELETE CASCADE). The record of
  // what they were recommended is not tied to the visitor row, so it is removed here.
  await db.recRequest.deleteMany({ where: { shop, visitorId } });
  const { count: visitors } = await db.visitor.deleteMany({ where: { shop, id: visitorId } });
  await db.deletionLog.create({
    data: { shop, subjectType: "visitor", subjectHash: hash(visitorId), reason, visitors, events: visitors ? events : 0 },
  });
  return { visitors, events: visitors ? events : 0 };
}

export async function deleteCustomer(db: PrismaClient, shop: string, customerId: bigint, reason: string): Promise<Erased> {
  const linked = await db.visitor.findMany({ where: { shop, customerId }, select: { id: true } });
  const ids = linked.map((v) => v.id);
  const events = ids.length ? await db.visitorEvent.count({ where: { shop, visitorId: { in: ids } } }) : 0;
  if (ids.length) await db.recRequest.deleteMany({ where: { shop, visitorId: { in: ids } } });
  const { count: visitors } = await db.visitor.deleteMany({ where: { shop, customerId } });
  await forgetReviewAuthor(db, shop, customerId);
  await db.deletionLog.create({
    data: { shop, subjectType: "customer", subjectHash: hash(String(customerId)), reason, visitors, events },
  });
  return { visitors, events };
}

/** Takes the name, the place and the customer's number off their reviews. The stars and the words stay. */
async function forgetReviewAuthor(db: PrismaClient, shop: string, customerId: bigint) {
  const reviews = await db.vendorReview.findMany({ where: { shop, customerId }, select: { id: true } });
  for (const { id } of reviews) {
    // Each review needs a customer number of its own. No real one is negative, so this one can belong to nobody.
    const nobody = -BigInt(`0x${randomBytes(6).toString("hex")}`) - 1n;
    await db.vendorReview.update({ where: { id }, data: { customerId: nobody, authorName: ANONYMOUS_AUTHOR, buyerLocation: null } });
  }
}

export async function deleteShop(db: PrismaClient, shop: string, reason: string): Promise<Erased> {
  const events = await db.visitorEvent.count({ where: { shop } });
  const { count: visitors } = await db.visitor.deleteMany({ where: { shop } });
  await db.recRequest.deleteMany({ where: { shop } });
  forgetCatalogue(shop);
  // The catalogue copy holds no personal data, but it belongs to the shop: remove it too.
  await db.catalogueProduct.deleteMany({ where: { shop } });
  await db.catalogueSync.deleteMany({ where: { shop } });
  await db.firstVisitList.deleteMany({ where: { shop } });
  forgetFirstVisit(shop);
  await db.deletionLog.create({ data: { shop, subjectType: "shop", subjectHash: hash(shop), reason, visitors, events } });
  return { visitors, events };
}

/** A customer asked what we hold. Recorded so the team can answer; nothing is deleted. */
export async function logDataRequest(db: PrismaClient, shop: string, customerId: bigint): Promise<Erased> {
  const linked = await db.visitor.findMany({ where: { shop, customerId }, select: { id: true } });
  const ids = linked.map((v) => v.id);
  const events = ids.length ? await db.visitorEvent.count({ where: { shop, visitorId: { in: ids } } }) : 0;
  await db.deletionLog.create({
    data: {
      shop,
      subjectType: "customer",
      subjectHash: hash(String(customerId)),
      reason: "customers/data_request",
      visitors: ids.length,
      events,
    },
  });
  return { visitors: ids.length, events };
}

export async function purgeExpired(db: PrismaClient, now: Date = new Date()): Promise<Erased> {
  const { count: events } = await db.visitorEvent.deleteMany({
    where: { receivedAt: { lt: new Date(now.getTime() - EVENT_RETENTION_DAYS * DAY_MS) } },
  });
  await db.visitorSession.deleteMany({
    where: { lastEventAt: { lt: new Date(now.getTime() - EVENT_RETENTION_DAYS * DAY_MS) } },
  });
  const { count: visitors } = await db.visitor.deleteMany({
    where: { lastSeenAt: { lt: new Date(now.getTime() - VISITOR_RETENTION_DAYS * DAY_MS) } },
  });
  // The recommendation log is kept as long as the events it is measured against.
  await db.recRequest.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - EVENT_RETENTION_DAYS * DAY_MS) } } });
  if (events || visitors) {
    await db.deletionLog.create({
      data: { shop: "*", subjectType: "shop", subjectHash: hash("retention"), reason: "retention", visitors, events },
    });
  }
  return { visitors, events };
}
