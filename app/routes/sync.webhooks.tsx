import { randomUUID } from "node:crypto";
import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { takeNotice } from "../lib/sync/notices.server";
import { handleUninstalled, verifyVendorWebhook } from "../lib/sync/webhooks.server";

/**
 * Webhooks from the VENDORS' stores (signed by the per-vendor sync apps, so
 * the portal's own webhook authentication doesn't apply here).
 *
 *  - inventory_levels/update: the real-time path - the mapped Setu Store
 *    variant follows within seconds (live vendors only).
 *  - products/update: the matcher gets a chance at new pairs, debounced.
 *  - app/uninstalled: tokens dropped at once.
 *
 * Shopify waits five seconds for an answer. A notice is written down and
 * answered; the work comes after (lib/sync/notices.server.ts).
 * Shopify delivers at-least-once: a repeat finds its delivery id taken and is
 * acknowledged without acting twice. Anything verified but unhandled is
 * acknowledged, so Shopify doesn't retry.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const rawBody = await request.text();
  const verified = await verifyVendorWebhook(db, request.headers, rawBody);
  if (!verified.ok) return new Response(verified.reason, { status: verified.status });

  const { appId, shop, vendorDomain, topic } = verified;
  // Dropping the tokens is one quick step, and must not wait behind anything.
  if (topic === "app/uninstalled") { await handleUninstalled(db, appId); return new Response(); }

  let itemId: bigint | null = null;
  if (topic === "inventory_levels/update") {
    const payload = JSON.parse(rawBody) as { inventory_item_id?: number | string };
    if (payload.inventory_item_id == null) return new Response();
    itemId = BigInt(payload.inventory_item_id);
  } else if (topic !== "products/update") return new Response();
  await takeNotice(db, { id: request.headers.get("x-shopify-webhook-id") ?? randomUUID(), shop, vendorDomain, topic, appId, itemId });
  return new Response();
};
