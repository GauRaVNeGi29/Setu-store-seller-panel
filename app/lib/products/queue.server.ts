import type { PrismaClient } from "@prisma/client";
import type { AdminGraphql } from "../orders/sync.server";
import { syncOne, type Graphql } from "../discovery/catalogue/sync.server";
import { noteProductChange } from "../discovery/reco/catalogue.server";
import { reindexProduct } from "./index.server";

/**
 * Product webhooks only queue the product; after a short pause each queued
 * product is re-read once (the same pattern as orders). A product's update
 * webhook also fires for every stock change, so several arrive together.
 *
 * Two copies follow Shopify from here, one after the other:
 *  - "index": the vendors' product index (index.server.ts), first;
 *  - "recommendations": the catalogue copy the storefront recommendations
 *    are chosen from (app/lib/discovery/catalogue), for every seller's products.
 * If one of them fails only that one is tried again, so trouble with the
 * recommendations can never hold up the vendors' products, or the reverse.
 *
 * In-memory: anything lost on a restart is repaired by the next webhook for
 * that product, by "Read products from the store" (the index) and by the
 * nightly catalogue job (the recommendations).
 */

type Step = "index" | "recommendations";
type Job = { id: bigint; actor: string; attempts: number; notBefore: number; left: Step[] };

const STEPS: Record<Step, (q: ShopQueue, shop: string, job: Job) => Promise<void>> = {
  index: async (q, shop, job) => { await reindexProduct(q.db, q.graphql, shop, job.id, job.actor); },
  recommendations: async (q, shop, job) => {
    await syncOne(q.db, q.graphql as Graphql, shop, job.id);
    noteProductChange(shop);
  },
};
const ALL: Step[] = ["index", "recommendations"];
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
  const waiting = q.jobs.get(productId);
  if (waiting) waiting.left = [...ALL]; // changed again while waiting for a second try: both copies need it
  else q.jobs.set(productId, { id: productId, actor, attempts: 0, notBefore: 0, left: [...ALL] });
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
      const failed: Step[] = [];
      let error: unknown;
      for (const step of due.left) {
        try {
          await STEPS[step](q, shop, due);
        } catch (e) {
          failed.push(step);
          error = e;
        }
      }
      if (!failed.length || q.jobs.has(due.id)) continue; // done, or changed again meanwhile: read afresh
      if (due.attempts + 1 < opts.maxAttempts) {
        q.jobs.set(due.id, { ...due, left: failed, attempts: due.attempts + 1, notBefore: Date.now() + opts.retryDelayMs });
      } else {
        console.error(`[vendor-portal] giving up on product ${due.id} for ${shop} (${failed.join(", ")})`, error);
      }
    }
  } finally {
    q.running = false;
  }
}
