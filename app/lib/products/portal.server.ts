import type { Prisma, PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { MARKET_STATUSES, isMarketStatus, type MarketStatus } from "./rules";
import { csvHeader, csvLine, productRows } from "./csv";
import { fillIndex } from "./index.server";
import { readProduct } from "./shopify.server";
import { tr } from "../i18n/t";

/**
 * A vendor's own products, for the seller panel: the list (tabs, counts,
 * search, sort, pages) and the CSV export. Every query here is limited to
 * one vendor of one shop; the vendor comes from the signed-in session, never
 * from the request. Products the vendor deleted are not shown.
 */

export type ProductScope = { shop: string; vendorId: string };

export const PRODUCT_TABS = ["all", ...MARKET_STATUSES] as const;
export type ProductTab = (typeof PRODUCT_TABS)[number];
export const isProductTab = (v: unknown): v is ProductTab => v === "all" || isMarketStatus(v);

export const PRODUCT_SORTS = {
  updated: { get label() { return tr("Last updated"); }, orderBy: [{ shopifyUpdatedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }] },
  title: { get label() { return tr("Title, A to Z"); }, orderBy: [{ title: "asc" }, { id: "asc" }] },
  price_low: { get label() { return tr("Price, low to high"); }, orderBy: [{ priceMin: { sort: "asc", nulls: "last" } }, { id: "asc" }] },
  price_high: { get label() { return tr("Price, high to low"); }, orderBy: [{ priceMax: { sort: "desc", nulls: "last" } }, { id: "asc" }] },
  stock_low: { get label() { return tr("Stock, low to high"); }, orderBy: [{ inventoryTotal: { sort: "asc", nulls: "last" } }, { id: "asc" }] },
  stock_high: { get label() { return tr("Stock, high to low"); }, orderBy: [{ inventoryTotal: { sort: "desc", nulls: "last" } }, { id: "asc" }] },
} as const satisfies Record<string, { label: string; orderBy: Prisma.MarketplaceProductOrderByWithRelationInput[] }>;
export type ProductSort = keyof typeof PRODUCT_SORTS;
export const isProductSort = (v: unknown): v is ProductSort => typeof v === "string" && v in PRODUCT_SORTS;

export const PRODUCT_PAGE_SIZE = 25;
/** How many products a page of the list may show; the seller chooses. */
export const PRODUCT_PAGE_SIZES = [25, 50, 100] as const;
export const pageSizeOf = (v: unknown): number => (PRODUCT_PAGE_SIZES as readonly number[]).includes(Number(v)) ? Number(v) : PRODUCT_PAGE_SIZE;
export const MAX_SEARCH = 100;

export type ProductQuery = { tab?: ProductTab; q?: string; sort?: ProductSort; page?: number; /** products to a page: 25, 50 or 100 */ per?: number };

const where = (scope: ProductScope, tab: ProductTab, q: string): Prisma.MarketplaceProductWhereInput => ({
  shop: scope.shop,
  vendorId: scope.vendorId,
  deletedAt: null,
  ...(tab !== "all" ? { status: tab } : {}),
  // % and _ are wildcards to the database; here they are ordinary letters.
  ...(q ? { searchText: { contains: q.replace(/[\\%_]/g, "\\$&") } } : {}),
});

const cleanSearch = (q: string | undefined) => (q ?? "").trim().toLowerCase().slice(0, MAX_SEARCH);

/** One page of the vendor's products, with the count for every tab (the counts follow the search, not the tab). */
export async function listMyProducts(db: PrismaClient, scope: ProductScope, query: ProductQuery = {}) {
  const tab = query.tab ?? "all", sort = query.sort ?? "updated", q = cleanSearch(query.q);
  const [groups, total] = await Promise.all([
    db.marketplaceProduct.groupBy({ by: ["status"], where: where(scope, "all", q), _count: { _all: true } }),
    db.marketplaceProduct.count({ where: where(scope, tab, q) }),
  ]);
  const per = pageSizeOf(query.per);
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(pages, Math.max(1, Math.floor(query.page ?? 1) || 1));
  const rows = await db.marketplaceProduct.findMany({
    where: where(scope, tab, q), orderBy: PRODUCT_SORTS[sort].orderBy, skip: (page - 1) * per, take: per,
  });

  // The team's reason, for the products on this page that were disapproved.
  const disapproved = rows.filter((r) => r.status === "disapproved").map((r) => r.id);
  const reasons = new Map<string, string | null>();
  if (disapproved.length) {
    const last = await db.productSubmission.findMany({ where: { shop: scope.shop, productId: { in: disapproved }, decision: "disapproved" }, orderBy: { number: "desc" }, select: { productId: true, reason: true } });
    for (const s of last) if (!reasons.has(s.productId)) reasons.set(s.productId, s.reason);
  }

  const counts = Object.fromEntries(PRODUCT_TABS.map((t) => [t, 0])) as Record<ProductTab, number>;
  for (const g of groups) { counts[g.status] = g._count._all; counts.all += g._count._all; }
  return {
    tab, sort, q, page, pages, total, pageSize: per, counts,
    products: rows.map((r) => ({
      id: r.id, title: r.title, imageUrl: r.imageUrl, status: r.status as MarketStatus,
      sku: r.skus.length === 0 ? null : r.skus.length === 1 ? r.skus[0] : tr("{count} SKUs", { count: r.skus.length }),
      priceMin: r.priceMin?.toFixed(2) ?? null, priceMax: r.priceMax?.toFixed(2) ?? null,
      stock: r.inventoryTotal, variants: r.variantCount,
      updatedAt: (r.shopifyUpdatedAt ?? r.updatedAt).toISOString(),
      reason: r.status === "disapproved" ? reasons.get(r.id) ?? null : null,
      notSaved: r.syncState === "failed" ? r.syncError ?? tr("The last change did not reach the store.") : null,
    })),
  };
}

// --------------------------------------------------------------------------
// First read of a vendor's products
// --------------------------------------------------------------------------

/** The shop's Admin API, from the app's stored offline session. Tests put a fake in its place. */
let adminFor = async (shop: string): Promise<AdminGraphql> => {
  const { unauthenticated } = await import("../../shopify.server");
  return (await unauthenticated.admin(shop)).admin.graphql as unknown as AdminGraphql;
};
const realAdminFor = adminFor;
let renewMs = 2 * 60 * 1000;
export const configureProductAdmin = (f: ((shop: string) => Promise<AdminGraphql>) | null, o: { renewMs?: number } = {}) => {
  adminFor = f ?? realAdminFor;
  allowances.clear();
  renewMs = o.renewMs ?? 2 * 60 * 1000;
};

/** Shopify's way of saying the access token is no longer good. */
function tokenRefused(e: unknown): boolean {
  if (e instanceof Response) return e.status === 401;
  const code = (e as { response?: { code?: number } } | null)?.response?.code;
  return code === 401 || /\b401\b|unauthori[sz]ed|invalid api key or access token/i.test(e instanceof Error ? e.message : "");
}

/**
 * Shopify gives the app one allowance of requests per store, which fills up
 * again by so much a second. Orders, stock changes and pages draw on the same
 * one. Long jobs (`givesWay`) therefore stop short of the last half: they wait until it has
 * filled up again, and what buyers and sellers are waiting for always finds
 * some left.
 */
const LEAVE_FREE = 0.5;
type Allowance = { left: number; most: number; perSecond: number; at: number };
const allowances = new Map<string, Allowance>();
type Throttle = { maximumAvailable?: number; currentlyAvailable?: number; restoreRate?: number };

/** Waits until more than half of the store's allowance is there. Nothing is known before the first answer. */
async function roomFor(shop: string): Promise<void> {
  const a = allowances.get(shop);
  if (!a || a.perSecond <= 0) return;
  const now = Math.min(a.most, a.left + (a.perSecond * (Date.now() - a.at)) / 1000);
  const missing = a.most * LEAVE_FREE - now;
  if (missing > 0) await new Promise((r) => setTimeout(r, Math.min(20_000, (missing / a.perSecond) * 1000)));
}
/** Reads from an answer how much of the allowance is left. The answer can still be read by the caller. */
async function noted<T extends { json: () => Promise<unknown> }>(shop: string, answer: T): Promise<T> {
  const body = await answer.json();
  const t = (body as { extensions?: { cost?: { throttleStatus?: Throttle } } } | null)?.extensions?.cost?.throttleStatus;
  if (t?.currentlyAvailable !== undefined && t.maximumAvailable && t.restoreRate) allowances.set(shop, { left: t.currentlyAvailable, most: t.maximumAvailable, perSecond: t.restoreRate, at: Date.now() });
  return { ...answer, json: async () => body };
}

/**
 * The shop's Admin API for work that may run for a long time (an import, an
 * export, a read of the whole catalogue).
 *
 * `givesWay`: nobody is waiting for the next answer, so the work leaves half
 * of the store's allowance to everything else (above).
 *
 * The app's access token lasts an hour, and Shopify's library renews it only
 * at the moment the client is asked for. A client that is fetched once and
 * kept stops working when its token runs out, part-way through the job. So
 * the client returned here fetches a new one every two minutes, and at once
 * if Shopify refuses the token.
 *
 * Throws if the shop has no stored session.
 */
export async function productAdmin(shop: string, o: { givesWay?: boolean } = {}): Promise<AdminGraphql> {
  let client = await adminFor(shop);
  let at = Date.now();
  const renew = async () => { client = await adminFor(shop); at = Date.now(); };
  return (async (query: string, options?: { variables?: Record<string, unknown> }) => {
    if (o.givesWay) await roomFor(shop);
    if (Date.now() - at >= renewMs) await renew();
    try {
      return await noted(shop, await client(query, options));
    } catch (e) {
      if (!tokenRefused(e)) throw e;
      await renew();
      return noted(shop, await client(query, options));
    }
  }) as AdminGraphql;
}

const reading = new Map<string, Promise<unknown>>();
const tried = new Set<string>();
/** Test hooks. */
export const vendorReadSettled = async (vendorId: string) => { await reading.get(vendorId); };
export const resetVendorReads = () => { tried.clear(); reading.clear(); };

/**
 * A vendor with nothing in the index yet (new on the portal, or the index
 * was never filled) gets its products read from Shopify in the background,
 * once per run of the app. True while that read is under way.
 */
export function ensureVendorIndexed(db: PrismaClient, scope: ProductScope, count: number): boolean {
  if (reading.has(scope.vendorId)) return true;
  if (count > 0 || tried.has(scope.vendorId)) return false;
  tried.add(scope.vendorId);
  const run = productAdmin(scope.shop, { givesWay: true })
    .then((graphql) => fillIndex(db, graphql, scope.shop, "portal:first-read", { vendorIds: [scope.vendorId] }))
    .catch((e) => console.error(`[vendor-portal] first read of products for vendor ${scope.vendorId} failed`, e))
    .finally(() => reading.delete(scope.vendorId));
  reading.set(scope.vendorId, run);
  return true;
}

// --------------------------------------------------------------------------
// CSV export
// --------------------------------------------------------------------------

export const EXPORT_PARALLEL = 3;
export const MAX_EXPORT_IDS = 500;

/** The vendor's products to export: all of them, the current tab and search, or the ones ticked. Ids of another vendor match nothing. */
export async function exportTargets(db: PrismaClient, scope: ProductScope, pick: { tab?: ProductTab; q?: string; ids?: string[] }) {
  const base = where(scope, pick.tab ?? "all", cleanSearch(pick.q));
  return db.marketplaceProduct.findMany({
    where: { ...base, shopifyProductId: { not: null }, ...(pick.ids ? { id: { in: pick.ids.slice(0, MAX_EXPORT_IDS) } } : {}) },
    orderBy: [{ title: "asc" }, { id: "asc" }],
    select: { id: true, shopifyProductId: true, status: true, shopifyStatus: true, published: true },
  });
}

/**
 * The export as text chunks, in order: the header, then each product's rows
 * as it is read from Shopify (a few products at a time). The product's Vendor
 * in Shopify is checked again against the vendor's name before its rows are
 * written; one that no longer matches is left out. Throws if Shopify cannot
 * be read, so a download never ends early looking complete.
 */
export async function* exportCsv(db: PrismaClient, graphql: AdminGraphql, scope: ProductScope & { vendorName: string }, targets: Awaited<ReturnType<typeof exportTargets>>): AsyncGenerator<string> {
  yield csvHeader();
  const disapproved = targets.filter((t) => t.status === "disapproved").map((t) => t.id);
  const reasons = new Map<string, string | null>();
  if (disapproved.length) {
    const last = await db.productSubmission.findMany({ where: { shop: scope.shop, productId: { in: disapproved }, decision: "disapproved" }, orderBy: { number: "desc" }, select: { productId: true, reason: true } });
    for (const s of last) if (!reasons.has(s.productId)) reasons.set(s.productId, s.reason);
  }
  for (let i = 0; i < targets.length; i += EXPORT_PARALLEL) {
    const batch = targets.slice(i, i + EXPORT_PARALLEL);
    const read = await Promise.all(batch.map((t) => readProduct(graphql, scope.shop, t.shopifyProductId as bigint)));
    for (const [k, p] of read.entries()) {
      if (!p || p.summary.vendor !== scope.vendorName) continue; // gone from Shopify, or no longer this vendor's
      const t = batch[k];
      yield productRows(p.content, { vendor: p.summary.vendor, shopifyStatus: p.summary.status, published: p.summary.published, marketStatus: t.status as MarketStatus, reason: reasons.get(t.id) }).map(csvLine).join("");
    }
  }
}
