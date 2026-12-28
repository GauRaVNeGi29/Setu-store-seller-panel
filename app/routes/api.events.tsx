/**
 * POST /api/events – where the web pixel sends visitor events.
 *
 * Public by nature: the pixel runs in the visitor's browser and cannot hold a
 * secret. Protection is validation (schema.ts), a size limit, rate limits and
 * a bot check. The answer is always an empty 204, so nothing can be learned by
 * probing, and a failure here can never disturb the storefront.
 *
 * The pixel posts JSON as text/plain, which browsers send without a CORS
 * preflight. OPTIONS is still answered for clients that do preflight.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { isAllowedShop } from "../lib/guard.server";
import { botReason, RateLimiter } from "../lib/discovery/ingest/guards";
import { clientIp } from "../lib/portal/client-ip.server";
import { MAX_BODY_BYTES, parseBatch } from "../lib/discovery/ingest/schema";
import { storeBatch } from "../lib/discovery/ingest/store.server";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
};

const perIp = new RateLimiter(300, 60_000);
const perVisitor = new RateLimiter(240, 60_000);

const done = () => new Response(null, { status: 204, headers: CORS });

export const loader = ({ request }: LoaderFunctionArgs) =>
  request.method === "OPTIONS" ? done() : new Response("Method not allowed", { status: 405, headers: CORS });

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  try {
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return done();
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return done();

    if (botReason(request.headers.get("user-agent"))) return done();

    const batch = parseBatch(JSON.parse(text));
    if (!batch || batch.events.length === 0) return done();
    if (!isAllowedShop(batch.shop)) return done();

    if (!perIp.allow(clientIp(request) ?? "unknown", batch.events.length)) return done();
    batch.events = batch.events.filter((e) => perVisitor.allow(e.visitorId));
    if (batch.events.length === 0) return done();

    await storeBatch(db, batch);
  } catch (e) {
    // Bad JSON, database asleep, anything: log and still answer 204.
    console.error("[discovery] ingest failed:", (e as Error).message);
  }
  return done();
};
