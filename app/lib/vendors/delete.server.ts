import type { PrismaClient } from "@prisma/client";
import { mailAccountClosed } from "../mail/notify.server";
import type { AdminGraphql } from "../orders/sync.server";
import { removeListing } from "../storefront/listing.server";

/**
 * Deleting a vendor, done by the team in the Shopify app.
 *
 * Deleted, all at once and for good:
 *  - the vendor and its brand and business details, uploaded files
 *    (logo, banner, GST, IEC, AD code), commission history, reviews,
 *    business change requests;
 *  - every account of the vendor's people (owners and staff), with their
 *    sessions, password links and seller-terms acceptances;
 *  - the inventory sync set-up (the vendor's app credentials and tokens,
 *    product pairings, runs);
 *  - the mails about the vendor or to its people, sign-in attempts by its
 *    people, and the activity entries about them;
 *  - if the team chooses, the vendor's seller page on the store (its
 *    `marketplace_seller` entry and the logo and banner the app copied there).
 *
 * Kept, because they belong to Setu Store: the products and orders in
 * Shopify, the app's copy of those orders (it would come straight back from
 * Shopify anyway), and the collection of the vendor's products. One activity
 * entry records that the vendor was deleted, by whom, with no personal details.
 *
 * Self sign-ups waiting for approval are not linked to a vendor, so they are
 * not touched.
 */

export type Footprint = {
  people: number;
  activePeople: number;
  files: number;
  reviews: number;
  commissionRates: number;
  changeRequests: number;
  productPairs: number;
  syncApp: boolean;
  mails: number;
  storePage: boolean;
  orderLines: number;
};

/** What deleting the vendor would remove, for the team to see before they confirm. */
export async function vendorFootprint(db: PrismaClient, shop: string, vendorId: string): Promise<(Footprint & { brand: string; vendorName: string }) | null> {
  const v = await db.vendor.findFirst({
    where: { id: vendorId, shop },
    select: {
      displayName: true, vendorName: true, storeEntryHandle: true,
      users: { select: { email: true, status: true } },
      syncApp: { select: { id: true } },
      _count: { select: { files: true, reviews: true, commissions: true, changeRequests: true, variantMappings: true } },
    },
  });
  if (!v) return null;
  const emails = v.users.map((u) => u.email);
  const [mails, orderLines] = await Promise.all([
    db.mailMessage.count({ where: { shop, OR: [{ vendorId }, ...(emails.length ? [{ toEmail: { in: emails } }] : [])] } }),
    db.vendorOrderLine.count({ where: { shop, vendorName: v.vendorName } }),
  ]);
  return {
    brand: v.displayName || v.vendorName, vendorName: v.vendorName,
    people: v.users.length, activePeople: v.users.filter((u) => u.status === "active" || u.status === "invited").length,
    files: v._count.files, reviews: v._count.reviews, commissionRates: v._count.commissions, changeRequests: v._count.changeRequests,
    productPairs: v._count.variantMappings, syncApp: !!v.syncApp, mails, storePage: !!v.storeEntryHandle, orderLines,
  };
}

export type DeleteInput = {
  /** The brand name as the team typed it to confirm. */
  confirm: string;
  /** Also take the seller page off the store. */
  removeStorePage: boolean;
  /** Mail the people who could sign in that the account was closed. */
  tellPeople: boolean;
};

export type DeleteResult =
  | { ok: true; brand: string; people: number; storePage: "removed" | "none" | "kept_webkul" | "not_asked"; images: number; mailed: number }
  | { ok: false; error: string };

export async function deleteVendor(
  db: PrismaClient, graphql: AdminGraphql | null, shop: string, vendorId: string, input: DeleteInput, actor: string,
): Promise<DeleteResult> {
  const vendor = await db.vendor.findFirst({
    where: { id: vendorId, shop },
    include: { users: { select: { id: true, email: true, name: true, status: true } }, files: { select: { shopifyFileId: true } }, syncApp: { select: { vendorDomain: true } } },
  });
  if (!vendor) return { ok: false, error: "This vendor no longer exists. It may have been deleted already." };
  const brand = vendor.displayName || vendor.vendorName;
  const typed = input.confirm.trim();
  if (typed !== brand.trim() && typed !== vendor.vendorName.trim()) {
    return { ok: false, error: `To delete, type the vendor's name exactly as shown: ${brand}` };
  }

  // The store first: if that fails, nothing in the app is deleted yet, so the team can try again.
  let storePage: "removed" | "none" | "kept_webkul" | "not_asked" = "not_asked";
  let images = 0;
  if (input.removeStorePage) {
    if (!graphql) return { ok: false, error: "The app couldn't reach the store to remove the seller page. Nothing was deleted." };
    const r = await removeListing(graphql, vendor, vendor.files.map((f) => f.shopifyFileId ?? ""));
    if (!r.ok) return { ok: false, error: `The seller page couldn't be removed from the store, so nothing was deleted. ${r.error}` };
    storePage = r.entry;
    images = r.images;
  }

  const people = vendor.users;
  const emails = people.map((u) => u.email);
  const userIds = people.map((u) => u.id);
  // Only people who could sign in hear that the account was closed.
  const reachable = people.filter((u) => u.status === "active" || u.status === "invited").map((u) => ({ email: u.email, name: u.name }));

  await db.$transaction([
    // Not tied to the vendor in the database, so removed by hand.
    db.mailMessage.deleteMany({ where: { shop, OR: [{ vendorId: vendor.id }, ...(emails.length ? [{ toEmail: { in: emails } }] : [])] } }),
    ...(emails.length ? [db.loginAttempt.deleteMany({ where: { shop, email: { in: emails } } })] : []),
    db.auditLog.deleteMany({
      where: {
        shop,
        OR: [
          { target: `vendor:${vendor.id}` },
          ...(userIds.length ? [{ target: { in: userIds.map((id) => `user:${id}`) } }] : []),
          ...(emails.length ? [{ actor: { in: emails.map((e) => `portal:${e}`) } }] : []),
        ],
      },
    }),
    ...(vendor.syncApp ? [db.syncWebhookEvent.deleteMany({ where: { shop, vendorDomain: vendor.syncApp.vendorDomain } })] : []),
    // Everything else hangs off the vendor and goes with it: people (and their
    // sessions, password links, terms acceptances, team-view links), files,
    // commission, reviews, change requests, the sync app and its pairings and runs.
    db.vendor.delete({ where: { id: vendor.id } }),
    db.auditLog.create({
      data: {
        shop, actor, action: "vendor.deleted", target: `vendor:${vendor.id}`,
        detail: { vendorName: vendor.vendorName, brand, people: people.length, storePage },
      },
    }),
  ]);

  let mailed = 0;
  if (input.tellPeople && reachable.length) {
    await mailAccountClosed(db, shop, brand, reachable);
    mailed = reachable.length;
  }
  return { ok: true, brand, people: people.length, storePage, images, mailed };
}
