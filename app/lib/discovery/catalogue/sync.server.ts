/**
 * Keeps our copy of the catalogue in step with Shopify.
 *
 *  - fullSync: reads every product, page by page. Run on demand from the
 *    Catalogue page and nightly by a scheduled job. Products that no longer
 *    exist in Shopify are removed from the copy.
 *  - syncOne: re-reads one product. Called by the product queue after a
 *    webhook (app/lib/products/queue.server.ts); the webhook's own payload is
 *    never trusted.
 *
 * Read-only towards Shopify: nothing here changes a product.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { toId } from "../ingest/schema";
import { normalise, type Attribute } from "./normalise";

export type Graphql = (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;

const PAGE_SIZE = 50;

/**
 * Whether a copy is really under way. A run says so again every few seconds
 * (`startedAt` is moved along), so one that has been silent for this long was
 * cut off, most likely by a restart of the server, and must not keep the
 * button locked or a new run away.
 */
export const SILENT_RUN_MS = 3 * 60_000;
const SAY_SO_EVERY_MS = 15_000;
export const syncUnderWay = (state: { running: boolean; startedAt: Date | null } | null, now = new Date()) =>
  !!state?.running && !!state.startedAt && now.getTime() - state.startedAt.getTime() < SILENT_RUN_MS;

const CORE_FIELDS = `
  id handle title vendor productType status tags createdAt updatedAt
  onlineStoreUrl publishedAt totalInventory tracksInventory
  description(truncateAt: 400)
  priceRangeV2 { minVariantPrice { amount currencyCode } }
  collections(first: 20) { nodes { title } }
`;
// Shopify's taxonomy fields (material, gemstone, …) hold references to
// metaobjects; `displayName` is the label a person would read.
const METAFIELDS = `
  metafields(first: 25) {
    nodes { namespace key value references(first: 10) { nodes { ... on Metaobject { displayName } } } }
  }
`;

const pageQuery = (fields: string) => `#graphql
  query DiscoveryCatalogue($cursor: String) {
    products(first: ${PAGE_SIZE}, after: $cursor, sortKey: ID) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }`;
const oneQuery = (fields: string) => `#graphql
  query DiscoveryProduct($id: ID!) { product(id: $id) { ${fields} } }`;

export type ShopifyProduct = {
  id: string;
  handle: string;
  title: string;
  vendor: string | null;
  productType: string | null;
  status: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  onlineStoreUrl: string | null;
  publishedAt?: string | null;
  totalInventory: number | null;
  tracksInventory: boolean | null;
  description?: string | null;
  priceRangeV2?: { minVariantPrice?: { amount: string; currencyCode: string } | null } | null;
  collections?: { nodes: { title: string }[] } | null;
  metafields?: {
    nodes: { namespace: string; key: string; value: string | null; references?: { nodes: { displayName?: string | null }[] } | null }[];
  } | null;
};

export type ProductRecord = {
  row: Omit<Prisma.CatalogueProductUncheckedCreateInput, "shop" | "attributes" | "syncedAt">;
  attributes: Attribute[];
};

/** Labels of taxonomy and custom metafields, keyed by metafield key. */
function metafieldLabels(node: ShopifyProduct): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const field of node.metafields?.nodes ?? []) {
    if (field.namespace !== "shopify" && field.namespace !== "custom") continue;
    const labels = (field.references?.nodes ?? []).map((r) => r.displayName ?? "").filter(Boolean);
    if (labels.length) out[field.key] = labels;
  }
  return out;
}

/** Shopify's product → our row and cleaned attributes. Null when the id is unreadable. */
export function toRecord(node: ShopifyProduct): ProductRecord | null {
  const id = toId(node.id);
  if (!id) return null;

  const attributes = normalise({
    title: node.title,
    productType: node.productType,
    tags: node.tags,
    collections: (node.collections?.nodes ?? []).map((c) => c.title),
    description: node.description,
    metafields: metafieldLabels(node),
  });
  const pick = (dimension: string) => attributes.find((a) => a.dimension === dimension)!.value;

  // Published on the Online Store. `onlineStoreUrl` is empty on a password-protected
  // store (every development store) even for published products, so the publish
  // date counts too.
  const published = Boolean(node.onlineStoreUrl || node.publishedAt);
  const inStock = node.tracksInventory === false || (node.totalInventory ?? 0) > 0;
  const price = node.priceRangeV2?.minVariantPrice;

  return {
    row: {
      id,
      handle: node.handle,
      title: node.title,
      vendor: (node.vendor ?? "").trim(),
      rawType: (node.productType ?? "").trim(),
      status: node.status,
      tags: node.tags ?? [],
      published,
      available: node.status === "ACTIVE" && published && inStock,
      minPrice: price && Number.isFinite(Number(price.amount)) ? price.amount : null,
      currency: price?.currencyCode ?? null,
      category: pick("category"),
      type: pick("type"),
      shopifyCreatedAt: new Date(node.createdAt),
      shopifyUpdatedAt: new Date(node.updatedAt),
      publishedAt: node.publishedAt ? new Date(node.publishedAt) : null,
    },
    attributes,
  };
}

export async function upsertProduct(db: PrismaClient, shop: string, record: ProductRecord, now: Date = new Date()): Promise<void> {
  const { row, attributes } = record;
  const id = row.id as bigint;
  await db.$transaction([
    db.catalogueProduct.upsert({
      where: { shop_id: { shop, id } },
      create: { ...row, shop, syncedAt: now },
      update: { ...row, syncedAt: now },
    }),
    // Price bands are computed across the catalogue, not per product: leave them.
    db.catalogueAttribute.deleteMany({ where: { shop, productId: id, dimension: { not: "price_band" } } }),
    db.catalogueAttribute.createMany({
      data: attributes.map((a) => ({ shop, productId: id, dimension: a.dimension, value: a.value, source: a.source })),
      skipDuplicates: true,
    }),
  ]);
}

type Body<T> = { data?: T; errors?: { message: string }[]; extensions?: { cost?: { throttleStatus?: { currentlyAvailable?: number } } } };

/**
 * Runs a query with the metafield labels; if Shopify refuses (the store has
 * not yet approved read_metaobjects), runs it again without them, so the
 * catalogue still syncs.
 */
async function run<T>(graphql: Graphql, build: (fields: string) => string, variables: Record<string, unknown>, lean: { value: boolean }): Promise<Body<T>> {
  if (!lean.value) {
    try {
      const body = (await (await graphql(build(CORE_FIELDS + METAFIELDS), { variables })).json()) as Body<T>;
      if (!body.errors?.length) return body;
      if (!/access|scope|denied|metaobject/i.test(body.errors.map((e) => e.message).join(" "))) return body;
    } catch (e) {
      if (!/access|scope|denied|metaobject/i.test((e as Error).message)) throw e;
    }
    lean.value = true;
  }
  return (await (await graphql(build(CORE_FIELDS), { variables })).json()) as Body<T>;
}

/** Thirds within each category, by lowest variant price. Small categories are all "mid". */
export async function recomputePriceBands(db: PrismaClient, shop: string): Promise<void> {
  await db.$transaction([
    db.catalogueAttribute.deleteMany({ where: { shop, dimension: "price_band" } }),
    db.$executeRaw`
      INSERT INTO "CatalogueAttribute" ("shop", "productId", "dimension", "value", "source")
      SELECT "shop", "id", 'price_band',
             CASE WHEN n < 6 THEN 'mid' WHEN third = 1 THEN 'low' WHEN third = 2 THEN 'mid' ELSE 'high' END,
             'computed'
      FROM (
        SELECT "shop", "id",
               ntile(3) OVER (PARTITION BY "category" ORDER BY "minPrice", "id") AS third,
               count(*) OVER (PARTITION BY "category") AS n
        FROM "CatalogueProduct"
        WHERE "shop" = ${shop} AND "available" AND "minPrice" IS NOT NULL
      ) ranked`,
  ]);
}

/**
 * Places one product in its category's price bands without redrawing the
 * thirds for the whole category: its price is compared with the dearest "low"
 * and "mid" products already there. Used when a product arrives by webhook;
 * the full sync redraws the thirds exactly.
 */
export async function assignPriceBand(db: PrismaClient, shop: string, productId: bigint): Promise<void> {
  await db.$transaction([
    db.catalogueAttribute.deleteMany({ where: { shop, productId, dimension: "price_band" } }),
    db.$executeRaw`
      INSERT INTO "CatalogueAttribute" ("shop", "productId", "dimension", "value", "source")
      SELECT p."shop", p."id", 'price_band',
             CASE WHEN b.n < 5 OR b.low_max IS NULL THEN 'mid'
                  WHEN p."minPrice" <= b.low_max THEN 'low'
                  WHEN b.mid_max IS NULL OR p."minPrice" <= b.mid_max THEN 'mid'
                  ELSE 'high' END,
             'computed'
      FROM "CatalogueProduct" p
      CROSS JOIN LATERAL (
        SELECT count(*) AS n,
               max(q."minPrice") FILTER (WHERE a."value" = 'low') AS low_max,
               max(q."minPrice") FILTER (WHERE a."value" = 'mid') AS mid_max
        FROM "CatalogueProduct" q
        JOIN "CatalogueAttribute" a ON a."shop" = q."shop" AND a."productId" = q."id" AND a."dimension" = 'price_band'
        WHERE q."shop" = p."shop" AND q."category" = p."category" AND q."id" <> p."id" AND q."available"
      ) b
      WHERE p."shop" = ${shop} AND p."id" = ${productId} AND p."available" AND p."minPrice" IS NOT NULL`,
  ]);
}

export type SyncResult = { products: number; removed: number; withoutLabels: boolean };

export async function fullSync(
  db: PrismaClient,
  graphql: Graphql,
  shop: string,
  options: { now?: () => Date; pause?: (ms: number) => Promise<void> } = {},
): Promise<SyncResult> {
  const now = options.now ?? (() => new Date());
  const pause = options.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = now();

  const state = await db.catalogueSync.findUnique({ where: { shop } });
  if (syncUnderWay(state, startedAt)) {
    throw new Error("A catalogue sync is already running.");
  }
  await db.catalogueSync.upsert({
    where: { shop },
    create: { shop, running: true, startedAt, lastError: null },
    update: { running: true, startedAt, lastError: null },
  });

  let said = startedAt.getTime();
  const stillHere = async () => {
    if (now().getTime() - said < SAY_SO_EVERY_MS) return;
    said = now().getTime();
    await db.catalogueSync.update({ where: { shop }, data: { startedAt: new Date(said) } });
  };

  try {
    const lean = { value: false };
    let cursor: string | null = null;
    let products = 0;
    do {
      type Page = { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ShopifyProduct[] } };
      const body: Body<Page> = await run<Page>(graphql, pageQuery, { cursor }, lean);
      if (!body.data?.products) throw new Error(body.errors?.map((e) => e.message).join("; ") || "Shopify returned no products.");

      for (const node of body.data.products.nodes) {
        const record = toRecord(node);
        if (!record) continue;
        await upsertProduct(db, shop, record, now());
        products++;
        await stillHere();
      }
      cursor = body.data.products.pageInfo.hasNextPage ? body.data.products.pageInfo.endCursor : null;

      // Stay well inside Shopify's query budget on large catalogues.
      const available = body.extensions?.cost?.throttleStatus?.currentlyAvailable;
      if (cursor && typeof available === "number" && available < 300) await pause(1500);
    } while (cursor);

    // Anything not touched by this run no longer exists in Shopify.
    const { count: removed } = await db.catalogueProduct.deleteMany({ where: { shop, syncedAt: { lt: startedAt } } });
    await recomputePriceBands(db, shop);

    await db.catalogueSync.update({
      where: { shop },
      data: { running: false, lastFullSyncAt: now(), lastError: null, products, removed },
    });
    return { products, removed, withoutLabels: lean.value };
  } catch (e) {
    await db.catalogueSync.update({ where: { shop }, data: { running: false, lastError: (e as Error).message.slice(0, 500) } });
    throw e;
  }
}

/** Re-reads one product after a webhook. Returns what happened to our copy. */
export async function syncOne(db: PrismaClient, graphql: Graphql, shop: string, productId: bigint): Promise<"updated" | "removed"> {
  type One = { product: ShopifyProduct | null };
  const body = await run<One>(graphql, oneQuery, { id: `gid://shopify/Product/${productId}` }, { value: false });
  if (body.data === undefined) throw new Error(body.errors?.map((e) => e.message).join("; ") || "Shopify returned nothing.");

  const record = body.data.product ? toRecord(body.data.product) : null;
  if (!record) {
    await removeProduct(db, shop, productId);
    return "removed";
  }
  await upsertProduct(db, shop, record);
  await assignPriceBand(db, shop, productId);
  return "updated";
}

export async function removeProduct(db: PrismaClient, shop: string, productId: bigint): Promise<void> {
  await db.catalogueProduct.deleteMany({ where: { shop, id: productId } });
}
