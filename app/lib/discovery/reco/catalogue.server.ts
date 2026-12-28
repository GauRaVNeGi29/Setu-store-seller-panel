/**
 * Reads the catalogue copy and popularity counts from the database and keeps
 * the in-memory index for five minutes per shop. A request never waits for a
 * refresh: it gets the index in hand while a newer one is read behind it.
 * Only the very first request after a start waits.
 */
import type { PrismaClient } from "@prisma/client";
import { buildIndex, type CatalogueIndex, type ProductRow } from "./catalogue";
import { DAY_MS, POPULARITY_DAYS } from "./config";

export const CATALOGUE_TTL_MS = 5 * 60_000;
/** After product changes the catalogue is read again at most this often: a big import changes a product every few seconds. */
export const CHANGED_GAP_MS = 60_000;

const cache = new Map<string, { index: CatalogueIndex; loadedAt: number; refreshAt: number }>();
const loading = new Map<string, Promise<CatalogueIndex>>();

export async function loadCatalogue(db: PrismaClient, shop: string, now: Date = new Date()): Promise<CatalogueIndex> {
  const since = new Date(now.getTime() - POPULARITY_DAYS * DAY_MS);
  const [products, popularity] = await Promise.all([
    db.$queryRaw<ProductRow[]>`
      SELECT p."id"::text AS "id", p."handle", p."title", p."vendor", p."category", p."type", p."available",
             p."minPrice"::float8 AS "price", p."shopifyCreatedAt" AS "createdAt", p."publishedAt",
             COALESCE(
               array_agg(a."dimension" || ':' || a."value") FILTER (WHERE a."dimension" IN ('material', 'stone', 'style', 'price_band')),
               ARRAY[]::text[]
             ) AS "attrs"
      FROM "CatalogueProduct" p
      LEFT JOIN "CatalogueAttribute" a ON a."shop" = p."shop" AND a."productId" = p."id"
      WHERE p."shop" = ${shop}
      GROUP BY p."shop", p."id"`,
    // Different people, not page loads: one keen visitor (or the team testing) cannot make a product popular.
    db.$queryRaw<{ id: string; viewers: bigint; carters: bigint }[]>`
      SELECT e."productId"::text AS "id",
             count(DISTINCT e."visitorId") FILTER (WHERE e."name" = 'product_viewed') AS "viewers",
             count(DISTINCT e."visitorId") FILTER (WHERE e."name" = 'product_added_to_cart') AS "carters"
      FROM "VisitorEvent" e
      JOIN "Visitor" v ON v."shop" = e."shop" AND v."id" = e."visitorId"
      WHERE e."shop" = ${shop} AND e."receivedAt" > ${since} AND e."productId" IS NOT NULL AND NOT v."isBot"
        AND e."name" IN ('product_viewed', 'product_added_to_cart')
      GROUP BY e."productId"`,
  ]);
  return buildIndex(
    products,
    popularity.map((row) => ({ id: row.id, viewers: Number(row.viewers), carters: Number(row.carters) })),
    now.getTime(),
  );
}

function refresh(db: PrismaClient, shop: string, now: Date): Promise<CatalogueIndex> {
  let pending = loading.get(shop);
  if (!pending) {
    pending = loadCatalogue(db, shop, now)
      .then((index) => {
        cache.set(shop, { index, loadedAt: Date.now(), refreshAt: Date.now() + CATALOGUE_TTL_MS });
        return index;
      })
      .finally(() => loading.delete(shop));
    loading.set(shop, pending);
  }
  return pending;
}

export async function getCatalogue(db: PrismaClient, shop: string, now: Date = new Date()): Promise<CatalogueIndex> {
  const entry = cache.get(shop);
  if (!entry) return refresh(db, shop, now);
  if (Date.now() >= entry.refreshAt) {
    void refresh(db, shop, now).catch((e) => console.error(`[discovery] catalogue refresh failed for ${shop}:`, (e as Error).message));
  }
  return entry.index;
}

/** The whole catalogue was read again: the next request starts a refresh (and is still answered from the index in hand). */
export function markCatalogueStale(shop: string): void {
  const entry = cache.get(shop);
  if (entry) entry.refreshAt = 0;
}

/**
 * One product changed: the next request starts a refresh, but never sooner
 * than a minute after the last one. Until then nothing wrong is shown:
 * Shopify fills in prices and leaves out what is no longer on sale.
 */
export function noteProductChange(shop: string): void {
  const entry = cache.get(shop);
  if (entry) entry.refreshAt = Math.min(entry.refreshAt, entry.loadedAt + CHANGED_GAP_MS);
}

/** Drops the index, so the next request reads the database first. */
export function forgetCatalogue(shop?: string): void {
  if (shop) cache.delete(shop);
  else cache.clear();
}
