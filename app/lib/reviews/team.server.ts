import type { PrismaClient } from "@prisma/client";
import { updateStoreListing } from "../storefront/update.server";
import { setReviewHidden } from "./reviews.server";
import { runEach, type BulkResult } from "../admin/bulk.server";

/**
 * The team hides a review or shows it again, from the Reviews page or from a
 * vendor's page. The rating on the seller's store listing follows.
 */
export async function changeReviewVisibility(
  db: PrismaClient, shop: string, vendorId: string, reviewId: string, hide: boolean, actor: string, reason?: string | null,
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const r = await setReviewHidden(db, shop, vendorId, reviewId, hide, actor, reason);
  if (!r.ok) return r;
  const listing = await updateStoreListing(db, shop, vendorId);
  const message = hide ? "Review hidden – no longer counted in the rating" : "Review shown again";
  return listing.ok ? { ok: true, message } : { ok: true, message, error: `The rating on the store listing didn't update: ${listing.error}` };
}

/**
 * Hide or show several reviews at once (Reviews page, selected rows). Each
 * review goes through the same check as one; each affected seller's rating on
 * the store is then updated once.
 */
export async function changeReviewsVisibility(
  db: PrismaClient, shop: string, reviewIds: string[], hide: boolean, actor: string, reason?: string | null,
): Promise<BulkResult> {
  const rows = await db.vendorReview.findMany({ where: { shop, id: { in: reviewIds } }, select: { id: true, vendorId: true, authorName: true, orderName: true } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const touched = new Set<string>();
  const result = await runEach(reviewIds, async (id) => {
    const r = byId.get(id);
    if (!r) return { ok: false, error: "no longer exists" };
    const done = await setReviewHidden(db, shop, r.vendorId, id, hide, actor, reason);
    if (done.ok) touched.add(r.vendorId);
    return done;
  }, (n) => `${n} ${n === 1 ? "review" : "reviews"} ${hide ? "hidden" : "shown again"}`, (id) => {
    const r = byId.get(id);
    return r ? `${r.authorName}'s review (order ${r.orderName})` : "A review";
  });
  const notUpdated: string[] = [];
  for (const vendorId of touched) {
    const listing = await updateStoreListing(db, shop, vendorId);
    if (!listing.ok) notUpdated.push(listing.error ?? "not updated");
  }
  if (!notUpdated.length) return result;
  const note = `The rating on ${notUpdated.length === 1 ? "a store listing" : `${notUpdated.length} store listings`} didn't update: ${notUpdated[0]}`;
  return { ...result, error: result.error ? `${result.error}. ${note}` : note };
}
