import type { PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { deleteVendor, vendorFootprint, type Footprint } from "../vendors/delete.server";
import { isVendorStatus, setVendorStatus } from "../vendors/vendors.server";
import { plural, vendorStatusLabel } from "./ui";
import { readIds, runEach, type BulkResult } from "./bulk.server";
import { updateStoreListing } from "../storefront/update.server";

/**
 * The status and delete controls, shared by the Vendors list and a vendor's
 * own page. Each page's action passes its form here first; null means the
 * form wasn't one of these.
 */

export type ManageResult = {
  intent: "vendor_status" | "vendor_footprint" | "vendor_delete";
  vendorId: string;
  ok: boolean;
  message?: string;
  error?: string;
  footprint?: Footprint & { brand: string; vendorName: string };
  deleted?: boolean;
};

export async function manageVendorAction(
  db: PrismaClient, graphql: AdminGraphql | null, shop: string, form: FormData, actor: string,
): Promise<ManageResult | null> {
  const f = (k: string) => String(form.get(k) ?? "");
  const intent = f("intent");
  const vendorId = f("vendorId");
  if (intent !== "vendor_status" && intent !== "vendor_footprint" && intent !== "vendor_delete") return null;
  if (!vendorId) return { intent, vendorId, ok: false, error: "Vendor missing" };

  if (intent === "vendor_status") {
    const status = f("status");
    if (!isVendorStatus(status)) return { intent, vendorId, ok: false, error: "Choose Active, Needs approval or Paused." };
    const r = await setVendorStatus(db, shop, vendorId, status, actor);
    return r.ok ? { intent, vendorId, ok: true, message: `Status set to ${vendorStatusLabel(status)}` } : { intent, vendorId, ok: false, error: r.error };
  }
  if (intent === "vendor_footprint") {
    const footprint = await vendorFootprint(db, shop, vendorId);
    return footprint ? { intent, vendorId, ok: true, footprint } : { intent, vendorId, ok: false, error: "This vendor no longer exists." };
  }
  const r = await deleteVendor(db, graphql, shop, vendorId, {
    confirm: f("confirm"), removeStorePage: f("removeStorePage") === "on", tellPeople: f("tellPeople") === "on",
  }, actor);
  if (!r.ok) return { intent, vendorId, ok: false, error: r.error };
  const kept = r.storePage === "kept_webkul" ? " The seller page on the store was kept because the Webkul app still uses it." : "";
  return { intent, vendorId, ok: true, deleted: true, message: `${r.brand} deleted.${kept}` };
}

/** What to type to delete several vendors at once: "delete 3 vendors". */
export const bulkDeletePhrase = (n: number) => `delete ${n} ${n === 1 ? "vendor" : "vendors"}`;

/**
 * The same controls for several selected vendors (Vendors list): set one
 * status for all, update their store listings, or delete them. Each vendor goes
 * through the single-vendor function, so the same checks and mails happen.
 * Null when the form isn't one of these.
 */
export async function bulkVendorAction(
  db: PrismaClient, graphql: AdminGraphql | null, shop: string, form: FormData, actor: string,
): Promise<BulkResult | null> {
  const intent = String(form.get("intent") ?? "");
  if (intent !== "vendors_status" && intent !== "vendors_listing" && intent !== "vendors_delete") return null;
  const ids = readIds(form);
  const rows = await db.vendor.findMany({ where: { shop, id: { in: ids } }, select: { id: true, displayName: true, vendorName: true } });
  const brand = new Map(rows.map((v) => [v.id, v.displayName || v.vendorName]));
  const label = (id: string) => brand.get(id) ?? "A vendor that no longer exists";
  const n = (k: number) => plural(k, "vendor");

  if (intent === "vendors_status") {
    const status = String(form.get("status") ?? "");
    if (!isVendorStatus(status)) return { ok: false, error: "Choose Active, Needs approval or Paused.", done: 0, failed: 0 };
    return runEach(ids, (id) => setVendorStatus(db, shop, id, status, actor), (k) => `${n(k)} set to ${vendorStatusLabel(status)}`, label);
  }
  if (intent === "vendors_listing") {
    return runEach(ids, async (id) => {
      if (!brand.has(id)) return { ok: false, error: "no longer exists" };
      const r = await updateStoreListing(db, shop, id);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }, (k) => `Store listings updated for ${n(k)}`, label);
  }
  // Delete: the whole selection is confirmed at once by typing "delete N vendors".
  const typed = String(form.get("confirm") ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!ids.length) return { ok: false, error: "Select at least one first.", done: 0, failed: 0 };
  if (typed !== bulkDeletePhrase(ids.length)) {
    return { ok: false, error: `To delete, type “${bulkDeletePhrase(ids.length)}” exactly.`, done: 0, failed: 0 };
  }
  const opts = { removeStorePage: form.get("removeStorePage") === "on", tellPeople: form.get("tellPeople") === "on" };
  return runEach(ids, async (id) => {
    if (!brand.has(id)) return { ok: false, error: "no longer exists" };
    return deleteVendor(db, graphql, shop, id, { ...opts, confirm: label(id) }, actor);
  }, (k) => `${n(k)} deleted`, label);
}
