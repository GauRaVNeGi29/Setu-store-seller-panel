/**
 * Turns Shopify's pixel event data into the small, flat payloads our server
 * accepts (see app/lib/ingest/schema.ts). Pure functions, no browser access,
 * so they are covered by ordinary unit tests.
 */

export const STANDARD_EVENTS = [
  "page_viewed",
  "product_viewed",
  "collection_viewed",
  "search_submitted",
  "cart_viewed",
  "product_added_to_cart",
  "product_removed_from_cart",
  "checkout_started",
  "checkout_completed",
] as const;

export type StandardEventName = (typeof STANDARD_EVENTS)[number];
export type Payload = Record<string, unknown>;

/** Custom events published by our bridge script all start with this. */
export const CUSTOM_PREFIX = "setu:";
const MAX_LIST = 24;
const MAX_CUSTOM_CHARS = 3_500;

type Loose = Record<string, any> | null | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any

const amount = (money: Loose): number | undefined => (typeof money?.amount === "number" ? money.amount : undefined);

function variantFields(variant: Loose): Payload {
  return {
    productId: variant?.product?.id ?? undefined,
    variantId: variant?.id ?? undefined,
    vendor: variant?.product?.vendor || undefined,
    type: variant?.product?.type || undefined,
    title: variant?.product?.title || undefined,
    price: amount(variant?.price),
    currency: variant?.price?.currencyCode ?? undefined,
  };
}

function productIds(variants: Loose[] | undefined): string[] {
  const ids: string[] = [];
  for (const variant of variants ?? []) {
    const id = variant?.product?.id;
    if (id && !ids.includes(String(id))) ids.push(String(id));
    if (ids.length >= MAX_LIST) break;
  }
  return ids;
}

function prune(payload: Payload): Payload {
  const out: Payload = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value !== undefined && value !== null && value !== "") out[key] = value;
  }
  return out;
}

export function mapStandard(name: StandardEventName, data: Loose): Payload {
  switch (name) {
    case "page_viewed":
      return {};

    case "product_viewed":
      return prune({ ...variantFields(data?.productVariant), sku: data?.productVariant?.sku || undefined });

    case "collection_viewed":
      return prune({
        collectionId: data?.collection?.id || undefined,
        title: data?.collection?.title || undefined,
        productIds: productIds(data?.collection?.productVariants),
      });

    case "search_submitted": {
      const variants: Loose[] = data?.searchResult?.productVariants ?? [];
      return prune({
        query: data?.searchResult?.query ?? "",
        resultCount: variants.length,
        productIds: productIds(variants),
      });
    }

    case "cart_viewed":
      return prune({
        lines: ((data?.cart?.lines ?? []) as Loose[]).slice(0, MAX_LIST).map((line) =>
          prune({
            productId: line?.merchandise?.product?.id,
            variantId: line?.merchandise?.id,
            vendor: line?.merchandise?.product?.vendor || undefined,
            quantity: line?.quantity,
          }),
        ),
        total: amount(data?.cart?.cost?.totalAmount),
        currency: data?.cart?.cost?.totalAmount?.currencyCode,
      });

    case "product_added_to_cart":
    case "product_removed_from_cart":
      return prune({ ...variantFields(data?.cartLine?.merchandise), quantity: data?.cartLine?.quantity });

    case "checkout_started":
    case "checkout_completed":
      return prune({
        orderId: data?.checkout?.order?.id || undefined,
        lines: ((data?.checkout?.lineItems ?? []) as Loose[]).slice(0, MAX_LIST).map((item) =>
          prune({
            productId: item?.variant?.product?.id,
            variantId: item?.variant?.id,
            vendor: item?.variant?.product?.vendor || undefined,
            quantity: item?.quantity,
            price: amount(item?.variant?.price),
          }),
        ),
        subtotal: amount(data?.checkout?.subtotalPrice),
        currency: data?.checkout?.currencyCode,
      });
  }
}

/** Custom event data from the bridge script: passed through if it is a small plain object. */
export function mapCustom(customData: unknown): Payload {
  if (typeof customData !== "object" || customData === null || Array.isArray(customData)) return {};
  try {
    return JSON.stringify(customData).length <= MAX_CUSTOM_CHARS ? prune(customData as Payload) : {};
  } catch {
    return {};
  }
}
