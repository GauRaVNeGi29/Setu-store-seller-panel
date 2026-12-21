import { tr } from "../i18n/t";
/**
 * The rules of vendor products, with no database and no Shopify in them:
 * the six marketplace statuses, how each maps to Shopify, who may move a
 * product where, and the shape of a product's content. Safe to import in the
 * browser. Comparing two versions and the approval fingerprint are in
 * content.server.ts.
 *
 * Every page and every direct request goes through these functions, so a
 * rule hidden in the interface is still a rule on the server.
 */

export const MARKET_STATUSES = ["active", "draft", "unlisted", "requires_approval", "disapproved", "archived"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];
export const isMarketStatus = (v: unknown): v is MarketStatus => typeof v === "string" && (MARKET_STATUSES as readonly string[]).includes(v);

export const SHOPIFY_STATUSES = ["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"] as const;
export type ShopifyStatus = (typeof SHOPIFY_STATUSES)[number];
export const isShopifyStatus = (v: unknown): v is ShopifyStatus => typeof v === "string" && (SHOPIFY_STATUSES as readonly string[]).includes(v);

export const MARKET_STATUS_LABEL: Record<MarketStatus, string> = {
  get active() { return tr("Active"); },
  get draft() { return tr("Draft"); },
  get unlisted() { return tr("Unlisted"); },
  get requires_approval() { return tr("Requires approval"); },
  get disapproved() { return tr("Disapproved"); },
  get archived() { return tr("Archived"); },
};

/** Shopify's own status for each marketplace status. Waiting and disapproved products are Draft there. */
export const SHOPIFY_STATUS_FOR: Record<MarketStatus, ShopifyStatus> = {
  active: "ACTIVE",
  unlisted: "UNLISTED",
  draft: "DRAFT",
  requires_approval: "DRAFT",
  disapproved: "DRAFT",
  archived: "ARCHIVED",
};

/** Whether a product in this status is published to the sales channels. */
export const isPublished = (s: MarketStatus) => s === "active" || s === "unlisted";
/** Statuses in which buyers can reach the product (Unlisted: by direct link). */
export const isLive = isPublished;

/** The status a product gets when the index meets it in Shopify for the first time. */
export function statusFromShopify(s: ShopifyStatus): MarketStatus {
  return s === "ACTIVE" ? "active" : s === "UNLISTED" ? "unlisted" : s === "ARCHIVED" ? "archived" : "draft";
}

// --------------------------------------------------------------------------
// Who may move a product where
// --------------------------------------------------------------------------

export type Move = { ok: true } | { ok: false; error: string };
const no = (error: string): Move => ({ ok: false, error });

/**
 * A vendor's own status moves. Never to Active, Disapproved or Archived:
 * those belong to the team. "Submit" (to Requires approval) is the only way
 * towards Active. Unlisted is reachable by buyers, so it needs approved content.
 */
export function vendorMove(from: MarketStatus, to: MarketStatus, ctx: { contentApproved: boolean }): Move {
  if (from === to) return no(tr("The product is already {status}.", { status: MARKET_STATUS_LABEL[to] }));
  if (from === "archived") return no(tr("This product was archived by Setu Store. Write to the team to bring it back."));
  switch (to) {
    case "active":
      return no(tr("Only Setu Store can make a product Active. Submit it for approval instead."));
    case "disapproved":
    case "archived":
      return no(tr("Only Setu Store can set a product to {status}.", { status: MARKET_STATUS_LABEL[to] }));
    case "draft":
      return { ok: true }; // unpublish, or withdraw a waiting submission
    case "unlisted":
      if (from !== "active") return no(tr("Only an Active product can be made Unlisted."));
      if (!ctx.contentApproved) return no(tr("This product has changes that aren't approved yet, so it can't be Unlisted."));
      return { ok: true };
    case "requires_approval":
      return { ok: true }; // submit: from Draft, Unlisted or Disapproved (an Active product gets here by an edit)
  }
}

/** The team may set any status. */
export function teamMove(from: MarketStatus, to: MarketStatus): Move {
  return from === to ? no(tr("The product is already {status}.", { status: MARKET_STATUS_LABEL[to] })) : { ok: true };
}

/**
 * What the index does when Shopify's status is not the one this marketplace
 * status maps to (someone changed the product in Shopify admin).
 *  - A waiting or disapproved product that is live in Shopify is "out of
 *    step": the team decides (approve it, or return it to Draft).
 *  - Otherwise the team's change in Shopify admin is followed.
 */
export function settleWithShopify(market: MarketStatus, shopify: ShopifyStatus): { status: MarketStatus; outOfStep: boolean } {
  if (SHOPIFY_STATUS_FOR[market] === shopify) return { status: market, outOfStep: false };
  if (market === "requires_approval" || market === "disapproved") {
    if (shopify === "ARCHIVED") return { status: "archived", outOfStep: false };
    return { status: market, outOfStep: true }; // ACTIVE or UNLISTED without approval
  }
  return { status: statusFromShopify(shopify), outOfStep: false };
}

// --------------------------------------------------------------------------
// Product content, and which changes need review
// --------------------------------------------------------------------------

export type ContentOption = { name: string; values: string[] };
export type ContentMedia = { id?: string | null; url?: string | null; alt?: string | null; kind?: "IMAGE" | "VIDEO" | "EXTERNAL_VIDEO" | "MODEL_3D" };
export type ContentVariant = {
  id?: string | null; // Shopify variant gid; always sent back so ids are kept
  options: string[]; // one value per product option, in option order
  sku?: string | null;
  barcode?: string | null;
  price: string; // "325.50"
  compareAtPrice?: string | null;
  cost?: string | null;
  taxable?: boolean;
  inventoryPolicy?: "DENY" | "CONTINUE";
  tracked?: boolean;
  quantity?: number | null; // at the store's location
  requiresShipping?: boolean;
  weight?: number | null;
  weightUnit?: "GRAMS" | "KILOGRAMS" | "OUNCES" | "POUNDS";
  countryOfOrigin?: string | null; // ISO code, "IN"
  hsCode?: string | null;
  mediaId?: string | null;
};
export type ContentMetafield = { namespace: string; key: string; type: string; value: string };

/** A product as the app reads and writes it: every field the form holds, in one shape. */
export type ProductContent = {
  title: string;
  descriptionHtml: string;
  productType: string;
  categoryId: string | null;
  /** The category's full name ("Apparel & Accessories > Jewelry > Rings"), as read from Shopify; for display and CSV only. */
  categoryName?: string | null;
  tags: string[];
  handle: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  options: ContentOption[];
  media: ContentMedia[];
  variants: ContentVariant[];
  metafields: ContentMetafield[];
};

/**
 * Changes a vendor may make to a live product without the team's review
 * (owner's decision, 17 Dec 2026): the title, a variant's price and
 * compare-at price (MSRP), and stock quantity. Everything else sends the
 * product for approval.
 */
export const REVIEW_FREE = { product: ["title"], variant: ["price", "compareAtPrice", "quantity"] } as const;

// --------------------------------------------------------------------------
// Limits Shopify sets (read from the store on 17 Dec 2026)
// --------------------------------------------------------------------------

export const MAX_OPTIONS = 3;
export const MAX_VARIANTS = 2048;
export const MAX_MEDIA = 250;
export const MAX_TAGS = 250;
