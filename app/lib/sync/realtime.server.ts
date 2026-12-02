import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import type { Fetcher } from "./oauth.server";
import { vendorAccessToken } from "./tokens.server";
import { SYNC_API_VERSION } from "./catalog.server";
import type { SetuWriter } from "./reconcile.server";
import { liveSetuWriter } from "./writer.server";
import { runMatching } from "./matching.server";

/**
 * The real-time path: a vendor's store just told us one inventory level
 * changed. Within seconds, the one mapped Setu Store variant follows.
 *
 * Deliberately narrow and cautious:
 *  - only LIVE vendors; dry-run vendors wait for the reconcile's log;
 *  - only approved pairs; anything else is silently none of our business;
 *  - the webhook's own numbers are never trusted: it carries one location's
 *    count, so the variant's aggregate is read fresh from the vendor;
 *  - untracked or unreadable reads change nothing (never zero on error);
 *  - write only on a difference, with compare-and-swap on Setu Store's
 *    current value, logged as a SyncRun (trigger "webhook").
 *
 * The 15-minute reconcile stays in force behind this: a missed or refused
 * webhook is settled there.
 */

export type RealtimeDeps = {
  /** The variant's aggregate available on the vendor's store, or null when untracked/unknown. */
  readVendorQty: (db: PrismaClient, app: VendorSyncApp, inventoryItemId: bigint) => Promise<{ ok: true; available: number | null } | { ok: false; reason: string }>;
  /** Setu Store's current available for one variant. */
  readSetuQty: (shop: string, variantId: bigint) => Promise<number | null>;
  writer: SetuWriter;
};

export type RealtimeOutcome =
  | { acted: false; why: string }
  | { acted: true; runId: string; oldQty: number; newQty: number; applied: boolean; error?: string };

export async function applyInventoryWebhook(
  db: PrismaClient,
  appId: string,
  vendorInventoryItemId: bigint,
  deps: RealtimeDeps = realDeps(),
): Promise<RealtimeOutcome> {
  const app = await db.vendorSyncApp.findUnique({ where: { id: appId } });
  if (!app || app.status !== "installed") return { acted: false, why: "not connected" };
  if (app.dryRun) return { acted: false, why: "vendor is in dry run" };

  const pair = await db.variantMapping.findFirst({
    where: { shop: app.shop, vendorId: app.vendorId, vendorInventoryItemId, status: "approved" },
  });
  if (!pair) return { acted: false, why: "no approved pair for this item" };

  const vendorRead = await deps.readVendorQty(db, app, vendorInventoryItemId);
  if (!vendorRead.ok) return { acted: false, why: `vendor read failed: ${vendorRead.reason}` };
  if (vendorRead.available === null) return { acted: false, why: "vendor doesn't track this item" };

  const current = await deps.readSetuQty(app.shop, pair.setuVariantId);
  if (current === null) return { acted: false, why: "Setu Store variant can't be read" };

  const newQty = Math.max(vendorRead.available - app.safetyBuffer, 0);
  if (newQty === current) return { acted: false, why: "already in step" };

  const wrote = await deps.writer(app.shop, [{ inventoryItemId: pair.setuInventoryItemId, newQty, oldQty: current }]);
  const run = await db.syncRun.create({
    data: {
      shop: app.shop,
      vendorId: app.vendorId,
      mode: "live",
      trigger: "webhook",
      variantsChecked: 1,
      changes: 1,
      error: wrote.ok ? null : wrote.error,
      changeRows: {
        create: [{ shop: app.shop, title: pair.setuTitle, sku: pair.setuSku ?? pair.vendorSku, setuInventoryItemId: pair.setuInventoryItemId, oldQty: current, newQty, applied: wrote.ok }],
      },
    },
  });
  return { acted: true, runId: run.id, oldQty: current, newQty, applied: wrote.ok, ...(wrote.ok ? {} : { error: wrote.error }) };
}

/**
 * The vendor's catalogue changed (products/update): let the matcher look for
 * new pairs, at most once per window per vendor, so a burst of edits doesn't
 * hammer both stores.
 */
export const MATCH_DEBOUNCE_MINUTES = 10;

export async function maybeRematch(
  db: PrismaClient,
  appId: string,
  run: (db: PrismaClient, shop: string, vendorId: string, actor: string) => Promise<unknown> = (d, s, v, a) => runMatching(d, s, v, a),
  now: () => Date = () => new Date(),
): Promise<{ ran: boolean }> {
  const app = await db.vendorSyncApp.findUnique({ where: { id: appId } });
  if (!app || app.status !== "installed") return { ran: false };
  const recent = await db.matchRun.findFirst({
    where: { shop: app.shop, vendorId: app.vendorId, at: { gt: new Date(now().getTime() - MATCH_DEBOUNCE_MINUTES * 60_000) } },
  });
  if (recent) return { ran: false };
  await run(db, app.shop, app.vendorId, "webhook:products_update");
  return { ran: true };
}

// --- the real reads --------------------------------------------------------

const realDeps = (): RealtimeDeps => ({
  readVendorQty: async (db, app, inventoryItemId) => {
    const token = await vendorAccessToken(db, app, fetch as unknown as Fetcher);
    if (!token.ok) return { ok: false, reason: token.reason };
    const res = await fetch(`https://${app.vendorDomain}/admin/api/${SYNC_API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token.accessToken },
      body: JSON.stringify({
        query: `#graphql
          query SetuSyncItemQty($id: ID!) {
            inventoryItem(id: $id) { tracked variant { inventoryQuantity } }
          }`,
        variables: { id: `gid://shopify/InventoryItem/${inventoryItemId}` },
      }),
    });
    if (!res.ok) return { ok: false, reason: `the vendor's store answered ${res.status}` };
    const body = (await res.json()) as { data?: { inventoryItem?: { tracked: boolean; variant?: { inventoryQuantity: number | null } | null } | null } };
    const item = body.data?.inventoryItem;
    if (!item) return { ok: false, reason: "item not found" };
    return { ok: true, available: item.tracked ? (item.variant?.inventoryQuantity ?? null) : null };
  },
  readSetuQty: async (shop, variantId) => {
    const { unauthenticated } = await import("../../shopify.server");
    const { admin } = await unauthenticated.admin(shop);
    const res = await admin.graphql(
      `#graphql
        query SetuSyncOwnQty($id: ID!) {
          productVariant(id: $id) { inventoryQuantity }
        }`,
      { variables: { id: `gid://shopify/ProductVariant/${variantId}` } },
    );
    const body = (await res.json()) as { data?: { productVariant?: { inventoryQuantity: number | null } | null } };
    return body.data?.productVariant?.inventoryQuantity ?? null;
  },
  writer: liveSetuWriter,
});
