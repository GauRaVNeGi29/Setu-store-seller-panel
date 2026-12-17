import type { PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { reindexProduct } from "./index.server";

/**
 * Product webhooks only queue the product; after a short pause each queued
 * product is re-read once (the same pattern as orders). A product's update
 * webhook also fires for every stock change, so several arrive together.
 *
 * In-memory: anything lost on a restart is repaired by the next webhook for
 * that product or by "Read products from the store".
 */

type Job = { id: bigint; actor: string; attempts: number; notBefore: number };
type ShopQueue = { db: PrismaClient; graphql: AdminGraphql; jobs: Map<bigint, Job>; running: boolean };

const queues = new Map<string, ShopQueue>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let opts = { debounceMs: 3000, retryDelayMs: 5000, maxAttempts: 3 };
/** Test hook. */
export function configureProductQueue(o: Partial<typeof opts>) { opts = { ...opts, ...o }; }

export function enqueueProduct(db: PrismaClient, graphql: AdminGraphql, shop: string, productId: bigint, actor: string) {
  let q = queues.get(shop);
  if (!q) { q = { db, graphql, jobs: new Map(), running: false }; queues.set(shop, q); }
  q.db = db; q.graphql = graphql;
  if (!q.jobs.has(productId)) q.jobs.set(productId, { id: productId, actor, attempts: 0, notBefore: 0 });
  if (!q.running) void run(shop, q);
}

export async function drainProductQueue(shop: string) {
  while (queues.get(shop)?.running) await wait(20);
}

async function run(shop: string, q: ShopQueue) {
  q.running = true;
  try {
    await wait(opts.debounceMs);
    while (q.jobs.size) {
      const now = Date.now();
      const due = [...q.jobs.values()].find((j) => j.notBefore <= now);
      if (!due) { await wait(50); continue; }
      q.jobs.delete(due.id);
      try {
        await reindexProduct(q.db, q.graphql, shop, due.id, due.actor);
      } catch (e) {
        if (due.attempts + 1 < opts.maxAttempts) {
          q.jobs.set(due.id, { ...due, attempts: due.attempts + 1, notBefore: Date.now() + opts.retryDelayMs });
        } else {
          console.error(`[vendor-portal] giving up on product ${due.id} for ${shop}`, e);
        }
      }
    }
  } finally {
    q.running = false;
  }
}
