import { redirect } from "react-router";
import db from "../../db.server";
import { isAllowedShop } from "../guard.server";
import { owesAcceptance } from "../terms/terms.server";
import { getIdentity, readSessionToken, type PortalIdentity } from "./auth.server";
import { ensureTexts } from "../i18n/texts.server";

/**
 * The portal serves one Shopify store, named by PORTAL_SHOP. It must also be
 * in ALLOWED_SHOPS, so during development the portal can only ever show the
 * dev store's data.
 */
export function portalShop(env: Record<string, string | undefined> = process.env): string {
  const shop = (env.PORTAL_SHOP ?? "").trim().toLowerCase();
  if (!shop || !isAllowedShop(shop, env)) {
    throw new Response("Vendor portal is not configured.", { status: 503 });
  }
  return shop;
}

/**
 * The portal's shop, with the team's own wording for the panel's texts
 * (Language / Translations) loaded for this request. Every portal loader and
 * action starts with this, directly or through requireVendor/requireUser, so
 * the messages it produces use the current wording.
 */
export async function portalTexts(): Promise<string> {
  const shop = portalShop();
  await ensureTexts(db, shop);
  return shop;
}

export type ActiveVendor = PortalIdentity & { shop: string; vendor: NonNullable<PortalIdentity["vendor"]> };

/**
 * Every page with order data starts here. Signed out → login.
 * Signed in but not yet approved → "under review" page, never order data.
 * Seller terms published that this person hasn't accepted → the accept page.
 */
export async function requireVendor(request: Request): Promise<ActiveVendor> {
  const shop = await portalTexts();
  const identity = await getIdentity(db, shop, readSessionToken(request));
  if (!identity) throw redirect("/portal/login");
  if (identity.user.status !== "active" || !identity.vendor) throw redirect("/portal/pending");
  // A Setu Store team view is read-only: nothing that changes data runs, whatever the page.
  if (identity.teamViewer && request.method !== "GET" && request.method !== "HEAD") {
    throw new Response("This is a read-only team view of the vendor portal. Nothing can be changed from it.", { status: 403 });
  }
  // The team's read-only view looks at a seller's portal; it isn't the seller and accepts nothing.
  if (!identity.teamViewer && (await owesAcceptance(db, shop, identity.user.termsVersion))) throw redirect("/portal/terms/accept");
  return { ...identity, shop, vendor: identity.vendor };
}

/** Any signed-in person, approved or not (used by the "under review" page). */
export async function requireUser(request: Request): Promise<PortalIdentity & { shop: string }> {
  const shop = await portalTexts();
  const identity = await getIdentity(db, shop, readSessionToken(request));
  if (!identity) throw redirect("/portal/login");
  return { ...identity, shop };
}

/** The public address of the portal, for links in emails. */
export function portalBaseUrl(request: Request, env: Record<string, string | undefined> = process.env): string {
  const configured = (env.PORTAL_URL || env.SHOPIFY_APP_URL || "").replace(/\/+$/, "");
  if (configured) return configured;
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}
