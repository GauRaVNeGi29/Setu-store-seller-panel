import { isRouteErrorResponse, redirect, useRouteError, type LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { beginInstall } from "../lib/sync/oauth.server";
import { portalBaseUrl } from "../lib/portal/context.server";

/**
 * Start of the inventory sync install on a VENDOR'S store. The app's URL in
 * the Dev Dashboard points here; Shopify opens it with ?shop=<their store>
 * when the vendor follows the install link. We answer with the redirect to
 * their store's authorize page. Only stores the team has configured a sync
 * app for get past this point.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const shop = url.searchParams.get("shop") ?? "";
  const to = await beginInstall(db, shop, portalBaseUrl(request));
  if (!to) {
    console.error(`[inventory-sync] install refused: no sync app configured for ${shop || "(no shop given)"}`);
    throw new Response("Setu Store inventory sync isn't set up for this store.", { status: 404 });
  }
  return redirect(to);
};

/** Shows what was refused and why, instead of a bare status code. */
export function ErrorBoundary() {
  const error = useRouteError();
  const reason = isRouteErrorResponse(error) ? String(error.data) : "Something went wrong on our side.";
  return (
    <main style={{ maxWidth: 480, margin: "15vh auto 0", padding: "0 20px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 22 }}>The connection didn&apos;t start</h1>
      <p style={{ fontSize: 15, lineHeight: 1.6, color: "#444" }}>{reason}</p>
      <p style={{ fontSize: 14, color: "#777" }}>Please tell the Setu Store team what this page says.</p>
    </main>
  );
}
