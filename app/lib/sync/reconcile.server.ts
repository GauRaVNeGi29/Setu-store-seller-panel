import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import type { CatalogVariant } from "./match";
import { setuCatalog, vendorCatalog } from "./catalog.server";
import type { Fetcher } from "./oauth.server";
import { mailInventorySyncProblem } from "../mail/notify.server";
import { liveSetuWriter } from "./writer.server";

/**
 * One reconcile pass: for every APPROVED pair, what should Setu Store's
 * quantity be, and does it differ from what it is?
 *
 *   desired = vendor's available − safety buffer, never below 0
 *
 * The guardrails, in force on every run:
 *  - a failed read is never "sold out": the run records the error, changes
 *    nothing, and the team is mailed (once a day per vendor);
 *  - a pair whose vendor variant is missing from the catalogue is skipped and
 *    counted, never zeroed;
 *  - reading two large catalogues takes a while. An item whose stock changed in
 *    the meantime is left alone: the live update (realtime.server.ts) has the
 *    newer number, and this run would put the old one back;
 *  - only a real difference becomes a change row;
 *  - the cap: when more than CAP_SHARE of the pairs differ, something is off.
 *    A dry run records them all and flags the run; a live run stops before
 *    writing anything, and the team is mailed;
 *  - dry runs (the default) write nothing, ever. Live writing arrives in
 *    stage 4: until then the writer refuses and the run records that.
 */

export const CAP_SHARE = 0.3;
/** Below this many pairs the cap stays quiet: 3 changes out of 8 is a first
 * sync finding its feet, not an anomaly. */
export const CAP_MIN_PAIRS = 20;

export type SetuWriter = (
  shop: string,
  changes: { inventoryItemId: bigint; newQty: number; oldQty: number }[],
) => Promise<{ ok: true } | { ok: false; error: string }>;

export type ReconcileDeps = {
  pullSetu: (shop: string, vendorName: string) => Promise<CatalogVariant[]>;
  pullVendor: (
    db: PrismaClient,
    app: VendorSyncApp,
    fetcher: Fetcher,
  ) => Promise<{ ok: true; variants: CatalogVariant[] } | { ok: false; reason: string; needsReinstall: boolean }>;
  writer: SetuWriter;
  fetcher: Fetcher;
};

const realDeps = (): ReconcileDeps => ({
  pullSetu: setuCatalog,
  pullVendor: vendorCatalog,
  writer: liveSetuWriter,
  fetcher: fetch as unknown as Fetcher,
});

export type ReconcileOutcome = {
  vendorId: string;
  vendorName: string;
  ran: boolean; // false = skipped (not connected / no approved pairs)
  runId?: string;
  checked?: number;
  changes?: number;
  missing?: number;
  capTriggered?: boolean;
  error?: string;
  note?: string;
};

export async function reconcileVendor(
  db: PrismaClient,
  shop: string,
  vendorId: string,
  trigger: string,
  deps: ReconcileDeps = realDeps(),
  opts: { allowLarge?: boolean } = {},
): Promise<ReconcileOutcome> {
  const vendor = await db.vendor.findFirst({ where: { id: vendorId, shop }, include: { syncApp: true } });
  if (!vendor) return { vendorId, vendorName: "?", ran: false, note: "unknown vendor" };
  const name = vendor.displayName || vendor.vendorName;
  const app = vendor.syncApp;
  if (!app || app.status !== "installed") return { vendorId, vendorName: name, ran: false, note: "sync app not connected" };

  const pairs = await db.variantMapping.findMany({ where: { shop, vendorId, status: "approved" } });
  if (!pairs.length) return { vendorId, vendorName: name, ran: false, note: "no approved pairs" };

  const mode = app.dryRun ? ("dry" as const) : ("live" as const);
  const run = await db.syncRun.create({ data: { shop, vendorId, mode, trigger } });
  const finish = async (data: Partial<{ variantsChecked: number; changes: number; missing: number; capTriggered: boolean; error: string | null }>) =>
    db.syncRun.update({ where: { id: run.id }, data });

  // Read both sides. A failed read ends the run with nothing changed.
  const fromVendor = await deps.pullVendor(db, app, deps.fetcher);
  if (!fromVendor.ok) {
    const error = `Reading the vendor's catalogue failed: ${fromVendor.reason}`;
    await finish({ error });
    await mailInventorySyncProblem(db, shop, vendorId, name, error);
    return { vendorId, vendorName: name, ran: true, runId: run.id, error };
  }
  let fromSetu: CatalogVariant[];
  try {
    fromSetu = await deps.pullSetu(shop, vendor.vendorName);
  } catch (e) {
    const error = `Reading the Setu Store catalogue failed: ${e instanceof Error ? e.message : e}`;
    await finish({ error });
    await mailInventorySyncProblem(db, shop, vendorId, name, error);
    return { vendorId, vendorName: name, ran: true, runId: run.id, error };
  }

  const vendorBy = new Map(fromVendor.variants.map((v) => [v.variantId, v]));
  const setuBy = new Map(fromSetu.map((v) => [v.variantId, v]));

  const during = await changedSince(db, shop, app.vendorDomain, run.at);

  const wanted: { title: string; sku: string | null; setuInventoryItemId: bigint; oldQty: number; newQty: number }[] = [];
  let missing = 0;
  let checked = 0;
  for (const pair of pairs) {
    const v = vendorBy.get(pair.vendorVariantId);
    const s = setuBy.get(pair.setuVariantId);
    // Missing on either side is a fact to report, never a zero to write.
    if (!v || !s || v.available === null) {
      missing += 1;
      continue;
    }
    checked += 1;
    const oldQty = s.available ?? 0;
    const newQty = Math.max(v.available - app.safetyBuffer, 0);
    if (newQty !== oldQty && !during.has(pair.vendorInventoryItemId)) {
      wanted.push({ title: pair.setuTitle, sku: pair.setuSku ?? pair.vendorSku, setuInventoryItemId: pair.setuInventoryItemId, oldQty, newQty });
    }
  }

  const overCap = pairs.length >= CAP_MIN_PAIRS && wanted.length > Math.ceil(pairs.length * CAP_SHARE);
  // A deliberate override (a person chose to allow a large change) lifts the cap for this run.
  const capTriggered = overCap && !opts.allowLarge;

  // A live run that trips the cap stops before writing anything.
  let applied = false;
  let error: string | null = null;
  if (mode === "live" && !capTriggered && wanted.length) {
    const wrote = await deps.writer(shop, wanted.map((w) => ({ inventoryItemId: w.setuInventoryItemId, newQty: w.newQty, oldQty: w.oldQty })));
    if (wrote.ok) applied = true;
    else error = wrote.error;
  }

  if (wanted.length) {
    await db.syncChange.createMany({
      data: wanted.map((w) => ({ runId: run.id, shop, title: w.title, sku: w.sku, setuInventoryItemId: w.setuInventoryItemId, oldQty: w.oldQty, newQty: w.newQty, applied })),
    });
  }
  await finish({ variantsChecked: checked, changes: wanted.length, missing, capTriggered, error });
  await db.auditLog.create({
    data: { shop, actor: trigger, action: "sync.reconcile.run", target: `vendor:${vendorId}`, detail: { mode, checked, changes: wanted.length, missing, capTriggered, applied } },
  });

  if (capTriggered) {
    await mailInventorySyncProblem(
      db, shop, vendorId, name,
      `${wanted.length} of ${pairs.length} paired variants would change at once, which is above the safety cap. ${
        mode === "live" ? "Nothing was written." : "This was a dry run, so nothing would have been written either way."
      } If a big correction is expected (a first sync, say), review the run and it can be applied deliberately.`,
    );
  } else if (error) {
    await mailInventorySyncProblem(db, shop, vendorId, name, error);
  }
  if (missing > 0) {
    await mailInventorySyncProblem(db, shop, vendorId, name, `${missing} paired variant(s) were missing from the catalogues this run. They were skipped, not zeroed.`);
  }

  return { vendorId, vendorName: name, ran: true, runId: run.id, checked, changes: wanted.length, missing, capTriggered, error: error ?? undefined };
}

/** The vendor's items a stock notice came in for since `at` (and the few seconds before, to be on the safe side). */
async function changedSince(db: PrismaClient, shop: string, vendorDomain: string, at: Date): Promise<Set<bigint>> {
  const notices = await db.syncWebhookEvent.findMany({
    where: { shop, vendorDomain, itemId: { not: null }, receivedAt: { gte: new Date(at.getTime() - 5000) } },
    select: { itemId: true },
  });
  return new Set(notices.map((n) => n.itemId as bigint));
}

/** One pass over every connected vendor. Vendors never block each other. */
export async function reconcileAll(db: PrismaClient, shop: string, trigger: string, deps: ReconcileDeps = realDeps()): Promise<ReconcileOutcome[]> {
  const apps = await db.vendorSyncApp.findMany({ where: { shop, status: "installed" }, select: { vendorId: true } });
  const out: ReconcileOutcome[] = [];
  for (const a of apps) {
    try {
      out.push(await reconcileVendor(db, shop, a.vendorId, trigger, deps));
    } catch (e) {
      out.push({ vendorId: a.vendorId, vendorName: "?", ran: true, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** What the runs page shows. */
export async function recentRuns(db: PrismaClient, shop: string, vendorId: string | null, take = 50) {
  const runs = await db.syncRun.findMany({
    where: { shop, ...(vendorId ? { vendorId } : {}) },
    orderBy: { at: "desc" },
    take,
    include: { vendor: { select: { displayName: true, vendorName: true } }, changeRows: { orderBy: { title: "asc" } } },
  });
  return runs.map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    vendorId: r.vendorId,
    vendorName: r.vendor.displayName || r.vendor.vendorName,
    mode: r.mode,
    trigger: r.trigger,
    checked: r.variantsChecked,
    missing: r.missing,
    capTriggered: r.capTriggered,
    error: r.error,
    changes: r.changeRows.map((c) => ({ title: c.title, sku: c.sku, oldQty: c.oldQty, newQty: c.newQty, applied: c.applied })),
  }));
}
