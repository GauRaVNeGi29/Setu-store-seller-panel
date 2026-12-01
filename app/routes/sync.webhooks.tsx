import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { handleUninstalled, verifyVendorWebhook } from "../lib/sync/webhooks.server";

/**
 * Webhooks from the VENDORS' stores (signed by the per-vendor sync apps, so
 * the portal's own webhook authentication doesn't apply here). Today only
 * app/uninstalled matters; later stages add inventory and product topics.
 * Anything verified but unhandled is acknowledged, so Shopify doesn't retry.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const rawBody = await request.text();
  const verified = await verifyVendorWebhook(db, request.headers, rawBody);
  if (!verified.ok) return new Response(verified.reason, { status: verified.status });

  if (verified.topic === "app/uninstalled") {
    await handleUninstalled(db, verified.appId);
  }
  return new Response();
};
