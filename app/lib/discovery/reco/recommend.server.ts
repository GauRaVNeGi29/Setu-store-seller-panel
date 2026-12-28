/**
 * One recommendation request, start to finish:
 *
 *   catalogue index (memory)  ┐
 *   the visitor's events (db) ├→ profile → ranked lists → answer (+ a log entry)
 *   products they ignored (db)┘
 *
 * Two small queries per request, run side by side. Everything else is in memory
 * (the catalogue, and what the team set for first-time visitors).
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { getCatalogue } from "./catalogue.server";
import { DAY_MS, MAX_PROFILE_EVENTS, PROFILE_WINDOW_DAYS } from "./config";
import { getFirstVisit } from "./first-visit.server";
import { loadIgnored, logAnswer } from "./log.server";
import { buildProfile, type EventRow, type Profile } from "./profile";
import { recommend, type Placement, type Section, type SectionKey } from "./rank";

export type RecoInput = {
  shop: string;
  placement: Placement;
  visitorId?: string | null;
  sessionId?: string | null;
  /** Shopify customer id when logged in: profiles from all their browsers are read as one. */
  customerId?: bigint | null;
  /** The buyer is logged in: their main row gets the team's heading for logged-in customers. */
  loggedIn?: boolean;
  productId?: string | null;
  collectionTitle?: string | null;
  cartIds?: string[] | null;
  exclude?: string[];
  sections?: SectionKey[];
  limit?: number;
  /**
   * "background": answer first, write the log after (the storefront).
   * "await": write the log before answering (tests).
   * "off": no log (the team's preview page).
   */
  log?: "background" | "await" | "off";
  now?: Date;
};

export type RecoAnswer = {
  /** Null when nothing was logged. */
  requestId: string | null;
  profileVersion: string;
  share: number;
  sections: Section[];
  profile: Profile;
};

type StoredEvent = Omit<EventRow, "at" | "payload"> & { at: Date; payload: unknown };

/**
 * The events of one visitor, newest first, at most 400 from the last 60 days.
 * A logged-in customer's other browsers are included; bots are not.
 */
export async function loadEvents(
  db: PrismaClient,
  shop: string,
  who: { visitorId?: string | null; customerId?: bigint | null },
  now: Date = new Date(),
): Promise<EventRow[]> {
  const visitorId = who.visitorId ?? null;
  const customerId = who.customerId ?? null;
  if (!visitorId && !customerId) return [];
  const since = new Date(now.getTime() - PROFILE_WINDOW_DAYS * DAY_MS);

  const rows = await db.$queryRaw<StoredEvent[]>`
    WITH who AS (
      SELECT v."id" FROM "Visitor" v
      WHERE v."shop" = ${shop} AND NOT v."isBot"
        AND (v."id" = ${visitorId}
          OR v."customerId" = ${customerId}::bigint
          OR v."customerId" IN (SELECT o."customerId" FROM "Visitor" o WHERE o."shop" = ${shop} AND o."id" = ${visitorId} AND o."customerId" IS NOT NULL))
    )
    SELECT e."name", e."receivedAt" AS "at", e."sessionId", e."productId"::text AS "productId",
           e."collectionId"::text AS "collectionId", e."seller", e."query", e."payload"
    FROM "VisitorEvent" e
    WHERE e."shop" = ${shop} AND e."visitorId" IN (SELECT "id" FROM who) AND e."receivedAt" > ${since}
    ORDER BY e."receivedAt" DESC
    LIMIT ${MAX_PROFILE_EVENTS}`;

  return rows.map((row) => ({
    ...row,
    at: row.at.getTime(),
    payload: row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? (row.payload as Record<string, unknown>) : {},
  }));
}

export async function recommendFor(db: PrismaClient, input: RecoInput): Promise<RecoAnswer> {
  const now = input.now ?? new Date();
  const { shop } = input;
  const visitorId = input.visitorId ?? null;

  const [index, firstVisit, events, ignored] = await Promise.all([
    getCatalogue(db, shop, now),
    getFirstVisit(db, shop),
    loadEvents(db, shop, { visitorId, customerId: input.customerId }, now),
    visitorId ? loadIgnored(db, shop, visitorId, now) : [],
  ]);

  const profile = buildProfile(events, index, { now: now.getTime(), sessionId: input.sessionId });
  const { sections, share } = recommend(index, profile, {
    placement: input.placement,
    now: now.getTime(),
    productId: input.productId,
    collectionTitle: input.collectionTitle,
    cartIds: input.cartIds,
    exclude: input.exclude,
    ignored,
    sections: input.sections,
    limit: input.limit,
    seed: visitorId,
    firstVisit,
    loggedInHeading: input.loggedIn ? firstVisit?.loggedInHeading : null,
  });

  let requestId: string | null = null;
  const mode = input.log ?? "background";
  if (mode !== "off" && sections.length > 0) {
    requestId = randomUUID();
    const written = logAnswer(db, {
      id: requestId,
      shop,
      visitorId,
      sessionId: input.sessionId ?? null,
      placement: input.placement,
      contextProductId: input.productId ?? null,
      personalShare: share,
      sections,
      now,
    });
    if (mode === "await") await written;
    else void written.catch((e) => console.error(`[discovery] could not log recommendations for ${shop}:`, (e as Error).message));
  }

  return { requestId, profileVersion: profile.version, share, sections, profile };
}
