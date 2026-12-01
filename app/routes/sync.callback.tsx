import type { LoaderFunctionArgs } from "react-router";
import { isRouteErrorResponse, useLoaderData, useRouteError } from "react-router";
import db from "../db.server";
import { completeInstall, type Fetcher } from "../lib/sync/oauth.server";
import { vendorAccessToken } from "../lib/sync/tokens.server";
import { ensureUninstallWebhook } from "../lib/sync/webhooks.server";
import { portalBaseUrl } from "../lib/portal/context.server";

/**
 * Where Shopify sends the vendor after they approve the install. On success
 * the vendor sees a short thank-you page; everything else happened already
 * (the token pair is stored, the uninstall webhook subscribed).
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const result = await completeInstall(db, new URL(request.url), fetch as unknown as Fetcher);
  if (!result.ok) {
    console.error(`[inventory-sync] install callback refused: ${result.reason}`);
    throw new Response(`The install could not be completed: ${result.reason}.`, { status: result.status });
  }

  // Make sure their store tells us if the app is ever removed. Not fatal if
  // it fails: the state shows on the team's Sync page and a reinstall retries it.
  const token = await vendorAccessToken(db, result.app, fetch as unknown as Fetcher);
  if (token.ok) {
    const hook = await ensureUninstallWebhook(fetch as unknown as Fetcher, result.app.vendorDomain, token.accessToken, portalBaseUrl(request));
    if (!hook.ok) {
      await db.vendorSyncApp.update({ where: { id: result.app.id }, data: { lastAuthError: hook.error } });
    }
  }

  return { vendorName: result.vendorName };
};

export default function SyncInstalled() {
  const { vendorName } = useLoaderData<typeof loader>();
  return (
    <main style={{ maxWidth: 480, margin: "15vh auto 0", padding: "0 20px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 22 }}>You&apos;re connected</h1>
      <p style={{ fontSize: 15, lineHeight: 1.6, color: "#444" }}>
        Thanks, {vendorName}! Your stock will now stay in step with Setu Store on its own &mdash; you never have to
        update quantities with us again. The connection can only <b>view</b> your products and stock levels, nothing
        else, and you can remove it any time under <b>Settings &rarr; Apps and sales channels</b> in your Shopify admin.
      </p>
      <p style={{ fontSize: 14, color: "#777" }}>You can close this page.</p>
    </main>
  );
}

/** Shows what was refused and why, instead of a bare status code. */
export function ErrorBoundary() {
  const error = useRouteError();
  const reason = isRouteErrorResponse(error) ? String(error.data) : "Something went wrong on our side.";
  return (
    <main style={{ maxWidth: 480, margin: "15vh auto 0", padding: "0 20px", fontFamily: "system-ui, sans-serif", textAlign: "center" }}>
      <h1 style={{ fontSize: 22 }}>The connection didn&apos;t go through</h1>
      <p style={{ fontSize: 15, lineHeight: 1.6, color: "#444" }}>{reason}</p>
      <p style={{ fontSize: 14, color: "#777" }}>
        Nothing was changed. Please open the install link again, or tell the Setu Store team what this page says.
      </p>
    </main>
  );
}
