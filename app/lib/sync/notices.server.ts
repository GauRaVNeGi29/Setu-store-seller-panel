import type { PrismaClient } from "@prisma/client";
import { allowedShops } from "../guard.server";
import { applyInventoryWebhook, maybeRematch, type RealtimeOutcome } from "./realtime.server";

/**
 * Notices from the vendors' stores: "this item's stock changed", "the
 * catalogue changed".
 *
 * Shopify wants its answer within five seconds, while acting on a notice means
 * several calls to two stores, and for the catalogue a comparison of both. So
 * a notice is written down and answered at once, and worked on right after:
 *
 *  - several changes of one item that arrive together are read once, and the
 *    stock is always read fresh, so nothing is lost by it;
 *  - stock and catalogue have a line each, so a long comparison never holds up
 *    a stock change; each vendor has its own, so one busy store doesn't hold
 *    up another;
 *  - what fails because a store did not answer is tried again after 5 seconds,
 *    30 seconds and 2 minutes, then left to the reconcile;
 *  - what was written down but not done when the app stopped is done after the
 *    next start.
 */

type Kind = "stock" | "catalogue";
type Task = { appId: string; kind: Kind; itemId: bigint | null; notices: string[]; tries: number };
type Line = { waiting: Map<string, Task>; busy: number };

/** Items of one vendor worked on side by side. */
const SIDE_BY_SIDE: Record<Kind, number> = { stock: 3, catalogue: 1 };
/** Older than this is the reconcile's business. */
const KEEP_MS = 24 * 60 * 60 * 1000;

type Work = { stock: (db: PrismaClient, appId: string, itemId: bigint) => Promise<RealtimeOutcome>; catalogue: (db: PrismaClient, appId: string) => Promise<unknown> };
const realWork: Work = { stock: (db, appId, itemId) => applyInventoryWebhook(db, appId, itemId), catalogue: (db, appId) => maybeRematch(db, appId) };
const RETRY_MS = [5000, 30_000, 120_000];
/** Many changes often come in one burst (a stock take, a file upload): a moment's wait gathers those of one item. */
const GATHER_MS = 300;
let work = realWork, retryMs = RETRY_MS, gatherMs = GATHER_MS;
/** Test hook. */
export function configureNotices(o: { work?: Partial<Work>; retryMs?: number[]; gatherMs?: number } = {}) {
  work = { ...realWork, ...o.work }; retryMs = o.retryMs ?? RETRY_MS; gatherMs = o.gatherMs ?? GATHER_MS;
}

const lines = new Map<string, Line>();
let open = 0;
/** Test hook: resolves when nothing is waiting or being done. */
export async function noticesSettled() { while (open > 0) await new Promise((r) => setTimeout(r, 5)); }

export type Notice = { id: string; shop: string; vendorDomain: string; topic: string; appId: string; itemId: bigint | null };

/**
 * Writes a notice down and puts it in line. "repeat": Shopify has sent it
 * before (it sends some twice), so there is nothing more to do.
 */
export async function takeNotice(db: PrismaClient, n: Notice): Promise<"taken" | "repeat"> {
  const written = await db.syncWebhookEvent.createMany({ data: { id: n.id, shop: n.shop, vendorDomain: n.vendorDomain, topic: n.topic, itemId: n.itemId, pending: true }, skipDuplicates: true });
  if (written.count === 0) return "repeat";
  line(db, n.appId, n.itemId === null ? "catalogue" : "stock", n.itemId, [n.id]);
  return "taken";
}

function line(db: PrismaClient, appId: string, kind: Kind, itemId: bigint | null, notices: string[], tries = 0, wait = gatherMs) {
  const key = `${appId}:${kind}`;
  let l = lines.get(key);
  if (!l) { l = { waiting: new Map(), busy: 0 }; lines.set(key, l); }
  const item = String(itemId);
  const same = l.waiting.get(item);
  if (same) { same.notices.push(...notices); return; } // it hasn't begun: it will read the newest stock anyway
  l.waiting.set(item, { appId, kind, itemId, notices, tries });
  open++;
  setTimeout(() => next(db, key), wait).unref?.();
}

function next(db: PrismaClient, key: string) {
  const l = lines.get(key);
  if (!l) return;
  while (l.busy < SIDE_BY_SIDE[key.endsWith(":stock") ? "stock" : "catalogue"] && l.waiting.size) {
    const [item, task] = l.waiting.entries().next().value as [string, Task];
    l.waiting.delete(item);
    l.busy++;
    void act(db, task).finally(() => {
      l.busy--; open--;
      if (l.waiting.size) next(db, key);
      else if (l.busy === 0) lines.delete(key);
    });
  }
}

/** A store did not answer, or Setu Store didn't take the change: worth another try. */
const unfinished = (r: RealtimeOutcome) => (r.acted ? !r.applied : /read failed|can't be read/.test(r.why));

async function act(db: PrismaClient, t: Task) {
  let why: string | null = null;
  try {
    if (t.kind === "catalogue") await work.catalogue(db, t.appId);
    else {
      const r = await work.stock(db, t.appId, t.itemId as bigint);
      if (unfinished(r)) why = r.acted ? r.error ?? "the change was refused" : r.why;
    }
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  if (why !== null && t.tries < retryMs.length) { line(db, t.appId, t.kind, t.itemId, t.notices, t.tries + 1, retryMs[t.tries]); return; }
  if (why !== null) console.error(`[sync] giving up on a ${t.kind} notice of ${t.appId}; the next reconcile settles it: ${why}`);
  await db.syncWebhookEvent.updateMany({ where: { id: { in: t.notices } }, data: { pending: false } }).catch((e) => console.error("[sync] couldn't mark a notice as done; it is done once more after the next start", e));
}

/** Notices that were answered but not acted on when the app stopped. */
export async function resumeNotices(db: PrismaClient, now = new Date()) {
  const since = new Date(now.getTime() - KEEP_MS);
  await db.syncWebhookEvent.updateMany({ where: { pending: true, receivedAt: { lt: since } }, data: { pending: false } });
  const left = await db.syncWebhookEvent.findMany({ where: { pending: true, shop: { in: allowedShops() } }, orderBy: { receivedAt: "asc" }, take: 5000 });
  if (left.length === 0) return 0;
  const apps = new Map((await db.vendorSyncApp.findMany({ where: { vendorDomain: { in: [...new Set(left.map((n) => n.vendorDomain))] } }, select: { id: true, vendorDomain: true } })).map((a) => [a.vendorDomain, a.id]));
  for (const n of left) {
    const appId = apps.get(n.vendorDomain);
    if (appId) line(db, appId, n.itemId === null ? "catalogue" : "stock", n.itemId, [n.id]);
  }
  return left.length;
}

let started = false;
/** After a start: do what was left. Notices that arrive from now on are taken in by the webhook's route. */
export function startNotices(db: PrismaClient) {
  if (started) return;
  started = true;
  setTimeout(() => { resumeNotices(db).catch((e) => console.error("[sync] couldn't take up the notices left from before", e)); }, 5000).unref?.();
}
