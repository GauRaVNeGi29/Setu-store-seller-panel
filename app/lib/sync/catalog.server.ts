import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import type { CatalogVariant } from "./match";
import { vendorAccessToken } from "./tokens.server";
import type { Fetcher } from "./oauth.server";

/**
 * The two catalogue pullers. Both return the same shape, so the matcher and
 * (later) the reconciler never care which store a variant came from.
 *
 *  - Setu Store's side: the portal app's own offline session, filtered to one
 *    vendor's products.
 *  - The vendor's side: the per-vendor sync app's token, their whole store.
 *
 * Reads only. Pages of 100, cursor until done.
 */

const PAGE = 100;

const VARIANTS_QUERY = `#graphql
  query SetuSyncCatalog($query: String, $cursor: String) {
    productVariants(first: ${PAGE}, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id sku barcode title inventoryQuantity
        selectedOptions { name value }
        product { title }
        inventoryItem { id tracked }
      }
    }
  }`;

type VariantNode = {
  id: string;
  sku: string | null;
  barcode: string | null;
  title: string;
  inventoryQuantity: number | null;
  selectedOptions: { name: string; value: string }[];
  product: { title: string };
  inventoryItem: { id: string; tracked: boolean };
};

export const gidNumber = (gid: string) => BigInt(gid.slice(gid.lastIndexOf("/") + 1));

const toVariant = (n: VariantNode): CatalogVariant => ({
  variantId: gidNumber(n.id),
  inventoryItemId: gidNumber(n.inventoryItem.id),
  sku: n.sku?.trim() || null,
  barcode: n.barcode?.trim() || null,
  productTitle: n.product.title,
  variantTitle: n.title,
  options: n.selectedOptions.map((o) => o.value),
  // An untracked variant has no meaningful count: null, so the reconcile
  // skips its pair (reported as missing) instead of reading it as zero.
  available: n.inventoryItem.tracked ? n.inventoryQuantity : null,
});

/** Pages through productVariants on whatever store the AdminGraphql speaks to. */
export async function pullCatalog(graphql: AdminGraphql, query: string | null): Promise<CatalogVariant[]> {
  const out: CatalogVariant[] = [];
  let cursor: string | null = null;
  for (;;) {
    const res = await graphql(VARIANTS_QUERY, { variables: { query, cursor } });
    const body = (await res.json()) as {
      data?: { productVariants?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: VariantNode[] } };
      errors?: { message?: string }[];
    };
    const page = body.data?.productVariants;
    if (!page) {
      const why = body.errors?.map((e) => e.message).join("; ") || "no data";
      throw new Error(`catalogue read failed: ${why}`);
    }
    out.push(...page.nodes.map(toVariant));
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) return out;
    cursor = page.pageInfo.endCursor;
  }
}

/** The Admin API version the sync speaks everywhere (same as the portal app's). */
export const SYNC_API_VERSION = "2026-10";

/** Setu Store's variants for one vendor name, via the portal app's own session. */
export async function setuCatalog(shop: string, vendorName: string): Promise<CatalogVariant[]> {
  // Imported lazily: shopify.server needs the app's env at import time, which
  // tests that never touch Setu Store's side don't have.
  const { unauthenticated } = await import("../../shopify.server");
  const { admin } = await unauthenticated.admin(shop);
  // Quotes in the vendor name would break out of the filter; drop them.
  const safe = vendorName.replace(/["']/g, "");
  return pullCatalog(admin.graphql as unknown as AdminGraphql, `vendor:'${safe}'`);
}

/**
 * The vendor's variants, via their sync app's token. Speaks plain HTTPS with
 * a throttle-aware retry: Shopify's GraphQL cost limit answers THROTTLED, and
 * one polite pause before the only retry is enough at our page size.
 */
export async function vendorCatalog(
  db: PrismaClient,
  app: VendorSyncApp,
  fetcher: Fetcher,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ ok: true; variants: CatalogVariant[] } | { ok: false; reason: string; needsReinstall: boolean }> {
  const token = await vendorAccessToken(db, app, fetcher);
  if (!token.ok) return { ok: false, reason: token.reason, needsReinstall: token.needsReinstall };

  const graphql: AdminGraphql = async (query, options) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetcher(`https://${app.vendorDomain}/admin/api/${SYNC_API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token.accessToken },
        body: JSON.stringify({ query, variables: options?.variables ?? {} }),
      });
      if (res.status === 429 && attempt === 1) {
        await pause(2000);
        continue;
      }
      if (!res.ok) throw new Error(`the vendor's store answered ${res.status}`);
      const body = (await res.json()) as { errors?: { message?: string; extensions?: { code?: string } }[] };
      if (attempt === 1 && body.errors?.some((e) => e.extensions?.code === "THROTTLED")) {
        await pause(2000);
        continue;
      }
      return { json: async () => body };
    }
  };

  try {
    return { ok: true, variants: await pullCatalog(graphql, null) };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), needsReinstall: false };
  }
}
