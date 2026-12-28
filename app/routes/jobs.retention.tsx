/**
 * POST /jobs/retention – daily clean-up of the recommendation data, called by
 * the host's scheduler with `Authorization: Bearer <SYNC_JOB_SECRET>`. Removes
 * events older than 90 days and visitors not seen for 12 months.
 */
import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import { purgeExpired } from "../lib/discovery/privacy.server";
import { refuseJob } from "../lib/jobs.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const refused = refuseJob(request);
  if (refused) return refused;
  const result = await purgeExpired(db);
  return new Response(JSON.stringify({ ok: true, ...result }), { headers: { "Content-Type": "application/json" } });
};
