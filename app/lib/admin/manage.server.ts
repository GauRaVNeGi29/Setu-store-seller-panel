import type { PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { deleteVendor, vendorFootprint, type Footprint } from "../vendors/delete.server";
import { isVendorStatus, setVendorStatus } from "../vendors/vendors.server";
import { vendorStatusLabel } from "./ui";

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
