/**
 * POST /jobs/catalogue – nightly safety net for the recommendations, called by
 * the host's scheduler with `Authorization: Bearer <SYNC_JOB_SECRET>`. Re-reads the whole
 * catalogue for every allowed shop, which corrects anything a missed webhook
 * left behind and refreshes the price bands.
 *
 * Answers at once and does the work in the background: a large catalogue
 * takes minutes.
 */
import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { fullSync } from "../lib/discovery/catalogue/sync.server";
import { allowedShops } from "../lib/guard.server";
import { refuseJob } from "../lib/jobs.server";
import { markCatalogueStale } from "../lib/discovery/reco/catalogue.server";
import { unauthenticated } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const refused = refuseJob(request);
  if (refused) return refused;

  const shops = allowedShops();
  for (const shop of shops) {
    void (async () => {
      try {
        const { admin } = await unauthenticated.admin(shop);
        const result = await fullSync(db, admin.graphql, shop);
        markCatalogueStale(shop);
        console.log(`[discovery] catalogue sync for ${shop}: ${result.products} products, ${result.removed} removed`);
      } catch (e) {
        console.error(`[discovery] catalogue sync failed for ${shop}:`, (e as Error).message);
      }
    })();
  }
  return new Response(JSON.stringify({ ok: true, started: shops }), { status: 202, headers: { "Content-Type": "application/json" } });
};
