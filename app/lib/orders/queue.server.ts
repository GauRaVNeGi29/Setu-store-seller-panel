import type { PrismaClient } from "@prisma/client";
import { syncOrder, type AdminGraphql } from "./sync.server";

/**
 * One order change sends several webhooks at once (e.g. a fulfilment sends
 * orders/updated, orders/partially_fulfilled and orders/fulfilled). Webhooks
 * only queue the order; after a short pause each queued order is re-read
 * once, three orders side by side, so that a rush of orders reaches the
 * sellers quickly. Shopify gets its 200 straight away.
 *
 * In-memory: anything lost on a restart, or given up on, is picked up by the
 * catch-up that runs right after the app starts and every 15 minutes (catch-up.server.ts).
 */

type Job = { gid: string; actor: string; attempts: number; notBefore: number };
type ShopQueue = { db: PrismaClient; graphql: AdminGraphql; jobs: Map<string, Job>; reading: Set<string>; running: boolean };

const SIDE_BY_SIDE = 3;

const queues = new Map<string, ShopQueue>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let opts = { debounceMs: 2000, retryDelayMs: 5000, maxAttempts: 3 };
/** Test hook. */
export function configureOrderQueue(o: Partial<typeof opts>) { opts = { ...opts, ...o }; }

export function enqueueOrder(db: PrismaClient, graphql: AdminGraphql, shop: string, orderGid: string, actor: string) {
  let q = queues.get(shop);
  if (!q) { q = { db, graphql, jobs: new Map(), reading: new Set(), running: false }; queues.set(shop, q); }
  q.db = db; q.graphql = graphql;
  if (!q.jobs.has(orderGid)) q.jobs.set(orderGid, { gid: orderGid, actor, attempts: 0, notBefore: 0 });
  if (!q.running) void run(shop, q);
}

export async function drainOrderQueue(shop: string) {
  while (queues.get(shop)?.running) await wait(20);
}

async function run(shop: string, q: ShopQueue) {
  q.running = true;
  try {
    await wait(opts.debounceMs);
    while (q.jobs.size || q.reading.size) {
      const now = Date.now();
      // An order that is being read right now waits: what changed meanwhile is read after it.
      const due = q.reading.size < SIDE_BY_SIDE ? [...q.jobs.values()].find((j) => j.notBefore <= now && !q.reading.has(j.gid)) : undefined;
      if (!due) { await wait(50); continue; }
      q.jobs.delete(due.gid);
      q.reading.add(due.gid);
      void read(shop, q, due).finally(() => q.reading.delete(due.gid));
    }
  } finally {
    q.running = false;
  }
}

async function read(shop: string, q: ShopQueue, job: Job) {
  try {
    await syncOrder(q.db, q.graphql, shop, job.gid, job.actor);
  } catch (e) {
    if (job.attempts + 1 >= opts.maxAttempts) console.error(`[vendor-portal] giving up on ${job.gid} for ${shop}`, e);
    // A newer change of the same order is in line already: that read covers this one.
    else if (!q.jobs.has(job.gid)) q.jobs.set(job.gid, { ...job, attempts: job.attempts + 1, notBefore: Date.now() + opts.retryDelayMs });
  }
}
