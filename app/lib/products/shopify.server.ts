import type { AdminGraphql } from "../orders/sync.server";
import { isShopifyStatus, type ContentMedia, type ContentVariant, type MarketStatus, type ProductContent, type ShopifyStatus } from "./rules";

/**
 * Everything the app says to Shopify about products, in one place: reading a
 * product (whole, or the few fields lists need), writing one, its status, its
 * channels, deleting it. Admin API 2026-10; field names live here only.
 *
 * Two rules of `productSet` shape the writes:
 *  - a list that is sent replaces the whole list. Variants and media are
 *    therefore always read completely and sent completely, variants with
 *    their ids, so nothing is dropped and no id changes;
 *  - a field that is left out is not touched. Collections and metafields are
 *    never sent with the product: collections are the store's business, and
 *    metafields are written one by one (`metafieldsSet`), which only adds or
 *    changes the ones named.
 */

export type UserError = { field?: string[] | null; message: string; code?: string | null };

/** Shopify refused or could not be reached. `temporary` = worth trying again as it is. */
export class ProductError extends Error {
  constructor(message: string, public readonly userErrors: UserError[] = [], public readonly temporary = false) {
    super(message);
  }
}

let pauseMs = 1000;
const TRIES = 3;
/** Test hook: how long to wait before trying a throttled or failed call again. */
export function configureProductCalls(o: { pauseMs: number }) { pauseMs = o.pauseMs; }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type GqlError = { message?: string; extensions?: { code?: string } };

/** One GraphQL call. Waits and retries when Shopify says THROTTLED or the network fails; three tries in all. */
async function call<T>(graphql: AdminGraphql, query: string, variables: Record<string, unknown>): Promise<T> {
  let last = "Shopify could not be reached.";
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    let body: { data?: T; errors?: GqlError[] | unknown };
    try {
      body = (await (await graphql(query, { variables })).json()) as { data?: T; errors?: GqlError[] };
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
      if (attempt < TRIES) await wait(pauseMs * attempt);
      continue;
    }
    const errors = Array.isArray(body.errors) ? (body.errors as GqlError[]) : body.errors ? [{ message: JSON.stringify(body.errors) }] : [];
    if (errors.length) {
      last = errors.map((e) => e.message ?? "error").join("; ").slice(0, 500);
      if (errors.some((e) => e.extensions?.code === "THROTTLED") && attempt < TRIES) { await wait(pauseMs * attempt); continue; }
      throw new ProductError(`Shopify: ${last}`, [], errors.some((e) => e.extensions?.code === "THROTTLED"));
    }
    if (!body.data) throw new ProductError("Shopify returned no data.", [], true);
    return body.data;
  }
  throw new ProductError(last, [], true);
}

function refuseOn(errors: UserError[] | undefined, what: string) {
  if (errors?.length) throw new ProductError(`${what}: ${errors.map((e) => e.message).join("; ")}`, errors);
}

export const gidOf = (id: bigint | number | string) => (String(id).startsWith("gid://") ? String(id) : `gid://shopify/Product/${id}`);
export const idOf = (gid: string) => BigInt(gid.slice(gid.lastIndexOf("/") + 1));

// --------------------------------------------------------------------------
// Sales channels
// --------------------------------------------------------------------------

const CHANNELS = `#graphql
  query SetuProductChannels {
    publications(first: 50) {
      nodes { id catalog { ... on AppCatalog { apps(first: 5) { nodes { handle } } } } }
    }
  }`;

export type Channels = { online: string; pos: string | null };
const channelCache = new Map<string, Channels>();
export const resetChannelCache = () => channelCache.clear();

/** The Online Store channel (required) and Point of Sale (when the store has it). */
export async function salesChannels(graphql: AdminGraphql, shop: string): Promise<Channels> {
  const known = channelCache.get(shop);
  if (known) return known;
  const { publications } = await call<{ publications: { nodes: { id: string; catalog: { apps?: { nodes: { handle: string }[] } } | null }[] } }>(graphql, CHANNELS, {});
  const by = (handle: string) => publications.nodes.find((p) => p.catalog?.apps?.nodes.some((a) => a.handle === handle))?.id ?? null;
  const online = by("online_store");
  if (!online) throw new ProductError("This store has no Online Store sales channel.");
  const found = { online, pos: by("pos") };
  channelCache.set(shop, found);
  return found;
}

/** The channels an approved product is published to (owner's decision 8: Online Store and Point of Sale). */
export const approvalChannels = (c: Channels) => [c.online, ...(c.pos ? [c.pos] : [])];

// --------------------------------------------------------------------------
// Reading
// --------------------------------------------------------------------------

const SUMMARY_FIELDS = `
  id title handle vendor status productType updatedAt totalInventory tracksInventory
  publishedOnPublication(publicationId: $online)
  featuredMedia { preview { image { url } } }
  variantsCount { count }
  priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
  skuList: variants(first: 100) { nodes { sku barcode } }`;

const SUMMARY_QUERY = `#graphql
  query SetuProductSummary($id: ID!, $online: ID!) { product(id: $id) { ${SUMMARY_FIELDS} } }`;

const SUMMARIES_QUERY = `#graphql
  query SetuProductSummaries($query: String, $cursor: String, $online: ID!) {
    products(first: 50, after: $cursor, query: $query, sortKey: ID) {
      pageInfo { hasNextPage endCursor }
      nodes { ${SUMMARY_FIELDS} }
    }
  }`;

type RawSummary = {
  id: string; title: string; handle: string; vendor: string; status: string; productType: string; updatedAt: string; totalInventory: number | null; tracksInventory?: boolean;
  publishedOnPublication: boolean;
  featuredMedia: { preview: { image: { url: string } | null } | null } | null;
  variantsCount: { count: number } | null;
  priceRangeV2: { minVariantPrice: { amount: string }; maxVariantPrice: { amount: string } } | null;
  skuList: { nodes: { sku: string | null; barcode: string | null }[] };
};

/** The few fields of a product that lists, counts and search need. */
export type ProductSummary = {
  gid: string; id: bigint; title: string; handle: string; vendor: string; status: ShopifyStatus; productType: string;
  updatedAt: Date; published: boolean; imageUrl: string | null; variantCount: number;
  priceMin: string | null; priceMax: string | null; inventoryTotal: number | null; skus: string[]; barcodes: string[];
};

function toSummary(p: RawSummary): ProductSummary {
  const uniq = (xs: (string | null)[]) => [...new Set(xs.map((x) => x?.trim() ?? "").filter(Boolean))];
  return {
    gid: p.id, id: idOf(p.id), title: p.title, handle: p.handle, vendor: p.vendor,
    status: isShopifyStatus(p.status) ? p.status : "DRAFT",
    productType: p.productType ?? "", updatedAt: new Date(p.updatedAt), published: !!p.publishedOnPublication,
    imageUrl: p.featuredMedia?.preview?.image?.url ?? null,
    variantCount: p.variantsCount?.count ?? p.skuList.nodes.length,
    priceMin: p.priceRangeV2?.minVariantPrice.amount ?? null, priceMax: p.priceRangeV2?.maxVariantPrice.amount ?? null,
    // No figure for a product whose stock isn't tracked: Shopify reports 0, which would read as "sold out".
    inventoryTotal: p.tracksInventory === false ? null : p.totalInventory,
    skus: uniq(p.skuList.nodes.map((v) => v.sku)), barcodes: uniq(p.skuList.nodes.map((v) => v.barcode)),
  };
}

/** One product's summary; null when Shopify no longer has it. */
export async function readSummary(graphql: AdminGraphql, shop: string, id: bigint | string): Promise<ProductSummary | null> {
  const { online } = await salesChannels(graphql, shop);
  const { product } = await call<{ product: RawSummary | null }>(graphql, SUMMARY_QUERY, { id: gidOf(id), online });
  return product ? toSummary(product) : null;
}

/** Quotes in a vendor name would break out of the search filter; they are dropped (as the stock connection does). */
export const vendorFilter = (vendorName: string) => `vendor:'${vendorName.replace(/["']/g, "")}'`;

/** One page (50) of product summaries matching a Shopify search filter. */
export async function listSummaries(graphql: AdminGraphql, shop: string, query: string | null, cursor: string | null): Promise<{ items: ProductSummary[]; next: string | null }> {
  const { online } = await salesChannels(graphql, shop);
  const { products } = await call<{ products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RawSummary[] } }>(graphql, SUMMARIES_QUERY, { query, cursor, online });
  return { items: products.nodes.map(toSummary), next: products.pageInfo.hasNextPage ? products.pageInfo.endCursor : null };
}

const PAGE = 100;
const PRODUCT_QUERY = `#graphql
  query SetuProduct($id: ID!, $online: ID!, $variantCursor: String, $mediaCursor: String) {
    product(id: $id) {
      ${SUMMARY_FIELDS}
      descriptionHtml tags
      category { id fullName }
      seo { title description }
      options { name values }
      media(first: ${PAGE}, after: $mediaCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id alt mediaContentType preview { image { url } } ... on ExternalVideo { originUrl } }
      }
      variants(first: ${PAGE}, after: $variantCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id sku barcode price compareAtPrice taxable inventoryPolicy inventoryQuantity
          selectedOptions { name value }
          media(first: 1) { nodes { id } }
          inventoryItem {
            tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
            unitCost { amount }
            measurement { weight { value unit } }
          }
        }
      }
    }
  }`;

type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type RawMedia = { id: string; alt: string | null; mediaContentType: string; preview: { image: { url: string } | null } | null; originUrl?: string };
type RawVariant = {
  id: string; sku: string | null; barcode: string | null; price: string; compareAtPrice: string | null; taxable: boolean; inventoryPolicy: "DENY" | "CONTINUE"; inventoryQuantity: number | null;
  selectedOptions: { name: string; value: string }[];
  media: { nodes: { id: string }[] };
  inventoryItem: {
    tracked: boolean; requiresShipping: boolean; countryCodeOfOrigin: string | null; harmonizedSystemCode: string | null;
    unitCost: { amount: string } | null; measurement: { weight: { value: number; unit: ContentVariant["weightUnit"] } | null } | null;
  };
};
type RawProduct = RawSummary & {
  descriptionHtml: string; tags: string[]; category: { id: string; fullName?: string | null } | null; seo: { title: string | null; description: string | null };
  options: { name: string; values: string[] }[]; media: Page<RawMedia>; variants: Page<RawVariant>;
};

/** A product with one variant and no real options has Shopify's placeholder option. */
const isPlaceholder = (options: { name: string; values: string[] }[]) => options.length === 1 && options[0].name === "Title" && options[0].values.length === 1 && options[0].values[0] === "Default Title";

/**
 * A whole product: its summary and its content, with every variant and every
 * picture (all pages are read; a partial list must never be written back).
 * Null when Shopify no longer has it.
 */
export async function readProduct(graphql: AdminGraphql, shop: string, id: bigint | string): Promise<{ summary: ProductSummary; content: ProductContent } | null> {
  const { online } = await salesChannels(graphql, shop);
  const gid = gidOf(id);
  const first = (await call<{ product: RawProduct | null }>(graphql, PRODUCT_QUERY, { id: gid, online, variantCursor: null, mediaCursor: null })).product;
  if (!first) return null;
  const variants = [...first.variants.nodes], media = [...first.media.nodes];
  let v = first.variants.pageInfo, m = first.media.pageInfo;
  while (v.hasNextPage || m.hasNextPage) {
    const more = (await call<{ product: RawProduct | null }>(graphql, PRODUCT_QUERY, { id: gid, online, variantCursor: v.hasNextPage ? v.endCursor : null, mediaCursor: m.hasNextPage ? m.endCursor : null })).product;
    if (!more) return null;
    // A list that had no further page is asked from its start again; only the one still paging adds.
    if (v.hasNextPage) { variants.push(...more.variants.nodes); v = more.variants.pageInfo; }
    if (m.hasNextPage) { media.push(...more.media.nodes); m = more.media.pageInfo; }
  }

  const plain = isPlaceholder(first.options);
  const content: ProductContent = {
    title: first.title, descriptionHtml: first.descriptionHtml ?? "", productType: first.productType ?? "", categoryId: first.category?.id ?? null, categoryName: first.category?.fullName ?? null,
    tags: first.tags, handle: first.handle, seoTitle: first.seo?.title ?? null, seoDescription: first.seo?.description ?? null,
    options: plain ? [] : first.options.map((o) => ({ name: o.name, values: o.values })),
    media: media.map((x): ContentMedia => ({
      id: x.id, alt: x.alt, url: x.originUrl ?? x.preview?.image?.url ?? null,
      kind: x.mediaContentType === "EXTERNAL_VIDEO" || x.mediaContentType === "VIDEO" || x.mediaContentType === "MODEL_3D" ? x.mediaContentType : "IMAGE",
    })),
    variants: variants.map((x): ContentVariant => ({
      id: x.id, options: plain ? [] : first.options.map((o) => x.selectedOptions.find((s) => s.name === o.name)?.value ?? ""),
      sku: x.sku, barcode: x.barcode, price: x.price, compareAtPrice: x.compareAtPrice, cost: x.inventoryItem.unitCost?.amount ?? null,
      taxable: x.taxable, inventoryPolicy: x.inventoryPolicy, tracked: x.inventoryItem.tracked, quantity: x.inventoryItem.tracked ? x.inventoryQuantity : null,
      requiresShipping: x.inventoryItem.requiresShipping, weight: x.inventoryItem.measurement?.weight?.value ?? null, weightUnit: x.inventoryItem.measurement?.weight?.unit ?? "GRAMS",
      countryOfOrigin: x.inventoryItem.countryCodeOfOrigin, hsCode: x.inventoryItem.harmonizedSystemCode, mediaId: x.media.nodes[0]?.id ?? null,
    })),
    metafields: [],
  };
  return { summary: toSummary(first), content };
}

// --------------------------------------------------------------------------
// Writing
// --------------------------------------------------------------------------

/** The app's own fields on a product (namespace reserved for this app; nobody else can write them). */
export const APP_NAMESPACE = "$app:setu";
export const CUSTOM_ID_KEY = "product_id"; // = MarketplaceProduct.id: lets a retried save find the same product
export const STATUS_KEY = "approval_status"; // read-only copy of the marketplace status, for filters in Shopify admin

const PRODUCT_SET = `#graphql
  mutation SetuProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(synchronous: true, input: $input, identifier: $identifier) {
      product { id status handle }
      userErrors { field message code }
    }
  }`;

export type SaveOptions = {
  /** The product to change; leave out to create one. */
  id?: bigint | string | null;
  /** MarketplaceProduct.id. With it, a create that is sent twice makes one product. */
  customId?: string | null;
  /** Always the owning vendor's exact Vendor value; never taken from what a vendor sent. */
  vendor: string;
  status: ShopifyStatus;
  /** The store's location, for stock quantities. */
  locationId: string | null;
  /** False when the stock connection manages this vendor's stock: quantities are then left alone. */
  writeQuantities: boolean;
};

const trimmed = (s: string | null | undefined) => { const t = (s ?? "").trim(); return t === "" ? null : t; };

/** The `productSet` input for a product. Exported so tests can check exactly what would be sent. */
export function toProductSetInput(c: ProductContent, o: SaveOptions): Record<string, unknown> {
  const plain = c.options.length === 0;
  const options = plain ? [{ name: "Title", values: ["Default Title"] }] : c.options;
  const input: Record<string, unknown> = {
    title: c.title.trim(),
    descriptionHtml: c.descriptionHtml,
    vendor: o.vendor,
    productType: c.productType.trim(),
    status: o.status,
    tags: [...new Set(c.tags.map((t) => t.trim()).filter(Boolean))],
    seo: { title: trimmed(c.seoTitle), description: trimmed(c.seoDescription) },
    productOptions: options.map((opt, i) => ({ name: opt.name.trim(), position: i + 1, values: opt.values.map((name) => ({ name: name.trim() })) })),
    files: c.media.map((m) => (m.id ? { id: m.id, alt: m.alt ?? "" } : { originalSource: m.url, alt: m.alt ?? "", contentType: m.kind ?? "IMAGE" })),
    variants: c.variants.map((v, i) => {
      const item: Record<string, unknown> = {
        tracked: v.tracked ?? true,
        requiresShipping: v.requiresShipping ?? true,
        cost: trimmed(v.cost),
        countryCodeOfOrigin: trimmed(v.countryOfOrigin),
        harmonizedSystemCode: trimmed(v.hsCode),
      };
      if (v.weight !== null && v.weight !== undefined) item.measurement = { weight: { value: v.weight, unit: v.weightUnit ?? "GRAMS" } };
      const variant: Record<string, unknown> = {
        ...(v.id ? { id: v.id } : {}),
        position: i + 1,
        optionValues: options.map((opt, k) => ({ optionName: opt.name.trim(), name: plain ? "Default Title" : (v.options[k] ?? "").trim() })),
        price: v.price,
        compareAtPrice: trimmed(v.compareAtPrice),
        sku: trimmed(v.sku),
        barcode: trimmed(v.barcode),
        taxable: v.taxable ?? true,
        inventoryPolicy: v.inventoryPolicy ?? "DENY",
        inventoryItem: item,
      };
      if (v.mediaId) variant.file = { id: v.mediaId };
      if (o.writeQuantities && o.locationId && (v.tracked ?? true) && v.quantity !== null && v.quantity !== undefined) {
        variant.inventoryQuantities = [{ locationId: o.locationId, name: "available", quantity: v.quantity }];
      }
      return variant;
    }),
  };
  if (trimmed(c.handle)) input.handle = trimmed(c.handle);
  if (c.categoryId) input.category = c.categoryId;
  return input;
}

/**
 * Creates or changes a product in one call. If Shopify rejects it, nothing of
 * it is saved. Returns the product's id and the status Shopify now reports.
 */
export async function saveProduct(graphql: AdminGraphql, c: ProductContent, o: SaveOptions): Promise<{ gid: string; id: bigint; status: ShopifyStatus; handle: string }> {
  const identifier = o.id ? { id: gidOf(o.id) } : o.customId ? { customId: { namespace: APP_NAMESPACE, key: CUSTOM_ID_KEY, value: o.customId } } : null;
  const data = await call<{ productSet: { product: { id: string; status: string; handle: string } | null; userErrors: UserError[] } }>(graphql, PRODUCT_SET, { input: toProductSetInput(c, o), identifier });
  refuseOn(data.productSet.userErrors, "Shopify didn't accept the product");
  const p = data.productSet.product;
  if (!p) throw new ProductError("Shopify saved nothing and gave no reason.", [], true);
  return { gid: p.id, id: idOf(p.id), status: isShopifyStatus(p.status) ? p.status : "DRAFT", handle: p.handle };
}

const STATUS_SET = `#graphql
  mutation SetuProductStatus($product: ProductUpdateInput!) {
    productUpdate(product: $product) { product { id status } userErrors { field message } }
  }`;

/** Sets Shopify's own status and returns the status Shopify then reports. */
export async function setShopifyStatus(graphql: AdminGraphql, id: bigint | string, status: ShopifyStatus): Promise<ShopifyStatus> {
  const data = await call<{ productUpdate: { product: { status: string } | null; userErrors: UserError[] } }>(graphql, STATUS_SET, { product: { id: gidOf(id), status } });
  refuseOn(data.productUpdate.userErrors, "Shopify didn't change the status");
  const now = data.productUpdate.product?.status;
  if (!isShopifyStatus(now)) throw new ProductError("Shopify didn't confirm the status.", [], true);
  return now;
}

const PUBLISH = `#graphql
  mutation SetuProductPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }`;
const UNPUBLISH = `#graphql
  mutation SetuProductUnpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
  }`;

export async function publishTo(graphql: AdminGraphql, id: bigint | string, publicationIds: string[]) {
  const data = await call<{ publishablePublish: { userErrors: UserError[] } }>(graphql, PUBLISH, { id: gidOf(id), input: publicationIds.map((publicationId) => ({ publicationId })) });
  refuseOn(data.publishablePublish.userErrors, "Shopify didn't publish the product");
}

export async function unpublishFrom(graphql: AdminGraphql, id: bigint | string, publicationIds: string[]) {
  const data = await call<{ publishableUnpublish: { userErrors: UserError[] } }>(graphql, UNPUBLISH, { id: gidOf(id), input: publicationIds.map((publicationId) => ({ publicationId })) });
  refuseOn(data.publishableUnpublish.userErrors, "Shopify didn't unpublish the product");
}

const METAFIELDS_SET = `#graphql
  mutation SetuProductFields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message code } }
  }`;

/** Writes the copy of the marketplace status onto the product. Only this field is touched. */
export async function writeStatusCopy(graphql: AdminGraphql, id: bigint | string, status: MarketStatus) {
  const data = await call<{ metafieldsSet: { userErrors: UserError[] } }>(graphql, METAFIELDS_SET, {
    metafields: [{ ownerId: gidOf(id), namespace: APP_NAMESPACE, key: STATUS_KEY, type: "single_line_text_field", value: status }],
  });
  refuseOn(data.metafieldsSet.userErrors, "Shopify didn't save the approval status on the product");
}

const DELETE = `#graphql
  mutation SetuProductDelete($input: ProductDeleteInput!) {
    productDelete(input: $input) { deletedProductId userErrors { field message } }
  }`;

/** Deletes a product for good. A product Shopify no longer has counts as deleted. */
export async function deleteProduct(graphql: AdminGraphql, id: bigint | string) {
  const data = await call<{ productDelete: { deletedProductId: string | null; userErrors: UserError[] } }>(graphql, DELETE, { input: { id: gidOf(id) } });
  const errors = data.productDelete.userErrors.filter((e) => !/not exist|not found/i.test(e.message));
  refuseOn(errors, "Shopify didn't delete the product");
}

const DEFINITION_CREATE = `#graphql
  mutation SetuProductDefinition($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) { createdDefinition { id } userErrors { field message code } }
  }`;

const defined = new Set<string>();
export const resetDefinitionCache = () => defined.clear();

/**
 * Makes sure the app's two product fields are defined in the store: the
 * custom id (type `id`, which Shopify keeps unique) and the status copy.
 * Safe to call again; a definition that exists is left as it is.
 */
export async function ensureProductDefinitions(graphql: AdminGraphql, shop: string) {
  if (defined.has(shop)) return;
  const definitions = [
    { name: "Setu Store product id", namespace: APP_NAMESPACE, key: CUSTOM_ID_KEY, type: "id", ownerType: "PRODUCT", description: "Links the product to its record in the Setu Store Seller Panel." },
    { name: "Setu Store approval status", namespace: APP_NAMESPACE, key: STATUS_KEY, type: "single_line_text_field", ownerType: "PRODUCT", description: "Marketplace status, kept by the Setu Store Seller Panel. Read only." },
  ];
  for (const definition of definitions) {
    const data = await call<{ metafieldDefinitionCreate: { userErrors: UserError[] } }>(graphql, DEFINITION_CREATE, { definition });
    refuseOn(data.metafieldDefinitionCreate.userErrors.filter((e) => e.code !== "TAKEN" && !/taken|already exists|in use/i.test(e.message)), "Shopify didn't create the product field");
  }
  defined.add(shop);
}

// --------------------------------------------------------------------------
// Pictures and categories, for the product form
// --------------------------------------------------------------------------

const STAGED_UPLOAD = `#graphql
  mutation SetuStagedUpload($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) { stagedTargets { url resourceUrl parameters { name value } } userErrors { field message } }
  }`;

type Poster = (url: string, init: { method: "POST"; body: FormData }) => Promise<{ ok: boolean; status: number }>;
let poster: Poster = (url, init) => fetch(url, init);
/** Tests replace the upload to Shopify's storage. */
export const configureUploadPost = (p: Poster | null) => { poster = p ?? ((url, init) => fetch(url, init)); };

/**
 * Sends one picture to Shopify's upload storage and returns the address
 * Shopify knows it by. That address goes into `productSet` as a new picture;
 * until then the upload belongs to no product and Shopify discards it.
 */
export async function stageImage(graphql: AdminGraphql, file: { name: string; mime: string; bytes: Buffer }): Promise<string> {
  const data = await call<{ stagedUploadsCreate: { stagedTargets: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[] | null; userErrors: UserError[] } }>(
    graphql, STAGED_UPLOAD, { input: [{ resource: "IMAGE", filename: file.name, mimeType: file.mime, httpMethod: "POST", fileSize: String(file.bytes.length) }] },
  );
  refuseOn(data.stagedUploadsCreate.userErrors, "Shopify didn't accept the picture");
  const target = data.stagedUploadsCreate.stagedTargets?.[0];
  if (!target?.url || !target.resourceUrl) throw new ProductError("Shopify gave no place to upload to.", [], true);
  const body = new FormData();
  for (const p of target.parameters) body.append(p.name, p.value);
  body.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.name); // the file goes last
  let sent: { ok: boolean; status: number };
  try {
    sent = await poster(target.url, { method: "POST", body });
  } catch (e) {
    throw new ProductError(`The picture could not be sent to Shopify: ${e instanceof Error ? e.message : String(e)}`, [], true);
  }
  if (!sent.ok) throw new ProductError(`Shopify's upload storage answered ${sent.status}.`, [], true);
  return target.resourceUrl;
}

const CATEGORY_SEARCH = `#graphql
  query SetuCategories($search: String!) {
    taxonomy { categories(search: $search, first: 20) { nodes { id fullName } } }
  }`;

/** Shopify's standard product categories whose name matches the words typed. */
export async function searchCategories(graphql: AdminGraphql, search: string): Promise<{ id: string; name: string }[]> {
  const data = await call<{ taxonomy: { categories: { nodes: { id: string; fullName: string }[] } } | null }>(graphql, CATEGORY_SEARCH, { search });
  return (data.taxonomy?.categories.nodes ?? []).map((c) => ({ id: c.id, name: c.fullName }));
}

const HANDLE_LOOKUP = `#graphql
  query SetuProductHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) { id vendor }
  }`;

/** Whose product, if anyone's, has this page address. Only the id and the Vendor are read. */
export async function productAtHandle(graphql: AdminGraphql, handle: string): Promise<{ id: bigint; vendor: string } | null> {
  const data = await call<{ productByIdentifier: { id: string; vendor: string } | null }>(graphql, HANDLE_LOOKUP, { handle });
  return data.productByIdentifier ? { id: idOf(data.productByIdentifier.id), vendor: data.productByIdentifier.vendor } : null;
}

const CATEGORY_CHILDREN = `#graphql
  query SetuCategoryChildren($parent: ID) {
    taxonomy { categories(childrenOf: $parent, first: 250) { nodes { id name fullName } } }
  }`;

/** One level of Shopify's category tree: the top level, or the categories directly under `parentId`. */
export async function categoryChildren(graphql: AdminGraphql, parentId: string | null): Promise<{ id: string; name: string; fullName: string }[]> {
  const data = await call<{ taxonomy: { categories: { nodes: { id: string; name: string; fullName: string }[] } } | null }>(graphql, CATEGORY_CHILDREN, { parent: parentId });
  return data.taxonomy?.categories.nodes ?? [];
}
