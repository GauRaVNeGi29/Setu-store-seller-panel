import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogVariant } from "../app/lib/sync/match";
import { reconcileAll, reconcileVendor, recentRuns, CAP_MIN_PAIRS, type ReconcileDeps, type SetuWriter } from "../app/lib/sync/reconcile.server";
import { sealSecret } from "../app/lib/sync/secrets.server";

const db = new PrismaClient();
const shop = "seller-panel-reconcile-test.myshopify.com";
const env = { SHOPIFY_API_SECRET: "server-secret-for-tests" };

afterAll(async () => {
  // Leave nothing behind: other test files assert over all shops' settings.
  await db.shopSetting.deleteMany({ where: { shop } });
  await db.$disconnect();
});
beforeEach(async () => {
  await db.syncChange.deleteMany({ where: { shop } });
  await db.syncRun.deleteMany({ where: { shop } });
  await db.variantMapping.deleteMany({ where: { shop } });
  await db.vendorSyncApp.deleteMany({ where: { shop } });
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.shopSetting.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.shopSetting.create({ data: { shop, adminEmails: ["team@setustore.test"] } });
});

let nextId = 5000n;
const variant = (available: number | null, o: Partial<CatalogVariant> & { productTitle: string }): CatalogVariant => ({
  variantId: nextId++,
  inventoryItemId: nextId++,
  sku: null,
  barcode: null,
  variantTitle: "Default Title",
  options: [],
  available,
  ...o,
});

async function vendorWith(opts: { dryRun?: boolean; buffer?: number; pairs: { vendor: CatalogVariant; setu: CatalogVariant }[] }) {
  const vendor = await db.vendor.create({ data: { shop, vendorName: "Wear Zing", displayName: "Wear Zing" } });
  await db.vendorSyncApp.create({
    data: {
      shop, vendorId: vendor.id, vendorDomain: "wearzing-reconcile-test.myshopify.com",
      clientId: "client", clientSecretEnc: sealSecret("secret", env)!, clientSecretHint: "cret",
      status: "installed", dryRun: opts.dryRun ?? true, safetyBuffer: opts.buffer ?? 1,
    },
  });
  for (const p of opts.pairs) {
    await db.variantMapping.create({
      data: {
        shop, vendorId: vendor.id,
        vendorVariantId: p.vendor.variantId, vendorInventoryItemId: p.vendor.inventoryItemId, vendorSku: p.vendor.sku, vendorTitle: p.vendor.productTitle,
        setuVariantId: p.setu.variantId, setuInventoryItemId: p.setu.inventoryItemId, setuSku: p.setu.sku, setuTitle: p.setu.productTitle,
        matchMethod: "sku", confidence: 100, status: "approved", decidedBy: "matcher", decidedAt: new Date(),
      },
    });
  }
  return vendor;
}

const refusingWriter: SetuWriter = async () => ({ ok: false, error: "refused by this test" });
const deps = (vendorSide: CatalogVariant[], setuSide: CatalogVariant[], writer: SetuWriter = refusingWriter): ReconcileDeps => ({
  pullSetu: async () => setuSide,
  pullVendor: async () => ({ ok: true, variants: vendorSide }),
  writer,
  fetcher: async () => ({ ok: true, status: 200, json: async () => ({}) }),
});

const pair = (vAvail: number | null, sAvail: number | null, title = "Ring") => ({
  vendor: variant(vAvail, { productTitle: title }),
  setu: variant(sAvail, { productTitle: title }),
});

describe("the dry-run reconcile", () => {
  it("records what would change (buffer applied, floor 0, write-on-diff), writes nothing", async () => {
    const p1 = pair(8, 0, "Druzy Agate Ring"); // 8-1=7 ≠ 0 → change
    const p2 = pair(1, 0, "Moonstone Pendant"); // 1-1=0 = 0 → no change (buffer floor)
    const p3 = pair(5, 4, "Brass Hoops"); // 5-1=4 = 4 → no change
    const p4 = pair(0, 3, "Anklet"); // 0-1 → floor 0 ≠ 3 → change
    let wrote = 0;
    const vendor = await vendorWith({ pairs: [p1, p2, p3, p4] });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test",
      deps([p1, p2, p3, p4].map((p) => p.vendor), [p1, p2, p3, p4].map((p) => p.setu), async () => { wrote += 1; return { ok: true }; }));

    expect(r).toMatchObject({ ran: true, checked: 4, changes: 2, missing: 0, capTriggered: false });
    expect(wrote).toBe(0); // dry run: the writer is never consulted
    const [run] = await recentRuns(db, shop, vendor.id);
    expect(run.mode).toBe("dry");
    expect(run.changes.map((c) => `${c.title}:${c.oldQty}->${c.newQty}:${c.applied}`).sort()).toEqual([
      "Anklet:3->0:false",
      "Druzy Agate Ring:0->7:false",
    ]);
  });

  it("a failed vendor read changes nothing and mails the team once", async () => {
    const p = pair(5, 0);
    const vendor = await vendorWith({ pairs: [p] });
    const failing: ReconcileDeps = { ...deps([], []), pullVendor: async () => ({ ok: false, reason: "timeout", needsReinstall: false }) };
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test", failing);
    expect(r.error).toContain("timeout");
    expect(await db.syncChange.count({ where: { shop } })).toBe(0);
    expect(await db.mailMessage.count({ where: { shop, template: "admin_inventory_sync" } })).toBe(1);
    // the same problem on the same day doesn't mail again
    await reconcileVendor(db, shop, vendor.id, "manual:test", failing);
    expect(await db.mailMessage.count({ where: { shop, template: "admin_inventory_sync" } })).toBe(1);
  });

  it("a pair missing from the vendor's catalogue is skipped and reported, never zeroed", async () => {
    const present = pair(5, 5);
    const gone = pair(9, 9, "Discontinued Ring");
    const vendor = await vendorWith({ pairs: [present, gone] });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test", deps([present.vendor], [present.setu, gone.setu]));
    expect(r).toMatchObject({ checked: 1, changes: 1, missing: 1 }); // 5-1=4 ≠ 5
    const changes = await db.syncChange.findMany({ where: { shop } });
    expect(changes.every((c) => c.newQty !== 0 || c.title !== "Discontinued Ring")).toBe(true);
  });

  it("many changes at once trip the cap: a dry run records them, flagged", async () => {
    const pairs = Array.from({ length: CAP_MIN_PAIRS }, (_, i) => pair(10, 0, `Ring ${i}`));
    const vendor = await vendorWith({ pairs });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test", deps(pairs.map((p) => p.vendor), pairs.map((p) => p.setu)));
    expect(r).toMatchObject({ changes: CAP_MIN_PAIRS, capTriggered: true });
    expect(await db.syncChange.count({ where: { shop } })).toBe(CAP_MIN_PAIRS);
    expect(await db.mailMessage.count({ where: { shop, template: "admin_inventory_sync" } })).toBe(1);
  });

  it("small catalogues never trip the cap", async () => {
    const pairs = [pair(10, 0), pair(10, 0), pair(10, 0)];
    const vendor = await vendorWith({ pairs });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test", deps(pairs.map((p) => p.vendor), pairs.map((p) => p.setu)));
    expect(r.capTriggered).toBe(false);
  });
});

describe("live mode (stage 4 preview)", () => {
  it("writes only when under the cap, marks changes applied", async () => {
    const good = pair(8, 2);
    const written: { inventoryItemId: bigint; newQty: number }[] = [];
    const vendor = await vendorWith({ dryRun: false, pairs: [good] });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test",
      deps([good.vendor], [good.setu], async (_shop, changes) => { written.push(...changes); return { ok: true }; }));
    expect(r).toMatchObject({ changes: 1, error: undefined });
    expect(written).toEqual([{ inventoryItemId: good.setu.inventoryItemId, newQty: 7, oldQty: 2 }]);
    const [run] = await recentRuns(db, shop, vendor.id);
    expect(run.changes[0].applied).toBe(true);
  });

  it("leaves an item alone whose stock changed while the catalogues were being read: the live update has the newer number", async () => {
    const [sold, other, earlier] = [pair(50, 35, "Sold while reading"), pair(8, 2, "Other"), pair(9, 3, "Changed an hour ago")];
    const vendor = await vendorWith({ dryRun: false, buffer: 0, pairs: [sold, other, earlier] });
    const notice = (p: typeof sold, receivedAt: Date) => db.syncWebhookEvent.create({ data: { id: `during-${p.vendor.inventoryItemId}`, shop, vendorDomain: "wearzing-reconcile-test.myshopify.com", topic: "inventory_levels/update", itemId: p.vendor.inventoryItemId, receivedAt } });
    await db.syncWebhookEvent.deleteMany({ where: { shop } });
    await notice(earlier, new Date(Date.now() - 3600_000));
    const written: bigint[] = [];
    const d = deps([sold, other, earlier].map((p) => p.vendor), [sold, other, earlier].map((p) => p.setu), async (_s, changes) => { written.push(...changes.map((c) => c.inventoryItemId)); return { ok: true }; });
    // The seller sold 15 after their catalogue was read here; the live update has already put 35 on Setu Store.
    const slow = { ...d, pullSetu: async (...a: Parameters<typeof d.pullSetu>) => { await notice(sold, new Date()); return d.pullSetu(...a); } };
    expect(await reconcileVendor(db, shop, vendor.id, "schedule", slow)).toMatchObject({ checked: 3, changes: 2 });
    expect(written).toEqual([other.setu.inventoryItemId, earlier.setu.inventoryItemId]);
    await db.syncWebhookEvent.deleteMany({ where: { shop } });
  });

  it("a live run above the cap writes nothing", async () => {
    const pairs = Array.from({ length: CAP_MIN_PAIRS }, (_, i) => pair(10, 0, `Ring ${i}`));
    let wrote = 0;
    const vendor = await vendorWith({ dryRun: false, pairs });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test",
      deps(pairs.map((p) => p.vendor), pairs.map((p) => p.setu), async () => { wrote += 1; return { ok: true }; }));
    expect(r.capTriggered).toBe(true);
    expect(wrote).toBe(0);
    const changes = await db.syncChange.findMany({ where: { shop } });
    expect(changes.every((c) => !c.applied)).toBe(true);
  });

  it("a refused write records the refusal and applies nothing", async () => {
    const p = pair(8, 2);
    const vendor = await vendorWith({ dryRun: false, pairs: [p] });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test", deps([p.vendor], [p.setu]));
    expect(r.error).toContain("refused");
    const [run] = await recentRuns(db, shop, vendor.id);
    expect(run.changes[0].applied).toBe(false);
  });

  it("a deliberate override lifts the cap for one run", async () => {
    const pairs = Array.from({ length: CAP_MIN_PAIRS }, (_, i) => pair(10, 0, `Ring ${i}`));
    let wrote = 0;
    const vendor = await vendorWith({ dryRun: false, pairs });
    const r = await reconcileVendor(db, shop, vendor.id, "manual:test override",
      deps(pairs.map((p) => p.vendor), pairs.map((p) => p.setu), async () => { wrote += 1; return { ok: true }; }), { allowLarge: true });
    expect(r.capTriggered).toBe(false);
    expect(wrote).toBe(1);
    const changes = await db.syncChange.findMany({ where: { shop } });
    expect(changes.every((c) => c.applied)).toBe(true);
  });
});

describe("reconcileAll", () => {
  it("skips unconnected vendors and vendors without approved pairs", async () => {
    await db.vendor.create({ data: { shop, vendorName: "No App", displayName: "No App" } });
    const withPairs = pair(5, 5);
    const vendor = await vendorWith({ pairs: [withPairs] });
    const outcomes = await reconcileAll(db, shop, "schedule", deps([withPairs.vendor], [withPairs.setu]));
    expect(outcomes.length).toBe(1); // only the connected vendor is visited at all
    expect(outcomes[0]).toMatchObject({ vendorId: vendor.id, ran: true, changes: 1 });
  });
});
