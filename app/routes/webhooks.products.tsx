import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { isAllowedShop } from "../lib/guard.server";
import type { AdminGraphql } from "../lib/orders/sync.server";
import { removeFromIndex } from "../lib/products/index.server";
import { enqueueProduct } from "../lib/products/queue.server";

/**
 * products/create, products/update, products/delete
 *
 * authenticate.webhook verifies Shopify's HMAC signature (bad signatures get 401).
 * The payload only tells us WHICH product changed; the product is re-read from
 * the Admin API so the index always matches Shopify. Products of vendors that
 * aren't on the portal are read and then left out.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, admin } = await authenticate.webhook(request);
  if (!isAllowedShop(shop)) return new Response(); // ignore, never store

  const id = (payload as { id?: number | string }).id;
  if (id === undefined || id === null || !/^\d+$/.test(String(id))) return new Response();
  const actor = `webhook:${topic.toLowerCase().replace("_", "/")}`;

  if (topic === "PRODUCTS_DELETE") {
    await removeFromIndex(db, shop, BigInt(id), actor);
    return new Response();
  }
  if (!admin) return new Response(); // app uninstalled
  enqueueProduct(db, admin.graphql as unknown as AdminGraphql, shop, BigInt(id), actor);
  return new Response();
};
