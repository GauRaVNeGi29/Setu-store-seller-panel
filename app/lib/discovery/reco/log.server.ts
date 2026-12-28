/**
 * The record of what was recommended.
 *
 *  - every answer of the API is written down with the products it held
 *  - the storefront reports which of them the visitor saw and clicked
 *    (the events "setu:rec_impression" and "setu:rec_clicked")
 *  - a product seen three times in a week without a click is left out
 *
 * This is what later tells us whether recommendations are any good.
 */
import type { PrismaClient } from "@prisma/client";
import type { CleanEvent } from "../ingest/schema";
import { toId } from "../ingest/schema";
import { ALGORITHM_VERSION, DAY_MS, IGNORED_AFTER_IMPRESSIONS, IGNORED_WINDOW_DAYS } from "./config";
import type { Section } from "./rank";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type AnswerLog = {
  id: string;
  shop: string;
  visitorId: string | null;
  sessionId: string | null;
  placement: string;
  contextProductId: string | null;
  personalShare: number;
  sections: Section[];
  now: Date;
};

export async function logAnswer(db: PrismaClient, answer: AnswerLog): Promise<void> {
  await db.recRequest.create({
    data: {
      id: answer.id,
      shop: answer.shop,
      visitorId: answer.visitorId,
      sessionId: answer.sessionId,
      placement: answer.placement,
      contextProductId: answer.contextProductId ? BigInt(answer.contextProductId) : null,
      algorithm: ALGORITHM_VERSION,
      personalShare: answer.personalShare,
      createdAt: answer.now,
      items: {
        createMany: {
          data: answer.sections.flatMap((section) =>
            section.items.map((item, position) => ({
              section: section.key,
              position,
              productId: BigInt(item.id),
              source: item.source,
            })),
          ),
        },
      },
    },
  });
}

/** Products this visitor was shown three times in the last 7 days without clicking any of the three. */
export async function loadIgnored(db: PrismaClient, shop: string, visitorId: string, now: Date = new Date()): Promise<string[]> {
  const since = new Date(now.getTime() - IGNORED_WINDOW_DAYS * DAY_MS);
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT i."productId"::text AS "id"
    FROM "RecItem" i
    JOIN "RecRequest" r ON r."id" = i."requestId"
    WHERE r."shop" = ${shop} AND r."visitorId" = ${visitorId} AND i."impressedAt" > ${since}
    GROUP BY i."productId"
    HAVING count(*) >= ${IGNORED_AFTER_IMPRESSIONS} AND count(i."clickedAt") = 0`;
  return rows.map((row) => row.id);
}

function productIds(payload: Record<string, unknown>): bigint[] {
  const list = Array.isArray(payload.productIds) ? payload.productIds : [payload.productId];
  const ids: bigint[] = [];
  for (const value of list.slice(0, 48)) {
    const id = toId(value);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Called by the event store for the storefront's reports. A report only counts
 * for an answer given to the same visitor, and repeating it changes nothing.
 */
export async function recordFeedback(db: PrismaClient, shop: string, events: CleanEvent[], now: Date = new Date()): Promise<number> {
  let updated = 0;
  for (const event of events) {
    const clicked = event.name === "setu:rec_clicked";
    if (!clicked && event.name !== "setu:rec_impression") continue;
    const requestId = typeof event.payload.requestId === "string" ? event.payload.requestId : "";
    const ids = productIds(event.payload);
    if (!UUID_RE.test(requestId) || ids.length === 0) continue;

    const request = { shop, OR: [{ visitorId: null }, { visitorId: event.visitorId }] };
    const seen = await db.recItem.updateMany({
      where: { requestId, productId: { in: ids }, impressedAt: null, request },
      data: { impressedAt: now },
    });
    updated += seen.count;
    if (clicked) {
      const clicks = await db.recItem.updateMany({
        where: { requestId, productId: { in: ids }, clickedAt: null, request },
        data: { clickedAt: now },
      });
      updated += clicks.count;
    }
  }
  return updated;
}
