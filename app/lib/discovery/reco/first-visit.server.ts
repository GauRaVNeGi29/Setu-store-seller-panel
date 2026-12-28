/**
 * What the team sets by hand for visitors we know too little about: the
 * heading of their main row and the products shown first in it (the
 * First-time visitors page of the app).
 *
 * Read on every recommendation request, so it is kept in memory for five
 * minutes per shop. Saving replaces the copy in memory at once.
 */
import type { PrismaClient } from "@prisma/client";
import { toId } from "../ingest/schema";
import { MAX_FIRST_VISIT_PICKS, MAX_HEADING_LENGTH } from "./config";
import { NAME, withoutName, type FirstVisit } from "./rank";

/** Everything the team sets by hand about the rows. */
export type RowSettings = FirstVisit & {
  /** Heading of the main row for a logged-in customer; "{name}" marks the place of their first name. */
  loggedInHeading: string | null;
};

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { value: RowSettings | null; loadedAt: number }>();

export async function getFirstVisit(db: PrismaClient, shop: string): Promise<RowSettings | null> {
  const entry = cache.get(shop);
  if (entry && Date.now() - entry.loadedAt < TTL_MS) return entry.value;
  const row = await db.firstVisitList.findUnique({ where: { shop } });
  const value = row ? { heading: row.heading, productIds: row.productIds.map(String), fill: row.fill, loggedInHeading: row.loggedInHeading } : null;
  cache.set(shop, { value, loadedAt: Date.now() });
  return value;
}

export function forgetFirstVisit(shop?: string): void {
  if (shop) cache.delete(shop);
  else cache.clear();
}

export type SaveResult = { ok: true; saved: FirstVisit } | { ok: false; error: string };

/** One line of plain text, as shoppers will read it. */
const oneLine = (value: unknown) => (typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim() : "");

/** Checks and stores what the page sent. Product ids may be plain numbers or Shopify's "gid://shopify/Product/1". */
export async function saveFirstVisit(db: PrismaClient, shop: string, input: unknown): Promise<SaveResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Nothing to save." };
  const { heading, productIds, fill } = input as Record<string, unknown>;

  const text = oneLine(heading);
  if (text.length > MAX_HEADING_LENGTH) return { ok: false, error: `The heading can be at most ${MAX_HEADING_LENGTH} characters.` };

  if (productIds !== undefined && !Array.isArray(productIds)) return { ok: false, error: "The list of products could not be read." };
  const ids: bigint[] = [];
  for (const raw of (productIds as unknown[] | undefined) ?? []) {
    const id = toId(raw);
    if (!id) return { ok: false, error: "One of the products could not be read. Remove it and add it again." };
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_FIRST_VISIT_PICKS) return { ok: false, error: `At most ${MAX_FIRST_VISIT_PICKS} products can be picked.` };

  const data = { heading: text || null, productIds: ids, fill: fill !== false };
  const row = await db.firstVisitList.upsert({ where: { shop }, create: { shop, ...data }, update: data });
  const saved = { heading: data.heading, productIds: ids.map(String), fill: data.fill };
  cache.set(shop, { value: { ...saved, loggedInHeading: row.loggedInHeading }, loadedAt: Date.now() });
  return { ok: true, saved };
}

export type HeadingResult = { ok: true; saved: string | null } | { ok: false; error: string };

/**
 * The heading of the main row for logged-in customers. Empty: the usual
 * headings. "{name}" marks where the customer's first name goes.
 */
export async function saveLoggedInHeading(db: PrismaClient, shop: string, input: unknown): Promise<HeadingResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Nothing to save." };
  const text = oneLine((input as Record<string, unknown>).heading);
  if (text.length > MAX_HEADING_LENGTH) return { ok: false, error: `The heading can be at most ${MAX_HEADING_LENGTH} characters.` };
  if (/[{}]/.test(text.split(NAME).join(""))) return { ok: false, error: `Curly brackets are only for the name: write ${NAME} exactly like that.` };
  if (text && !withoutName(text)) return { ok: false, error: "The heading needs some words besides the name, for customers whose name is not known." };

  const loggedInHeading = text || null;
  const row = await db.firstVisitList.upsert({ where: { shop }, create: { shop, loggedInHeading, productIds: [] }, update: { loggedInHeading } });
  cache.set(shop, { value: { heading: row.heading, productIds: row.productIds.map(String), fill: row.fill, loggedInHeading }, loadedAt: Date.now() });
  return { ok: true, saved: loggedInHeading };
}
