/**
 * Shopify's privacy webhooks. The app stores browsing behaviour against a
 * Shopify customer id once a visitor has been seen logged in, so:
 *
 *  customers/data_request – record what we hold so the team can answer
 *  customers/redact       – erase every visitor linked to that customer
 *  shop/redact            – erase everything for the shop
 */
import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { toId } from "../lib/discovery/ingest/schema";
import { deleteCustomer, deleteShop, logDataRequest } from "../lib/discovery/privacy.server";
import { authenticate } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { topic, shop, payload } = await authenticate.webhook(request);
  const kind = String(topic).toLowerCase().replace(/_/g, "/"); // CUSTOMERS_REDACT → customers/redact
  const customerId = toId((payload as { customer?: { id?: unknown } } | null)?.customer?.id);

  if (kind === "customers/data/request" || kind === "customers/data_request") {
    if (customerId) await logDataRequest(db, shop, customerId);
  } else if (kind === "customers/redact") {
    if (customerId) await deleteCustomer(db, shop, customerId, "customers/redact");
  } else if (kind === "shop/redact") {
    await deleteShop(db, shop, "shop/redact");
  }
  console.log(`[discovery] handled ${topic} for ${shop}`);
  return new Response();
};
