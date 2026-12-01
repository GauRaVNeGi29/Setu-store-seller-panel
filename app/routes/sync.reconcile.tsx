import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { reconcileAll } from "../lib/sync/reconcile.server";
import { portalShop } from "../lib/portal/context.server";

/**
 * The scheduled reconcile, hit by cron every 15 minutes once hosting exists:
 *
 *   POST /sync/reconcile
 *   Authorization: Bearer <SYNC_JOB_SECRET>
 *
 * Refused without the exact secret; off entirely when none is configured.
 * (The team can always run one by hand from the Inventory sync page.)
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const secret = (process.env.SYNC_JOB_SECRET ?? "").trim();
  if (!secret) return new Response("Scheduled reconcile isn't configured (SYNC_JOB_SECRET).", { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Wrong or missing job secret.", { status: 401 });

  const outcomes = await reconcileAll(db, portalShop(), "schedule");
  return Response.json({
    ran: outcomes.filter((o) => o.ran).length,
    skipped: outcomes.filter((o) => !o.ran).length,
    problems: outcomes.filter((o) => o.error).map((o) => ({ vendor: o.vendorName, error: o.error })),
  });
};
