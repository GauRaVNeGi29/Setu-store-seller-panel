import { createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { mailProductsWaiting } from "../mail/notify.server";
import type { AdminGraphql } from "../orders/sync.server";
import { knownLocation } from "../sync/writer.server";
import { canEdit, type Me as TeamMe } from "../vendors/team.server";
import { changedFields, contentApproved, fingerprint, needsReview } from "./content.server";
import { WEIGHT_UNITS, formFromContent, variantKey, type FormMedia, type FormVariant, type ProductForm } from "./form";
import { cleanDescription } from "./html.server";
import { summaryFields } from "./index.server";
import {
  MAX_MEDIA, MAX_OPTIONS, MAX_TAGS, MAX_VARIANTS, SHOPIFY_STATUS_FOR, isPublished, vendorMove,
  type ContentVariant, type MarketStatus, type ProductContent, type ShopifyStatus,
} from "./rules";
import { ProductError, deleteProduct, readProduct, readSummary, saveProduct, setShopifyStatus, writeStatusCopy } from "./shopify.server";
import { tm, tr } from "../i18n/t";

/**
 * What a vendor may do to their own products, and nothing else: read one for
 * the form, save it (as a draft, or submitted for approval), move its status,
 * delete it. Pages and direct requests both come through here.
 *
 *  - A product is always looked up by shop, vendor and id together.
 *  - Before every write the product's Vendor in Shopify must be the vendor's
 *    own name.
 *  - Vendor, status, channels and collections are never taken from a request.
 *  - Shopify is written first; the database records only what Shopify confirmed.
 */

/** The signed-in person, with the vendor's exact Vendor value in Shopify. */
export type Me = TeamMe & { vendor: { id: string; vendorName: string } };

export type FieldErrors = Record<string, string>;
const DENIED = tm("You have view access, so you can look at products but not change them. Ask your account owner for edit access.");
const GONE = tm("This product is no longer in the store.");
const CHANGED = tm("This product changed since you opened it. Reload the page to see the latest version; your entries here are not saved.");
export const UNREACHABLE = tm("Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes.");

const actorOf = (me: Me) => `portal:${me.user.email}`;
const scopeOf = (me: Me) => ({ shop: me.shop, vendorId: me.vendor.id });
const isId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9]{20,40}$/.test(v);

// --------------------------------------------------------------------------
// Upload tickets: proof that this server sent a picture to Shopify for this vendor
// --------------------------------------------------------------------------

const ticketKey = () => `setu-product-upload:${process.env.SHOPIFY_API_SECRET ?? ""}`;
export const uploadTicket = (vendorId: string, url: string) => createHmac("sha256", ticketKey()).update(`${vendorId}\n${url}`).digest("hex");
function ticketOk(vendorId: string, url: string, ticket: string | null) {
  if (!ticket || !/^[a-f0-9]{64}$/.test(ticket)) return false;
  return timingSafeEqual(Buffer.from(ticket, "hex"), Buffer.from(uploadTicket(vendorId, url), "hex"));
}

/** A picture given by address in a CSV file: https only, and a host that is a name, not a bare number or this machine. */
export function isImageUrl(url: string) {
  if (url.length > 2000 || /\s/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname) && /[a-z]/i.test(u.hostname.split(".").pop() ?? "");
  } catch {
    return false;
  }
}

/** A YouTube or Vimeo address, the only videos Shopify takes by link. */
export const isVideoLink = (url: string) => /^https:\/\/((www\.)?youtube\.com\/watch\?v=[\w-]{6,}|youtu\.be\/[\w-]{6,}|(www\.)?vimeo\.com\/\d+)([&?#][^\s]*)?$/.test(url);

// --------------------------------------------------------------------------
// Reading what the browser posted
// --------------------------------------------------------------------------

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const list = (v: unknown, max: number) => (Array.isArray(v) ? v.slice(0, max) : []);
const idOrNull = (v: unknown) => (typeof v === "string" && /^gid:\/\/shopify\/[A-Za-z0-9]+\/[\w-]+$/.test(v) ? v : null);

/** The posted form, cut to its known fields and sizes. Anything else in the request is dropped here. */
export function parseForm(raw: unknown): ProductForm | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const unit = WEIGHT_UNITS.find((u) => u.value === r.weightUnit)?.value ?? "GRAMS";
  return {
    title: str(r.title, 600), descriptionHtml: str(r.descriptionHtml, 400_000), descriptionTouched: bool(r.descriptionTouched, false),
    productType: str(r.productType, 300), categoryId: idOrNull(r.categoryId), categoryName: null,
    tags: list(r.tags, MAX_TAGS + 1).map((t) => str(t, 300)), handle: str(r.handle, 300), seoTitle: str(r.seoTitle, 600), seoDescription: str(r.seoDescription, 2000),
    options: list(r.options, MAX_OPTIONS + 1).map((o) => {
      const x = (o ?? {}) as Record<string, unknown>;
      return { name: str(x.name, 300), values: list(x.values, MAX_VARIANTS + 1).map((v) => str(v, 300)) };
    }),
    media: list(r.media, MAX_MEDIA + 1).map((m): FormMedia => {
      const x = (m ?? {}) as Record<string, unknown>;
      const kind = x.kind === "EXTERNAL_VIDEO" || x.kind === "VIDEO" || x.kind === "MODEL_3D" ? x.kind : "IMAGE";
      return { id: idOrNull(x.id), url: str(x.url, 2100), ticket: typeof x.ticket === "string" ? x.ticket.slice(0, 64) : null, preview: null, alt: str(x.alt, 600), kind };
    }),
    variants: list(r.variants, MAX_VARIANTS + 1).map((v): FormVariant => {
      const x = (v ?? {}) as Record<string, unknown>;
      return {
        id: idOrNull(x.id), options: list(x.options, MAX_OPTIONS + 1).map((o) => str(o, 300)), price: str(x.price, 30), compareAtPrice: str(x.compareAtPrice, 30),
        sku: str(x.sku, 300), barcode: str(x.barcode, 300), quantity: str(x.quantity, 30), quantityWas: str(x.quantityWas, 30), weight: str(x.weight, 30), mediaId: idOrNull(x.mediaId),
      };
    }),
    tracked: bool(r.tracked, true), continueSelling: bool(r.continueSelling, false), requiresShipping: bool(r.requiresShipping, true), taxable: bool(r.taxable, true),
    weightUnit: unit, countryOfOrigin: str(r.countryOfOrigin, 10), hsCode: str(r.hsCode, 40),
  };
}

// --------------------------------------------------------------------------
// Checks, and the form laid over the product as Shopify has it
// --------------------------------------------------------------------------

const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const money = (v: string) => (MONEY.test(v) ? Number(v).toFixed(2) : null);

export type Applied =
  | { ok: true; after: ProductContent; /** variants whose stock the vendor changed, by position */ stockTouched: Set<number> }
  | { ok: false; errors: FieldErrors };

/**
 * Checks the form and lays it over `before` (the product as Shopify has it
 * now; null for a new product). Ids must be ids of this product. What the
 * form has no field for is carried over from `before` untouched.
 */
export function applyForm(before: ProductContent | null, f: ProductForm, ctx: { vendorId: string; productTypes: string[]; managed: Set<string>; /** CSV import: a new picture may be a web address, which Shopify fetches. */ imageUrls?: boolean }): Applied {
  const e: FieldErrors = {};
  const title = f.title.trim();
  if (!title) e.title = tr("Enter a title.");
  else if (title.length > 255) e.title = tr("The title can be up to 255 characters.");

  const descriptionHtml = f.descriptionTouched || !before ? cleanDescription(f.descriptionHtml) : before.descriptionHtml;
  if (descriptionHtml.length > 100_000) e.description = tr("The description is too long.");

  const productType = f.productType.trim();
  if (productType.length > 255) e.productType = tr("The product type can be up to 255 characters.");
  else if (ctx.productTypes.length && productType && productType !== before?.productType && !ctx.productTypes.includes(productType)) e.productType = tr("Choose a product type from the list.");

  if (f.categoryId && !f.categoryId.startsWith("gid://shopify/TaxonomyCategory/")) e.category = tr("Choose a category from the list.");

  const tags = [...new Set(f.tags.map((t) => t.trim()).filter(Boolean))];
  if (tags.length > MAX_TAGS) e.tags = tr("A product can have up to {max} tags.", { max: MAX_TAGS });
  else if (tags.some((t) => t.length > 255)) e.tags = tr("A tag can be up to 255 characters.");

  const handle = f.handle.trim().toLowerCase();
  if (handle && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(handle)) e.handle = tr("Use small letters, numbers and hyphens only, for example brass-diya-set.");
  else if (handle.length > 255) e.handle = tr("The address can be up to 255 characters.");
  if (f.seoTitle.trim().length > 255) e.seoTitle = tr("The page title can be up to 255 characters.");
  if (f.seoDescription.trim().length > 1000) e.seoDescription = tr("The search description can be up to 1,000 characters.");

  // Options
  const options = f.options.map((o) => ({ name: o.name.trim(), values: o.values.map((v) => v.trim()) }));
  if (options.length > MAX_OPTIONS) e.options = tr("A product can have up to {max} options.", { max: MAX_OPTIONS });
  options.forEach((o, i) => {
    if (!o.name) e[`option.${i}`] = tr("Name this option, or remove it.");
    else if (o.name.length > 255) e[`option.${i}`] = tr("An option name can be up to 255 characters.");
    else if (options.findIndex((x) => x.name.toLowerCase() === o.name.toLowerCase()) !== i) e[`option.${i}`] = tr("Two options have the same name.");
    else if (o.values.length === 0) e[`option.${i}`] = tr("Add at least one value, or remove this option.");
    else if (o.values.some((v) => !v)) e[`option.${i}`] = tr("An option value is empty.");
    else if (o.values.some((v) => v.length > 255)) e[`option.${i}`] = tr("An option value can be up to 255 characters.");
    else if (new Set(o.values.map((v) => v.toLowerCase())).size !== o.values.length) e[`option.${i}`] = tr("Two values of this option are the same.");
  });

  // Media
  const knownMedia = new Set((before?.media ?? []).map((m) => m.id).filter(Boolean) as string[]);
  if (f.media.length > MAX_MEDIA) e.media = tr("A product can have up to {max} pictures and videos.", { max: MAX_MEDIA });
  const media = f.media.map((m, i) => {
    const alt = m.alt.trim();
    if (alt.length > 512) e[`media.${i}`] = tr("The description of a picture can be up to 512 characters.");
    if (m.id) {
      if (!knownMedia.has(m.id)) e[`media.${i}`] = tr("This picture is not one of this product's. Remove it and add it again.");
      const was = before?.media.find((x) => x.id === m.id);
      return { id: m.id, url: was?.url ?? null, alt, kind: was?.kind ?? "IMAGE" };
    }
    if (m.kind === "EXTERNAL_VIDEO") {
      if (!isVideoLink(m.url.trim())) e[`media.${i}`] = tr("Paste the address of a YouTube or Vimeo video.");
      return { url: m.url.trim(), alt, kind: "EXTERNAL_VIDEO" as const };
    }
    if (ctx.imageUrls && m.kind === "IMAGE" && !m.ticket) {
      if (!isImageUrl(m.url)) e[`media.${i}`] = tr("A picture's address must start with https:// and be a full web address.");
    } else if (m.kind !== "IMAGE" || !ticketOk(ctx.vendorId, m.url, m.ticket)) e[`media.${i}`] = tr("This picture did not finish uploading. Remove it and add it again.");
    return { url: m.url, alt, kind: "IMAGE" as const };
  });

  // Variants
  const was = new Map((before?.variants ?? []).filter((v) => v.id).map((v) => [v.id as string, v]));
  const lead = before?.variants[0];
  const stockTouched = new Set<number>();
  const seen = new Set<string>();
  if (f.variants.length === 0) e.variants = tr("A product needs at least one price.");
  if (f.variants.length > MAX_VARIANTS) e.variants = tr("A product can have up to {max} variants. Remove some option values.", { max: MAX_VARIANTS.toLocaleString("en-IN") });
  const hsCode = f.hsCode.replace(/[\s.]/g, "");
  if (hsCode && !/^\d{6,13}$/.test(hsCode)) e.hsCode = tr("An HS code is 6 to 13 digits.");
  const country = f.countryOfOrigin.trim().toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) e.countryOfOrigin = tr("Choose a country from the list.");

  // A whole-product answer the vendor left as it was keeps each variant's own value.
  const shared = <T>(formValue: T, leadValue: T | undefined, own: T | undefined): T => (own !== undefined && formValue === leadValue ? own : formValue);

  const variants = f.variants.map((v, i): ContentVariant => {
    const at = `variant.${i}`;
    const old = v.id ? was.get(v.id) : undefined;
    if (v.id && !old) e[at] = tr("This variant is not one of this product's. Reload the page.");
    const opts = v.options.map((o) => o.trim());
    if (opts.length !== options.length || opts.some((o, k) => !options[k]?.values.includes(o))) e[at] ??= tr("This variant does not match the options above.");
    const key = variantKey(opts.map((o) => o.toLowerCase()));
    if (seen.has(key)) e[at] ??= tr("Two variants have the same options.");
    seen.add(key);

    const price = money(v.price.trim());
    if (price === null) e[`${at}.price`] = v.price.trim() ? tr("Enter a price like 325 or 325.50.") : tr("Enter a price.");
    const compareAt = v.compareAtPrice.trim() ? money(v.compareAtPrice.trim()) : null;
    if (v.compareAtPrice.trim() && compareAt === null) e[`${at}.compareAtPrice`] = tr("Enter an MSRP like 400 or 400.50, or leave it empty.");
    if (v.sku.trim().length > 255) e[`${at}.sku`] = tr("A SKU can be up to 255 characters.");
    if (v.barcode.trim().length > 255) e[`${at}.barcode`] = tr("A barcode can be up to 255 characters.");

    const tracked = shared(f.tracked, lead?.tracked ?? true, old?.tracked ?? undefined);
    let quantity = old?.quantity ?? null;
    const typed = v.quantity.trim();
    const managed = !!v.id && ctx.managed.has(v.id);
    if (tracked && !managed && typed !== v.quantityWas.trim()) {
      if (!/^\d{1,7}$/.test(typed)) e[`${at}.quantity`] = tr("Enter stock as a whole number, 0 or more.");
      else { quantity = Number(typed); stockTouched.add(i); }
    } else if (!old && tracked && quantity === null) { quantity = 0; stockTouched.add(i); }

    let weight: number | null = old?.weight ?? null;
    const w = v.weight.trim();
    if (w === "") weight = null;
    else if (!/^\d{1,7}(\.\d{1,4})?$/.test(w)) e[`${at}.weight`] = tr("Enter a weight like 250 or 0.25.");
    else weight = Number(w);

    if (v.mediaId && !knownMedia.has(v.mediaId)) e[at] ??= tr("Choose a picture that is saved on this product.");
    return {
      // Cost per item has no field in the form: whatever Shopify holds is carried over as it is.
      id: v.id, options: opts, price: price ?? v.price, compareAtPrice: compareAt, cost: old?.cost ?? null, sku: v.sku.trim() || null, barcode: v.barcode.trim() || null,
      taxable: shared(f.taxable, lead?.taxable ?? true, old?.taxable ?? undefined),
      inventoryPolicy: shared(f.continueSelling ? "CONTINUE" : "DENY", lead?.inventoryPolicy ?? "DENY", old?.inventoryPolicy ?? undefined),
      tracked, quantity,
      requiresShipping: shared(f.requiresShipping, lead?.requiresShipping ?? true, old?.requiresShipping ?? undefined),
      weight, weightUnit: shared(f.weightUnit, lead?.weightUnit ?? "GRAMS", old?.weightUnit ?? undefined),
      countryOfOrigin: shared(country || null, lead?.countryOfOrigin ?? null, old ? old.countryOfOrigin ?? null : undefined),
      hsCode: shared(hsCode || null, lead?.hsCode ?? null, old ? old.hsCode ?? null : undefined),
      mediaId: v.mediaId && knownMedia.has(v.mediaId) ? v.mediaId : null,
    };
  });
  // Every option value must be in use, or Shopify refuses the product.
  options.forEach((o, k) => {
    const unused = o.values.find((val) => !variants.some((v) => v.options[k] === val));
    if (unused && !e[`option.${k}`] && !e.variants) e[`option.${k}`] = tr("No variant uses “{unused}”. Remove the value or add its variant.", { unused });
  });

  if (Object.keys(e).length) return { ok: false, errors: e };
  return {
    ok: true, stockTouched,
    after: {
      title, descriptionHtml, productType, categoryId: f.categoryId, categoryName: f.categoryId === before?.categoryId ? before?.categoryName ?? null : null, tags,
      handle: handle || (before?.handle ?? null), seoTitle: f.seoTitle.trim() || null, seoDescription: f.seoDescription.trim() || null,
      options, media, variants, metafields: [],
    },
  };
}

// --------------------------------------------------------------------------
// Reading a product for the form
// --------------------------------------------------------------------------

export class NotFound extends Error {}

const mine = (db: PrismaClient, me: Me, id: string) =>
  isId(id) ? db.marketplaceProduct.findFirst({ where: { id, ...scopeOf(me), deletedAt: null } }) : Promise.resolve(null);

async function latestReason(db: PrismaClient, shop: string, productId: string) {
  const last = await db.productSubmission.findFirst({ where: { shop, productId, decision: "disapproved" }, orderBy: { number: "desc" }, select: { reason: true } });
  return last?.reason ?? null;
}

/** Variants whose stock the vendor's own store sets through the stock connection. */
async function managedVariants(db: PrismaClient, me: Me, content: ProductContent | null) {
  const ids = (content?.variants ?? []).map((v) => v.id).filter(Boolean).map((gid) => BigInt((gid as string).slice((gid as string).lastIndexOf("/") + 1)));
  if (!ids.length) return new Set<string>();
  const rows = await db.variantMapping.findMany({ where: { shop: me.shop, vendorId: me.vendor.id, status: "approved", setuVariantId: { in: ids } }, select: { setuVariantId: true } });
  return new Set(rows.map((r) => `gid://shopify/ProductVariant/${r.setuVariantId}`));
}

export const productTypesOf = async (db: PrismaClient, shop: string) => (await db.portalSetting.findUnique({ where: { shop }, select: { productTypes: true } }))?.productTypes ?? [];

/** Everything the edit page shows. Throws NotFound for a product that is not this vendor's, exactly as for one that does not exist. */
export async function loadMyProduct(db: PrismaClient, graphql: AdminGraphql, me: Me, id: string) {
  const row = await mine(db, me, id);
  if (!row) throw new NotFound();

  let content: ProductContent | null = null;
  if (row.shopifyProductId !== null) {
    const read = await readProduct(graphql, me.shop, row.shopifyProductId);
    if (!read || read.summary.vendor !== me.vendor.vendorName) throw new NotFound();
    content = read.content;
    if (row.syncState !== "writing") await db.marketplaceProduct.update({ where: { id: row.id }, data: summaryFields(read.summary) });
  }
  const pending = row.pendingChange as { form?: unknown } | null;
  const unsaved = pending?.form ? parseForm(pending.form) : null;
  if (!content && !unsaved) throw new NotFound();

  const [history, reason, managed, productTypes] = await Promise.all([
    db.productSubmission.findMany({ where: { shop: me.shop, productId: row.id }, orderBy: { number: "desc" }, take: 20 }),
    row.status === "disapproved" ? latestReason(db, me.shop, row.id) : Promise.resolve(null),
    managedVariants(db, me, content),
    productTypesOf(db, me.shop),
  ]);
  const form = unsaved ?? formFromContent(content as ProductContent, cleanDescription((content as ProductContent).descriptionHtml));
  // Pictures the unsaved entries point at are shown from the saved product where they exist.
  if (unsaved && content) for (const m of form.media) m.preview = content.media.find((x) => x.id && x.id === m.id)?.url ?? null;
  return {
    id: row.id, version: row.version, status: row.status as MarketStatus, title: row.title, saved: row.shopifyProductId !== null,
    form, reason, productTypes, managed: [...managed],
    notSaved: row.syncState === "failed" ? row.syncError ?? tr("Your last save did not reach the store.") : null,
    everApproved: row.everApproved,
    contentApproved: contentApproved(row, content),
    canEdit: canEdit(me) && row.status !== "archived",
    history: history.map((s) => ({
      number: s.number, kind: s.kind, submittedBy: s.submittedBy, submittedAt: s.submittedAt.toISOString(), decision: s.decision,
      decidedAt: s.decidedAt?.toISOString() ?? null, reason: s.reason,
      changed: Array.isArray(s.changes) ? (s.changes as { field?: string }[]).map((c) => String(c.field ?? "")).filter(Boolean).slice(0, 40) : [],
    })),
  };
}
export type LoadedProduct = Awaited<ReturnType<typeof loadMyProduct>>;

// --------------------------------------------------------------------------
// Saving
// --------------------------------------------------------------------------

export type SaveIntent = "draft" | "submit";
export type SaveResult =
  | { ok: true; id: string; status: MarketStatus; message: string; /** nothing differed, so nothing was written */ unchanged?: boolean; created?: boolean; /** the fields that differ from the store */ fields?: string[] }
  | { ok: false; error: string; errors?: FieldErrors; notFound?: boolean };

/** Shopify lets a store with very many variants add only a fixed number of new ones a day. */
export const DAILY_LIMIT = tm("Shopify's daily limit for new variants on this store has been reached, so this product was not saved. Try again tomorrow.");
const hitDailyLimit = (e: unknown) => e instanceof ProductError && /daily variant creation limit|VARIANT_THROTTLE/i.test(`${e.message} ${e.userErrors.map((u) => u.message).join(" ")}`);
const shopifySays = (e: ProductError) => (hitDailyLimit(e) ? tr(DAILY_LIMIT) : e.userErrors.length ? tr("Shopify did not accept the product: {reasons}", { reasons: [...new Set(e.userErrors.map((u) => u.message))].join(" ") }) : tr(UNREACHABLE));

async function nextNumber(tx: Prisma.TransactionClient, productId: string) {
  const last = await tx.productSubmission.findFirst({ where: { productId }, orderBy: { number: "desc" }, select: { number: true } });
  return (last?.number ?? 0) + 1;
}

/** Puts the product in front of the team: a new waiting submission, or the waiting one brought up to date. */
async function recordSubmission(tx: Prisma.TransactionClient, me: Me, productId: string, kind: "new" | "edit" | "resubmission" | "status_request", changes: unknown, copy: ProductContent) {
  const waiting = await tx.productSubmission.findUnique({ where: { waitingKey: productId } });
  const data = { changes: changes as Prisma.InputJsonValue, copy: copy as unknown as Prisma.InputJsonValue };
  if (waiting) return tx.productSubmission.update({ where: { id: waiting.id }, data });
  return tx.productSubmission.create({
    data: { shop: me.shop, productId, number: await nextNumber(tx, productId), kind, submittedById: me.user.id, submittedBy: me.user.email, waitingKey: productId, ...data },
  });
}

const withdraw = (tx: Prisma.TransactionClient, productId: string, by: string) =>
  tx.productSubmission.updateMany({ where: { waitingKey: productId }, data: { decision: "withdrawn", decidedAt: new Date(), decidedBy: by, waitingKey: null } });

/**
 * Saves the form. `id` null creates a product (`token` is the new product's
 * id, made when the form was opened, so a save sent twice makes one product).
 *
 *  - "draft": saved, not sent to the team. A live product comes off sale.
 *  - "submit": saved and sent for approval. On a live product, a change to
 *    the title, price, MSRP or stock alone is applied at once and nothing is
 *    sent; any other change takes the product off sale in the same call.
 */
export async function saveMyProduct(
  db: PrismaClient, graphql: AdminGraphql, me: Me,
  input: {
    id: string | null; token?: string; version?: number; intent: SaveIntent;
    /** The posted form, or (for an import) a function that makes it from the product as the store has it now. */
    form: unknown | ((before: ProductContent | null) => unknown | Promise<unknown>);
    /** "csv": the save comes from an import (pictures may be web addresses; the product is marked as imported). */
    source?: "panel" | "csv";
    /** Check only: says what the save would do, and writes nothing. */
    dryRun?: boolean;
  },
): Promise<SaveResult> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  let form = typeof input.form === "function" ? null : parseForm(input.form);
  if (!form && typeof input.form !== "function") return { ok: false, error: tr("The form did not arrive whole. Reload the page and try again.") };
  const actor = actorOf(me);

  // The product: an existing one of this vendor's, or a new row made from the form's token.
  let row = input.id ? await mine(db, me, input.id) : null;
  if (input.id && !row) return { ok: false, error: tr(GONE), notFound: true };
  const creating = !row;
  if (!row) {
    if (!isId(input.token)) return { ok: false, error: tr("The form did not arrive whole. Reload the page and try again.") };
    const taken = await db.marketplaceProduct.findUnique({ where: { id: input.token } });
    if (taken && (taken.shop !== me.shop || taken.vendorId !== me.vendor.id || taken.deletedAt)) return { ok: false, error: tr("The form did not arrive whole. Reload the page and try again.") };
    row = taken;
  }
  if (row?.status === "archived") return { ok: false, error: tr("This product was archived by Setu Store. Write to the team to bring it back.") };
  if (row && input.id && input.version !== row.version) return { ok: false, error: tr(CHANGED) };

  // The product as Shopify has it now.
  let before: ProductContent | null = null;
  let shopifyNow: ShopifyStatus = "DRAFT";
  try {
    if (row?.shopifyProductId != null) {
      const read = await readProduct(graphql, me.shop, row.shopifyProductId);
      if (!read) return { ok: false, error: tr(GONE), notFound: true };
      if (read.summary.vendor !== me.vendor.vendorName) {
        await db.auditLog.create({ data: { shop: me.shop, actor, action: "product.refused", target: `product:${row.shopifyProductId}`, detail: { why: "the product's Vendor in Shopify is not this vendor", vendorInShopify: read.summary.vendor } } });
        return { ok: false, error: tr(GONE), notFound: true };
      }
      before = read.content;
      shopifyNow = read.summary.status;
    }
  } catch (e) {
    if (e instanceof ProductError) return { ok: false, error: tr(UNREACHABLE) };
    throw e;
  }

  if (typeof input.form === "function") form = parseForm(await input.form(before));
  if (!form) return { ok: false, error: tr("The form did not arrive whole. Reload the page and try again.") };
  const [productTypes, managed] = await Promise.all([productTypesOf(db, me.shop), managedVariants(db, me, before)]);
  const applied = applyForm(before, form, { vendorId: me.vendor.id, productTypes, managed, imageUrls: input.source === "csv" });
  if (!applied.ok) return { ok: false, error: tr("Some entries need a second look. They are marked below."), errors: applied.errors };
  const after = applied.after;

  // Where the product ends up.
  const from: MarketStatus = row?.status ?? "draft";
  const live = isPublished(from);
  const review = before ? needsReview(before, after) : true;
  let to: MarketStatus;
  if (input.intent === "draft") to = from === "disapproved" ? "disapproved" : "draft";
  else if (live && !review) to = from;
  else to = "requires_approval";
  const shopifyStatus: ShopifyStatus = to === from && live ? shopifyNow : SHOPIFY_STATUS_FOR[to];

  // A product that was live before the panel managed it: what is live now is what was approved.
  const baseline = (row?.approvedCopy as ProductContent | null) ?? (live && before ? before : null);
  const changes = baseline ? changedFields(baseline, after) : [];
  const edits = before ? changedFields(before, after) : [];

  // Nothing differs from the store and the status stays: there is nothing to write.
  const unchanged = !!before && !!row && edits.length === 0 && to === from;
  const fields = edits.map((c) => c.field);
  if (input.dryRun || unchanged) {
    return { ok: true, id: row?.id ?? input.token ?? "", status: to, unchanged, created: !row || row.shopifyProductId === null, fields, message: unchanged ? tr("Nothing was changed.") : "" };
  }

  // Stock goes to Shopify only for the variants whose figure the vendor changed.
  const toWrite: ProductContent = { ...after, variants: after.variants.map((v, i) => (applied.stockTouched.has(i) ? v : { ...v, quantity: null })) };

  if (!row) {
    row = await db.marketplaceProduct.create({ data: { id: input.token, shop: me.shop, vendorId: me.vendor.id, status: "draft", title: after.title, syncState: "writing", source: input.source ?? "panel" } });
  } else {
    await db.marketplaceProduct.update({ where: { id: row.id }, data: { syncState: "writing" } });
  }

  let saved: Awaited<ReturnType<typeof saveProduct>>;
  try {
    const locationId = applied.stockTouched.size ? await knownLocation(me.shop, graphql) : null;
    saved = await saveProduct(graphql, toWrite, {
      id: row.shopifyProductId, customId: row.shopifyProductId === null ? row.id : null, vendor: me.vendor.vendorName, status: shopifyStatus, locationId, writeQuantities: applied.stockTouched.size > 0,
    });
  } catch (e) {
    // Refused: Shopify said no, so it certainly has nothing of this save.
    const refused = e instanceof ProductError && (e.userErrors.length > 0 || hitDailyLimit(e));
    const error = e instanceof ProductError ? shopifySays(e) : tr(UNREACHABLE);
    if (!(e instanceof ProductError)) console.error(`[vendor-portal] saving product ${row.id} failed`, e);
    if (refused && row.shopifyProductId === null && creating) {
      // Shopify refused a new product outright: nothing exists, so no row stays behind.
      await db.marketplaceProduct.delete({ where: { id: row.id } });
    } else if (refused) {
      await db.marketplaceProduct.update({ where: { id: row.id }, data: { syncState: "in_step" } });
    } else {
      // Shopify may or may not have the change. Keep what was entered, so nothing is typed again.
      await db.marketplaceProduct.update({ where: { id: row.id }, data: { syncState: "failed", syncError: tr("Your last save did not reach the store."), pendingChange: { form: form as unknown as Prisma.InputJsonValue, intent: input.intent } } });
    }
    return { ok: false, error };
  }

  // Shopify has it. Now the database.
  const summary = await readSummary(graphql, me.shop, saved.id).catch(() => null);
  const rowId = row.id;
  const wasNew = row.shopifyProductId === null;
  // The fingerprint of what the team approved; for a product that was live before the panel managed it, of what is live now.
  const approvedPrint = row.approvedFingerprint ?? (live && before ? fingerprint(before) : null);
  const stillApproved = row.everApproved && (approvedPrint ? fingerprint(after) === approvedPrint : !review);
  const kind = from === "disapproved" ? "resubmission" : stillApproved ? "status_request" : row.everApproved ? "edit" : "new";
  try {
   await db.$transaction(async (tx) => {
    // The product webhook may have listed the new product under a row of its own first.
    if (wasNew) await tx.marketplaceProduct.deleteMany({ where: { shop: me.shop, shopifyProductId: saved.id, id: { not: rowId } } });
    await tx.marketplaceProduct.update({
      where: { id: rowId },
      data: {
        shopifyProductId: saved.id, status: to, shopifyStatus: saved.status, title: after.title, handle: saved.handle,
        ...(summary ? summaryFields(summary) : {}),
        ...(live && before && !row.approvedFingerprint ? { approvedCopy: before as unknown as Prisma.InputJsonValue, approvedFingerprint: fingerprint(before) } : {}),
        syncState: "in_step", syncError: null, pendingChange: Prisma.DbNull, version: { increment: 1 },
      },
    });
    if (to === "requires_approval") await recordSubmission(tx, me, rowId, kind, changes.map(({ field, from: a, to: b }) => ({ field, from: a, to: b })), after);
    else if (from === "requires_approval") await withdraw(tx, rowId, actor);

    const target = `product:${saved.id}`;
    const fields = edits.map((c) => c.field).slice(0, 60);
    await tx.auditLog.create({ data: { shop: me.shop, actor, action: wasNew ? "product.created" : "product.updated", target, detail: { title: after.title, ...(wasNew ? {} : { fields }), status: to } } });
    if (to !== from) {
      await tx.auditLog.create({ data: {
        shop: me.shop, actor, target, action: to === "requires_approval" || from === "requires_approval" ? "product.submitted" : "product.status_changed",
        detail: { title: after.title, from, to, ...(from === "requires_approval" ? { withdrawn: true } : {}) },
      } });
    }
   });
  } catch (e) {
    // Shopify has the change; the record of it here failed. Say so, and leave a mark the list shows.
    console.error(`[vendor-portal] product ${saved.id} was saved in Shopify but not recorded`, e);
    await db.marketplaceProduct.update({ where: { id: rowId }, data: { syncState: "failed", syncError: tr("Your last save reached the store but was not recorded here.") } }).catch(() => {});
    return { ok: false, error: tr("The product was saved in the store, but Setu Store could not record it. Reload the page, check the product and save again.") };
  }
  await writeStatusCopy(graphql, saved.id, to).catch((e) => console.error(`[vendor-portal] status copy for product ${saved.id} not written`, e));
  if (to === "requires_approval" && from !== "requires_approval") await mailProductsWaiting(db, me.shop);

  const message =
    to === "requires_approval" ? (live ? tr("Saved and sent to Setu Store for approval. The product is off sale until it is approved.") : from === "requires_approval" ? tr("Saved. Setu Store will review this version.") : tr("Saved and sent to Setu Store for approval."))
    : to === from && live ? tr("Saved. Your changes are live.")
    : live ? tr("Saved as a draft. The product is off sale.")
    : from === "requires_approval" ? tr("Saved as a draft. It is no longer waiting for approval.")
    : tr("Saved as a draft.");
  return { ok: true, id: rowId, status: to, message, created: wasNew, fields };
}

// --------------------------------------------------------------------------
// Status moves and delete
// --------------------------------------------------------------------------

export type MoveTo = "draft" | "unlisted" | "requires_approval";
export const isMoveTo = (v: unknown): v is MoveTo => v === "draft" || v === "unlisted" || v === "requires_approval";

/** The product as Shopify has it, after checking it is still this vendor's. */
async function checked(db: PrismaClient, graphql: AdminGraphql, me: Me, id: string) {
  const row = await mine(db, me, id);
  if (!row) return { ok: false as const, error: tr(GONE), notFound: true };
  if (row.shopifyProductId === null) return { ok: true as const, row, content: null };
  const read = await readProduct(graphql, me.shop, row.shopifyProductId);
  if (!read || read.summary.vendor !== me.vendor.vendorName) return { ok: false as const, error: tr(GONE), notFound: true };
  return { ok: true as const, row, content: read.content };
}

/**
 * A vendor's own status move: to Draft (off sale, or withdraw), to Unlisted
 * (an Active product with approved content), or to Requires approval (ask
 * the team to make it Active). Never to Active.
 */
export async function moveMyProduct(db: PrismaClient, graphql: AdminGraphql, me: Me, id: string, to: MoveTo): Promise<SaveResult> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const actor = actorOf(me);
  try {
    const c = await checked(db, graphql, me, id);
    if (!c.ok) return c;
    const { row, content } = c;
    const from = row.status as MarketStatus;
    const approved = contentApproved(row, content);
    const allowed = vendorMove(from, to, { contentApproved: approved });
    if (!allowed.ok) return { ok: false, error: allowed.error };
    if (row.shopifyProductId === null || !content) return { ok: false, error: tr("Save this product first.") };

    const wanted = SHOPIFY_STATUS_FOR[to];
    const now = await setShopifyStatus(graphql, row.shopifyProductId, wanted);
    if (now !== wanted) return { ok: false, error: tr("Shopify did not confirm the change. Nothing was changed here.") };

    await db.$transaction(async (tx) => {
      await tx.marketplaceProduct.update({
        where: { id: row.id },
        data: {
          status: to, shopifyStatus: now, version: { increment: 1 },
          // Leaving the shop for the first time under the panel: what was live is kept as the approved version.
          ...(isPublished(from) && !row.approvedFingerprint ? { approvedCopy: content as unknown as Prisma.InputJsonValue, approvedFingerprint: fingerprint(content) } : {}),
        },
      });
      if (to === "requires_approval") {
        const kind = approved ? "status_request" : from === "disapproved" ? "resubmission" : row.everApproved ? "edit" : "new";
        const baseline = row.approvedCopy as ProductContent | null;
        await recordSubmission(tx, me, row.id, kind, baseline ? changedFields(baseline, content).map(({ field, from: a, to: b }) => ({ field, from: a, to: b })) : [], content);
      } else if (from === "requires_approval") await withdraw(tx, row.id, actor);
      await tx.auditLog.create({ data: {
        shop: me.shop, actor, target: `product:${row.shopifyProductId}`, action: to === "requires_approval" || from === "requires_approval" ? "product.submitted" : "product.status_changed",
        detail: { title: row.title, from, to, ...(from === "requires_approval" ? { withdrawn: true } : {}) },
      } });
    });
    await writeStatusCopy(graphql, row.shopifyProductId, to).catch((e) => console.error(`[vendor-portal] status copy for product ${row.shopifyProductId} not written`, e));
    if (to === "requires_approval") await mailProductsWaiting(db, me.shop);
    const message = to === "requires_approval" ? tr("Sent to Setu Store for approval.") : to === "unlisted" ? tr("The product is now Unlisted: buyers can open it by its link, but it is not shown in the shop.") : from === "requires_approval" ? tr("Withdrawn. The product is a draft again.") : tr("The product is now a draft, and off sale.");
    return { ok: true, id: row.id, status: to, message };
  } catch (e) {
    if (e instanceof ProductError) return { ok: false, error: shopifySays(e) };
    throw e;
  }
}

/**
 * Delete, by the owner's rule: a product that was never approved is deleted
 * from Shopify and from here. One that was ever live is archived in Shopify
 * and hidden from the vendor; the team can restore it or delete it for good.
 */
export async function deleteMyProduct(db: PrismaClient, graphql: AdminGraphql, me: Me, id: string): Promise<SaveResult> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const actor = actorOf(me);
  try {
    const row = await mine(db, me, id);
    if (!row) return { ok: false, error: tr(GONE), notFound: true };
    if (row.status === "archived") return { ok: false, error: tr("This product was archived by Setu Store. Write to the team about it.") };
    const target = `product:${row.shopifyProductId ?? row.id}`;

    if (row.shopifyProductId !== null) {
      const s = await readSummary(graphql, me.shop, row.shopifyProductId);
      if (s && s.vendor !== me.vendor.vendorName) return { ok: false, error: tr(GONE), notFound: true };
      if (s && !row.everApproved) await deleteProduct(graphql, row.shopifyProductId);
      else if (s) {
        const now = await setShopifyStatus(graphql, row.shopifyProductId, "ARCHIVED");
        if (now !== "ARCHIVED") return { ok: false, error: tr("Shopify did not confirm the change. Nothing was deleted.") };
      }
    }

    if (!row.everApproved) {
      await db.$transaction([
        db.marketplaceProduct.delete({ where: { id: row.id } }),
        db.auditLog.create({ data: { shop: me.shop, actor, action: "product.deleted", target, detail: { title: row.title, status: row.status, where: "deleted by the vendor; it was never approved" } } }),
      ]);
      return { ok: true, id: row.id, status: "draft", message: tr("“{title}” was deleted.", { title: row.title }) };
    }
    await db.$transaction(async (tx) => {
      await withdraw(tx, row.id, actor);
      await tx.marketplaceProduct.update({ where: { id: row.id }, data: { status: "archived", shopifyStatus: "ARCHIVED", deletedAt: new Date(), deletedBy: me.user.email, version: { increment: 1 } } });
      await tx.auditLog.create({ data: { shop: me.shop, actor, action: "product.deleted", target, detail: { title: row.title, status: row.status, where: "deleted by the vendor; archived in Shopify because it was live before" } } });
    });
    await writeStatusCopy(graphql, row.shopifyProductId as bigint, "archived").catch(() => {});
    return { ok: true, id: row.id, status: "archived", message: tr("“{title}” was deleted. It is off sale and no longer in your list.", { title: row.title }) };
  } catch (e) {
    if (e instanceof ProductError) return { ok: false, error: shopifySays(e) };
    throw e;
  }
}

/** What the status buttons offer for a product, from the same rules the server enforces. */
export function movesFor(p: { status: MarketStatus; contentApproved: boolean; saved: boolean }) {
  if (!p.saved) return [] as { to: MoveTo; label: string }[];
  const out: { to: MoveTo; label: string }[] = [];
  if (p.status === "draft" || p.status === "disapproved") out.push({ to: "requires_approval", label: tr("Submit for approval") });
  if (p.status === "unlisted") out.push({ to: "requires_approval", label: tr("Ask to make Active") });
  if (vendorMove(p.status, "unlisted", { contentApproved: p.contentApproved }).ok) out.push({ to: "unlisted", label: tr("Make Unlisted") });
  if (p.status === "active" || p.status === "unlisted") out.push({ to: "draft", label: tr("Move to Draft") });
  if (p.status === "requires_approval") out.push({ to: "draft", label: tr("Withdraw") });
  return out;
}

