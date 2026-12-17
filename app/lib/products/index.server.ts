import type { PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { settleWithShopify, statusFromShopify, isPublished } from "./rules";
import { listSummaries, readSummary, vendorFilter, type ProductSummary } from "./shopify.server";

/**
 * The product index: one MarketplaceProduct row per Shopify product of a
 * portal vendor, holding the marketplace status and the few fields lists
 * need. Shopify is always the source; these functions copy from it.
 *
 *  - indexSummary: one product as just read from Shopify.
 *  - reindexProduct: re-read one product (after a webhook, or on demand).
 *  - fillIndex: read every product of the portal's vendors (first fill, and
 *    the repair when a webhook was missed).
 *
 * Ownership follows the product's Vendor value, as everywhere in the app. A
 * product whose Vendor matches no portal vendor is not indexed.
 */

export const searchTextOf = (s: Pick<ProductSummary, "title" | "handle" | "skus" | "barcodes">) =>
  [s.title, s.handle, ...s.skus, ...s.barcodes].join(" ").toLowerCase().slice(0, 4000);

export const summaryFields = (s: ProductSummary) => ({
  shopifyStatus: s.status,
  published: s.published,
  title: s.title,
  handle: s.handle,
  imageUrl: s.imageUrl,
  productType: s.productType || null,
  skus: s.skus.slice(0, 100),
  priceMin: s.priceMin,
  priceMax: s.priceMax,
  inventoryTotal: s.inventoryTotal,
  variantCount: s.variantCount,
  searchText: searchTextOf(s),
  shopifyUpdatedAt: s.updatedAt,
});

export type Indexed = "created" | "updated" | "unchanged" | "removed" | "skipped";

/** Writes one product, as Shopify has it now, into the index. */
export async function indexSummary(db: PrismaClient, shop: string, s: ProductSummary, actor: string): Promise<Indexed> {
  const [vendor, existing] = await Promise.all([
    db.vendor.findUnique({ where: { shop_vendorName: { shop, vendorName: s.vendor } }, select: { id: true } }),
    db.marketplaceProduct.findUnique({ where: { shop_shopifyProductId: { shop, shopifyProductId: s.id } } }),
  ]);

  if (!vendor) {
    if (!existing) return "skipped";
    // Its Vendor value now names nobody on the portal: it is no longer a portal vendor's product.
    await db.marketplaceProduct.delete({ where: { id: existing.id } });
    await db.auditLog.create({ data: { shop, actor, action: "product.synced", target: `product:${s.id}`, detail: { removed: "vendor no longer on the portal", vendor: s.vendor, title: s.title } } });
    return "removed";
  }

  if (!existing) {
    const status = statusFromShopify(s.status);
    await db.marketplaceProduct.create({
      data: { shop, vendorId: vendor.id, shopifyProductId: s.id, status, everApproved: isPublished(status), source: "shopify", ...summaryFields(s) },
    });
    return "created";
  }

  // The app's own write is in flight: copy what lists show, leave status and sync state to the writer.
  if (existing.syncState === "writing") {
    await db.marketplaceProduct.update({ where: { id: existing.id }, data: summaryFields(s) });
    return "updated";
  }

  const settled = settleWithShopify(existing.status, s.status);
  const syncState = settled.outOfStep ? "out_of_step" : existing.syncState === "out_of_step" ? "in_step" : existing.syncState;
  const moved = existing.vendorId !== vendor.id;
  const restored = existing.deletedAt !== null && s.status !== "ARCHIVED"; // the team brought a vendor-deleted product back in Shopify admin
  const statusChanged = settled.status !== existing.status || syncState !== existing.syncState;
  const sameSummary = existing.shopifyUpdatedAt?.getTime() === s.updatedAt.getTime() && existing.published === s.published && existing.shopifyStatus === s.status;
  if (!statusChanged && !moved && !restored && sameSummary) return "unchanged";

  await db.marketplaceProduct.update({
    where: { id: existing.id },
    data: {
      ...summaryFields(s),
      vendorId: vendor.id,
      status: settled.status,
      syncState,
      syncError: settled.outOfStep ? `Shopify shows this product as ${s.status.toLowerCase()}, but it has not been approved here.` : syncState === "in_step" ? null : existing.syncError,
      everApproved: existing.everApproved || (!settled.outOfStep && isPublished(settled.status)),
      ...(restored ? { deletedAt: null, deletedBy: null } : {}),
    },
  });
  if (statusChanged || moved || restored) {
    await db.auditLog.create({
      data: {
        shop, actor, action: "product.synced", target: `product:${s.id}`,
        detail: { title: s.title, from: existing.status, to: settled.status, shopify: s.status, ...(settled.outOfStep ? { outOfStep: true } : {}), ...(moved ? { vendorChanged: true } : {}), ...(restored ? { restored: true } : {}) },
      },
    });
  }
  return "updated";
}

/** Shopify no longer has the product: its index row and review records go too. The activity log keeps a line. */
export async function removeFromIndex(db: PrismaClient, shop: string, productId: bigint, actor: string): Promise<boolean> {
  const row = await db.marketplaceProduct.findUnique({ where: { shop_shopifyProductId: { shop, shopifyProductId: productId } }, include: { vendor: { select: { vendorName: true } } } });
  if (!row) return false;
  await db.marketplaceProduct.delete({ where: { id: row.id } });
  await db.auditLog.create({ data: { shop, actor, action: "product.deleted", target: `product:${productId}`, detail: { title: row.title, vendor: row.vendor.vendorName, status: row.status, where: "deleted in Shopify" } } });
  return true;
}

/** Reads one product from Shopify again and brings its index row in line. */
export async function reindexProduct(db: PrismaClient, graphql: AdminGraphql, shop: string, productId: bigint, actor: string): Promise<Indexed> {
  const s = await readSummary(graphql, shop, productId);
  if (!s) return (await removeFromIndex(db, shop, productId, actor)) ? "removed" : "skipped";
  return indexSummary(db, shop, s, actor);
}

export type FillResult = { vendors: number; seen: number; created: number; updated: number; removed: number; startedAt: string; finishedAt: string };

/**
 * Reads every product of the portal's vendors (or of the ones named) from
 * Shopify, 50 at a time, into the index. Rows of a vendor that Shopify did
 * not return are products deleted there, and are removed, but only after
 * that vendor's products were read to the end.
 */
export async function fillIndex(db: PrismaClient, graphql: AdminGraphql, shop: string, actor: string, opts: { vendorIds?: string[] } = {}): Promise<FillResult> {
  const startedAt = new Date();
  const vendors = await db.vendor.findMany({ where: { shop, ...(opts.vendorIds ? { id: { in: opts.vendorIds } } : {}) }, select: { id: true, vendorName: true }, orderBy: { vendorName: "asc" } });
  const out = { vendors: vendors.length, seen: 0, created: 0, updated: 0, removed: 0 };

  for (const vendor of vendors) {
    const seen: bigint[] = [];
    let cursor: string | null = null;
    do {
      const page = await listSummaries(graphql, shop, vendorFilter(vendor.vendorName), cursor);
      for (const s of page.items) {
        if (s.vendor !== vendor.vendorName) continue; // Shopify's search is looser than "equals"
        seen.push(s.id);
        const did = await indexSummary(db, shop, s, actor);
        if (did === "created") out.created++;
        else if (did === "updated") out.updated++;
      }
      cursor = page.next;
    } while (cursor);

    const gone = await db.marketplaceProduct.findMany({
      where: { shop, vendorId: vendor.id, shopifyProductId: { not: null, notIn: seen }, syncState: { not: "writing" }, createdAt: { lt: startedAt } },
      select: { shopifyProductId: true },
    });
    for (const g of gone) if (g.shopifyProductId !== null && (await removeFromIndex(db, shop, g.shopifyProductId, actor))) out.removed++;
    out.seen += seen.length;
  }

  const result: FillResult = { ...out, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString() };
  // A read of named vendors is logged under its own name, so the admin app's "last read" stays the last full read.
  await db.auditLog.create({ data: { shop, actor, action: opts.vendorIds ? "product.vendor_read" : "product.index_filled", detail: opts.vendorIds ? { ...result, vendorIds: opts.vendorIds } : result } });
  return result;
}

// One fill per shop at a time, in the background: a large catalogue takes minutes.
const running = new Map<string, { startedAt: Date; done: Promise<FillResult | null> }>();
export const fillRunning = (shop: string) => running.get(shop)?.startedAt ?? null;
/** Test hook: resolves when the background fill (if any) has ended. */
export const fillSettled = async (shop: string) => { await running.get(shop)?.done; };

/** Starts a fill in the background and returns at once. False when one is already running. */
export function startFill(db: PrismaClient, graphql: AdminGraphql, shop: string, actor: string): boolean {
  if (running.has(shop)) return false;
  const done = fillIndex(db, graphql, shop, actor)
    .catch(async (e) => {
      const error = e instanceof Error ? e.message : String(e);
      console.error(`[vendor-portal] reading products for ${shop} failed`, e);
      await db.auditLog.create({ data: { shop, actor, action: "product.index_failed", detail: { error: error.slice(0, 500) } } }).catch(() => {});
      return null;
    })
    .finally(() => running.delete(shop));
  running.set(shop, { startedAt: new Date(), done });
  return true;
}

/** What the admin app shows about the index: how many products, by status, and the last fill. */
export async function indexOverview(db: PrismaClient, shop: string) {
  const [groups, problems, last] = await Promise.all([
    db.marketplaceProduct.groupBy({ by: ["status"], where: { shop, deletedAt: null }, _count: { _all: true } }),
    db.marketplaceProduct.count({ where: { shop, syncState: { in: ["failed", "out_of_step"] } } }),
    db.auditLog.findFirst({ where: { shop, action: { in: ["product.index_filled", "product.index_failed"] } }, orderBy: { at: "desc" } }),
  ]);
  const byStatus = Object.fromEntries(groups.map((g) => [g.status, g._count._all])) as Record<string, number>;
  return {
    total: groups.reduce((n, g) => n + g._count._all, 0),
    byStatus,
    problems,
    running: fillRunning(shop)?.toISOString() ?? null,
    last: last ? { at: last.at.toISOString(), ok: last.action === "product.index_filled", detail: last.detail as Record<string, unknown> | null } : null,
  };
}
