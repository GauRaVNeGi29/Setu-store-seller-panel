import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { allowedShops } from "../../lib/guard.server";

/**
 * The app's bare address ("/"). Nobody needs a page here, so it only sends
 * people on:
 *  - Shopify admin opening the app (it adds ?shop=…): into the app, keeping
 *    what admin sent.
 *  - The admin frame landing here without those details (it happens now and
 *    then, e.g. while the dev server restarts or the tunnel changes): Shopify
 *    admin is asked to open the app again, properly. The Shopify library's
 *    /auth/exit-iframe page does that with App Bridge. Before, this showed the
 *    template's "Setu Store Vendor Portal" page with a shop-domain box.
 *  - Anyone else (a vendor typing the address): the sellers' sign-in page.
 * The team signs in through Shopify admin; the shop-domain form is still at
 * /auth/login for the rare case it's needed.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) throw redirect(`/app?${url.searchParams.toString()}`);
  if (insideShopifyAdmin(request)) {
    const shop = theStore();
    if (!shop || !process.env.SHOPIFY_API_KEY) throw redirect("/app");
    const appInAdmin = `https://admin.shopify.com/store/${shop.replace(/\.myshopify\.com$/, "")}/apps/${process.env.SHOPIFY_API_KEY}`;
    throw redirect(`/auth/exit-iframe?${new URLSearchParams({ shop, exitIframe: appInAdmin })}`);
  }
  throw redirect("/portal/login");
};

/** The one store this app runs on: the portal's store, or the only allowed one. */
function theStore(): string | null {
  const portal = (process.env.PORTAL_SHOP ?? "").trim().toLowerCase();
  const allowed = allowedShops();
  if (portal && allowed.includes(portal)) return portal;
  return allowed.length === 1 ? allowed[0] : null;
}

/** The page is being loaded in a frame inside Shopify admin. */
function insideShopifyAdmin(request: Request): boolean {
  if (request.headers.get("sec-fetch-dest") === "iframe") return true;
  const params = new URL(request.url).searchParams;
  if (params.get("embedded") === "1" || params.get("host")) return true;
  try {
    const from = new URL(request.headers.get("referer") ?? "");
    return from.hostname === "admin.shopify.com" || from.hostname.endsWith(".myshopify.com");
  } catch {
    return false;
  }
}
