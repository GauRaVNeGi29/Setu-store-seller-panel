import { randomUUID } from "node:crypto";
import type { AdminGraphql } from "../orders/sync.server";
import { shopAdmin } from "../shopify-admin.server";
import type { SetuWriter } from "./reconcile.server";

/**
 * The one place the inventory sync writes to Setu Store (stage 4).
 *
 * inventorySetQuantities, API 2026-10: name "available", reason "correction",
 * and per item `changeFromQuantity` = the quantity we read when deciding -
 * compare-and-swap, so a sale or manual edit that lands between our read and
 * our write makes Shopify refuse that item rather than be overwritten. The
 * refused item is reported and the next reconcile settles it.
 *
 * Writes go to the store's primary location. Needs the `write_inventory`
 * scope on the Seller Panel app.
 */

const BATCH = 200;

const LOCATION_QUERY = `#graphql
  query SetuSyncPrimaryLocation {
    locations(first: 1, query: "active:true") { nodes { id } }
  }`;

const SET_QUANTITIES = `#graphql
  mutation SetuSyncSetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup { reason }
      userErrors { code field message }
    }
  }`;

export async function primaryLocationId(graphql: AdminGraphql): Promise<string> {
  const res = await graphql(LOCATION_QUERY);
  const body = (await res.json()) as { data?: { locations?: { nodes: { id: string }[] } } };
  const id = body.data?.locations?.nodes[0]?.id;
  if (!id) throw new Error("Setu Store has no active location to write inventory at.");
  return id;
}

/** A store's main location as good as never changes, so a burst of stock changes, or an import of thousands of products, asks for it once. */
const LOCATION_KEPT_MS = 10 * 60 * 1000;
const locations = new Map<string, { id: string; until: number }>();
/** Test hook. */
export const forgetLocations = () => locations.clear();

export async function knownLocation(shop: string, graphql: AdminGraphql): Promise<string> {
  const known = locations.get(shop);
  if (known && known.until > Date.now()) return known.id;
  const id = await primaryLocationId(graphql);
  locations.set(shop, { id, until: Date.now() + LOCATION_KEPT_MS });
  return id;
}

/** The real writer. `graphql` speaks to Setu Store (injectable for tests). */
export function makeSetuWriter(adminFor: (shop: string) => Promise<AdminGraphql>): SetuWriter {
  return async (shop, changes) => {
    try {
      const graphql = await adminFor(shop);
      const locationId = await knownLocation(shop, graphql);
      const problems: string[] = [];
      for (let i = 0; i < changes.length; i += BATCH) {
        const batch = changes.slice(i, i + BATCH);
        const res = await graphql(SET_QUANTITIES, {
          variables: {
            // Required by 2026-10: a retried batch with the same key can never apply twice.
            idempotencyKey: randomUUID(),
            input: {
              name: "available",
              reason: "correction",
              quantities: batch.map((c) => ({
                inventoryItemId: `gid://shopify/InventoryItem/${c.inventoryItemId}`,
                locationId,
                quantity: c.newQty,
                changeFromQuantity: c.oldQty,
              })),
            },
          },
        });
        const body = (await res.json()) as {
          data?: { inventorySetQuantities?: { userErrors?: { message: string }[] } };
          errors?: { message?: string }[];
        };
        if (body.errors?.length) {
          problems.push(body.errors.map((e) => e.message).join("; ") || "the write was refused");
          continue;
        }
        const errs = body.data?.inventorySetQuantities?.userErrors ?? [];
        // A compare mismatch means something moved between read and write:
        // not a fault, just this run's turn being over for that item.
        if (errs.length) problems.push(errs.map((e) => e.message).join("; "));
      }
      if (problems.length) {
        locations.delete(shop); // in case the location is what was wrong
        return { ok: false, error: problems.join(" / ") };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}

export const liveSetuWriter: SetuWriter = makeSetuWriter((shop) => shopAdmin(shop));
