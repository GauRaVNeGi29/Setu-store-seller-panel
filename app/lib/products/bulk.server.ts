import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { canEdit } from "../vendors/team.server";
import type { AdminGraphql } from "../orders/sync.server";
import { blankForm, formFromContent } from "./form";
import type { MarketStatus, ProductContent } from "./rules";
import { deleteMyProduct, loadMyProduct, moveMyProduct, productTypesOf, saveMyProduct, type Me, type MoveTo, type SaveIntent, type SaveResult } from "./vendor.server";

/**
 * Many products in one go, from the seller's product list: change the status
 * of the ticked products, delete them, edit their names, prices and stock in
 * a grid, or add several new products at once.
 *
 * Nothing here has rules of its own. Every product goes through the same
 * functions as the product page (`moveMyProduct`, `deleteMyProduct`,
 * `saveMyProduct`), one product at a time, so ownership, edit access, the
 * approval rules and the order of writes are exactly those. A product that
 * can't be done is left as it is and named with the reason; the others go on.
 */

export const BULK_MAX = 50, ADD_ROWS_MAX = 30, SIDE_BY_SIDE = 3;
const DENIED = "You have view access, so you can't change products. Ask your account owner for edit access.";

/** The ids as posted: text only, each once, no more than the limit. */
export const cleanIds = (raw: unknown[]): string[] => [...new Set(raw.filter((v): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(v)))].slice(0, BULK_MAX);

async function each<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  for (let at = 0; at < items.length; at += SIDE_BY_SIDE) {
    await Promise.all(items.slice(at, at + SIDE_BY_SIDE).map(async (item, i) => { out[at + i] = await work(item); }));
  }
  return out;
}

export type BulkResult = { done: number; left: { title: string; reason: string }[] };
const titlesOf = async (db: PrismaClient, me: Me, ids: string[]) =>
  new Map((await db.marketplaceProduct.findMany({ where: { shop: me.shop, vendorId: me.vendor.id, id: { in: ids } }, select: { id: true, title: true } })).map((p) => [p.id, p.title]));

async function onEach(db: PrismaClient, me: Me, ids: string[], work: (id: string) => Promise<SaveResult>): Promise<BulkResult> {
  if (!canEdit(me)) return { done: 0, left: [{ title: "", reason: DENIED }] };
  const titles = await titlesOf(db, me, ids);
  const results = await each(ids, async (id) => work(id).catch((): SaveResult => ({ ok: false, error: "Something went wrong with this product. It was left as it is." })));
  const left = results.flatMap((r, i) => (r.ok ? [] : [{ title: titles.get(ids[i]) ?? "A product that is no longer in your list", reason: r.error }]));
  return { done: results.filter((r) => r.ok).length, left };
}

/** The same status change on every ticked product. One that the change does not fit (an archived product, say) is left, with the reason. */
export const bulkMove = (db: PrismaClient, graphql: AdminGraphql, me: Me, ids: string[], to: MoveTo) => onEach(db, me, ids, (id) => moveMyProduct(db, graphql, me, id, to));
/** Deletes every ticked product, by the product page's rule: never approved → gone; ever live → archived and out of the seller's list. */
export const bulkDelete = (db: PrismaClient, graphql: AdminGraphql, me: Me, ids: string[]) => onEach(db, me, ids, (id) => deleteMyProduct(db, graphql, me, id));

// --------------------------------------------------------------------------
// Edit selected: names, prices, MSRP and stock in one grid
// --------------------------------------------------------------------------

export type GridVariant = { id: string; name: string; sku: string; price: string; compareAtPrice: string; quantity: string };
export type GridProduct = { id: string; version: number; title: string; status: MarketStatus; tracked: boolean; locked: string | null; variants: GridVariant[] };

/**
 * The ticked products as the grid shows them, read from the store now. Only
 * the seller's own are found. The grid holds the four things a seller may
 * change without approval (name, price, MSRP, stock), so saving it never
 * takes a live product off sale.
 */
export async function loadGrid(db: PrismaClient, graphql: AdminGraphql, me: Me, ids: string[]): Promise<GridProduct[]> {
  const rows = await each(ids, async (id): Promise<GridProduct | null> => {
    try {
      const p = await loadMyProduct(db, graphql, me, id);
      const locked = !p.saved ? "Not saved to the store yet. Open the product to finish it."
        : p.notSaved ? "Its last save did not reach the store. Open the product to save it again."
        : !p.canEdit ? (p.status === "archived" ? "Archived products can't be edited." : DENIED) : null;
      return {
        id: p.id, version: p.version, title: p.form.title, status: p.status, tracked: p.form.tracked, locked,
        variants: p.form.variants.filter((v) => v.id).map((v) => ({ id: v.id as string, name: v.options.join(" / "), sku: v.sku, price: v.price, compareAtPrice: v.compareAtPrice, quantity: v.quantity })),
      };
    } catch {
      return null; // not this seller's, deleted meanwhile, or the store gave no answer for it
    }
  });
  return rows.filter((r): r is GridProduct => r !== null);
}

export type GridSaved = { id: string; title: string; ok: boolean; unchanged?: boolean; message: string };

/** What the grid posted for one product. Field names: `id`, then `title.<id>`, `v.<id>` (variant ids), `price.<variant>`, `mrp.<variant>`, `qty.<variant>`. */
function gridRow(form: FormData, id: string) {
  const variants = form.getAll(`v.${id}`).filter((v): v is string => typeof v === "string").slice(0, 200);
  const text = (name: string, max: number) => { const v = form.get(name); return typeof v === "string" ? v.trim().slice(0, max) : null; };
  return {
    version: Number(form.get(`version.${id}`)), title: text(`title.${id}`, 600),
    variants: new Map(variants.map((v) => [v, { price: text(`price.${v}`, 30), compareAtPrice: text(`mrp.${v}`, 30), quantity: text(`qty.${v}`, 30) }])),
  };
}

/**
 * Saves the grid, product by product, through the product page's own save.
 * A Draft or Disapproved product stays what it is; any other is saved the
 * way "Save & Submit" does, which for these four fields means: applied at
 * once, and a live product stays live.
 */
export async function saveGrid(db: PrismaClient, graphql: AdminGraphql, me: Me, form: FormData): Promise<GridSaved[]> {
  const ids = cleanIds(form.getAll("id"));
  if (!canEdit(me)) return [{ id: "", title: "", ok: false, message: DENIED }];
  const rows = await db.marketplaceProduct.findMany({ where: { shop: me.shop, vendorId: me.vendor.id, deletedAt: null, id: { in: ids } }, select: { id: true, title: true, status: true } });
  const known = new Map(rows.map((r) => [r.id, r]));
  return each(ids.filter((id) => known.has(id)), async (id): Promise<GridSaved> => {
    const row = known.get(id)!, posted = gridRow(form, id);
    // Nothing was posted for it (its line was locked on the page): it is left alone.
    if (posted.title === null && [...posted.variants.values()].every((v) => v.price === null && v.compareAtPrice === null && v.quantity === null)) {
      return { id, title: row.title, ok: true, unchanged: true, message: "No change" };
    }
    const intent: SaveIntent = row.status === "draft" || row.status === "disapproved" ? "draft" : "submit";
    let r: SaveResult;
    try {
      r = await saveMyProduct(db, graphql, me, {
        id, version: posted.version, intent,
        // Laid over the product as the store has it now: only the grid's four fields can differ.
        form: (before: ProductContent | null) => {
          if (!before) return null;
          const f = formFromContent(before, before.descriptionHtml);
          if (posted.title !== null) f.title = posted.title;
          for (const v of f.variants) {
            const typed = v.id ? posted.variants.get(v.id) : undefined;
            if (!typed) continue;
            if (typed.price !== null) v.price = typed.price;
            if (typed.compareAtPrice !== null) v.compareAtPrice = typed.compareAtPrice;
            if (typed.quantity !== null && f.tracked) v.quantity = typed.quantity;
          }
          return f;
        },
      });
    } catch {
      r = { ok: false, error: "Something went wrong with this product. It was not saved." };
    }
    if (r.ok) return { id, title: posted.title || row.title, ok: true, unchanged: r.unchanged, message: r.unchanged ? "No change" : "Saved" };
    const details = Object.values(r.errors ?? {}).slice(0, 3);
    return { id, title: row.title, ok: false, message: details.length ? details.join(" ") : r.error };
  });
}

// --------------------------------------------------------------------------
// Add several: a few lines, one new product each
// --------------------------------------------------------------------------

/** A token per line, made when the page opens: it is the new product's id, so a page sent twice makes each product once. */
export const addTokens = () => Array.from({ length: ADD_ROWS_MAX }, () => randomBytes(16).toString("hex"));
export const addSeveralLists = async (db: PrismaClient, shop: string) => ({ productTypes: await productTypesOf(db, shop) });

export type AddedRow = { n: number; ok: boolean; id?: string; title: string; message: string };

/**
 * Makes one simple product (no options) from each filled-in line, through
 * the product page's save: "draft" keeps them as drafts, "submit" sends them
 * for approval. Lines left empty are skipped. A line that can't be saved is
 * reported with the reason and makes nothing.
 */
export async function addSeveral(db: PrismaClient, graphql: AdminGraphql, me: Me, form: FormData, intent: SaveIntent): Promise<AddedRow[]> {
  if (!canEdit(me)) return [{ n: 0, ok: false, title: "", message: DENIED }];
  const text = (name: string, max: number) => { const v = form.get(name); return typeof v === "string" ? v.trim().slice(0, max) : ""; };
  const lines = Array.from({ length: ADD_ROWS_MAX }, (_, n) => ({
    n, token: text(`token.${n}`, 32), title: text(`title.${n}`, 600), productType: text(`type.${n}`, 300),
    sku: text(`sku.${n}`, 300), price: text(`price.${n}`, 30), compareAtPrice: text(`mrp.${n}`, 30), quantity: text(`qty.${n}`, 30),
  })).filter((l) => l.title || l.sku || l.price || l.compareAtPrice || l.quantity);
  return each(lines, async (l): Promise<AddedRow> => {
    if (!/^[0-9a-f]{32}$/.test(l.token)) return { n: l.n, ok: false, title: l.title, message: "This line did not arrive whole. Reload the page and try again." };
    const blank = blankForm();
    const product = { ...blank, title: l.title, productType: l.productType, variants: [{ ...blank.variants[0], sku: l.sku, price: l.price, compareAtPrice: l.compareAtPrice, quantity: l.quantity || "0" }] };
    let r: SaveResult;
    try {
      r = await saveMyProduct(db, graphql, me, { id: null, token: l.token, intent, form: product });
    } catch {
      r = { ok: false, error: "Something went wrong with this line. Nothing was made from it." };
    }
    if (r.ok) return { n: l.n, ok: true, id: r.id, title: l.title, message: r.message };
    const details = Object.values(r.errors ?? {}).slice(0, 3);
    return { n: l.n, ok: false, title: l.title, message: details.length ? details.join(" ") : r.error };
  });
}
