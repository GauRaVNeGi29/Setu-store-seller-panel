import { timingSafeEqual } from "node:crypto";

/**
 * The check shared by the scheduled jobs. The host's scheduler calls them with
 *
 *   Authorization: Bearer <SYNC_JOB_SECRET>
 *
 * the same secret and header as the inventory sync's reconcile job, so there
 * is one secret to set up. Without a secret configured every job is off.
 *
 * Returns the refusal to send back, or null when the call may go ahead.
 */
export function refuseJob(request: Request, env: Record<string, string | undefined> = process.env): Response | null {
  const secret = (env.SYNC_JOB_SECRET ?? "").trim();
  if (!secret) return new Response("Scheduled jobs aren't configured (SYNC_JOB_SECRET).", { status: 503 });
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const wanted = Buffer.from(`Bearer ${secret}`);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return new Response("Wrong or missing job secret.", { status: 401 });
  return null;
}
