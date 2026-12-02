import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { handleUninstalled, verifyVendorWebhook } from "../lib/sync/webhooks.server";
import { applyInventoryWebhook, maybeRematch } from "../lib/sync/realtime.server";

/**
 * Webhooks from the VENDORS' stores (signed by the per-vendor sync apps, so
 * the portal's own webhook authentication doesn't apply here).
 *
 *  - inventory_levels/update: the real-time path - the mapped Setu Store
 *    variant follows within seconds (live vendors only).
 *  - products/update: the matcher gets a chance at new pairs, debounced.
 *  - app/uninstalled: tokens dropped at once.
 *
 * Shopify delivers at-least-once: each delivery id is written down first, and
 * a repeat finds its id taken and is acknowledged without acting twice.
 * Anything verified but unhandled is acknowledged, so Shopify doesn't retry.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const rawBody = await request.text();
  const verified = await verifyVendorWebhook(db, request.headers, rawBody);
  if (!verified.ok) return new Response(verified.reason, { status: verified.status });

  const deliveryId = request.headers.get("x-shopify-webhook-id");
  if (deliveryId) {
    try {
      await db.syncWebhookEvent.create({ data: { id: deliveryId, shop: verified.shop, vendorDomain: verified.vendorDomain, topic: verified.topic } });
    } catch {
      return new Response(); // seen before: acknowledged, not repeated
    }
  }

  if (verified.topic === "app/uninstalled") {
    await handleUninstalled(db, verified.appId);
  } else if (verified.topic === "inventory_levels/update") {
    const payload = JSON.parse(rawBody) as { inventory_item_id?: number | string };
    if (payload.inventory_item_id != null) {
      await applyInventoryWebhook(db, verified.appId, BigInt(payload.inventory_item_id));
    }
  } else if (verified.topic === "products/update") {
    await maybeRematch(db, verified.appId);
  }
  return new Response();
};
