import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { applyInventoryWebhook, maybeRematch, type RealtimeDeps } from "../app/lib/sync/realtime.server";
import { ensureSyncWebhooks, SYNC_WEBHOOK_TOPICS } from "../app/lib/sync/webhooks.server";
import type { Fetcher } from "../app/lib/sync/oauth.server";
import { sealSecret } from "../app/lib/sync/secrets.server";

const db = new PrismaClient();
const shop = "seller-panel-realtime-test.myshopify.com";
const env = { SHOPIFY_API_SECRET: "server-secret-for-tests" };

afterAll(() => db.$disconnect());
beforeEach(async () => {
  await db.syncWebhookEvent.deleteMany({ where: { shop } });
  await db.syncChange.deleteMany({ where: { shop } });
  await db.syncRun.deleteMany({ where: { shop } });
  await db.matchRun.deleteMany({ where: { shop } });
  await db.variantMapping.deleteMany({ where: { shop } });
  await db.vendorSyncApp.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
});

async function liveVendorWithPair(opts: { dryRun?: boolean } = {}) {
  const vendor = await db.vendor.create({ data: { shop, vendorName: "Wear Zing", displayName: "Wear Zing" } });
  const app = await db.vendorSyncApp.create({
    data: {
      shop, vendorId: vendor.id, vendorDomain: "wearzing-realtime-test.myshopify.com",
      clientId: "client", clientSecretEnc: sealSecret("secret", env)!, clientSecretHint: "cret",
      status: "installed", dryRun: opts.dryRun ?? false,
    },
  });
  const pair = await db.variantMapping.create({
    data: {
      shop, vendorId: vendor.id,
      vendorVariantId: 11n, vendorInventoryItemId: 111n, vendorSku: "WZ-1", vendorTitle: "Druzy Agate Ring – Ocean",
      setuVariantId: 22n, setuInventoryItemId: 222n, setuSku: "WZ-1", setuTitle: "Druzy Agate Ring – Ocean",
      matchMethod: "sku", confidence: 100, status: "approved", decidedBy: "matcher", decidedAt: new Date(),
    },
  });
  return { vendor, app, pair };
}

const deps = (vendorQty: number | null, setuQty: number | null, writes: unknown[] = []): RealtimeDeps => ({
  readVendorQty: async () => ({ ok: true, available: vendorQty }),
  readSetuQty: async () => setuQty,
  writer: async (_shop, changes) => {
    writes.push(...changes);
    return { ok: true };
  },
});

describe("the real-time path", () => {
  it("a stock webhook writes the fresh aggregate with CAS and logs a run", async () => {
    const { app } = await liveVendorWithPair();
    const writes: unknown[] = [];
    const r = await applyInventoryWebhook(db, app.id, 111n, deps(42, 10, writes));
    expect(r).toMatchObject({ acted: true, oldQty: 10, newQty: 42, applied: true });
    expect(writes).toEqual([{ inventoryItemId: 222n, newQty: 42, oldQty: 10 }]);
    const run = await db.syncRun.findFirstOrThrow({ where: { shop }, include: { changeRows: true } });
    expect(run.trigger).toBe("webhook");
    expect(run.changeRows[0]).toMatchObject({ oldQty: 10, newQty: 42, applied: true });
  });

  it("does nothing for: dry-run vendors, unmapped items, equal quantities, untracked items", async () => {
    const dry = await liveVendorWithPair({ dryRun: true });
    expect(await applyInventoryWebhook(db, dry.app.id, 111n, deps(42, 10))).toMatchObject({ acted: false, why: expect.stringContaining("dry") });

    await db.vendorSyncApp.update({ where: { id: dry.app.id }, data: { dryRun: false } });
    expect(await applyInventoryWebhook(db, dry.app.id, 999n, deps(42, 10))).toMatchObject({ acted: false, why: expect.stringContaining("no approved pair") });
    expect(await applyInventoryWebhook(db, dry.app.id, 111n, deps(10, 10))).toMatchObject({ acted: false, why: "already in step" });
    expect(await applyInventoryWebhook(db, dry.app.id, 111n, deps(null, 10))).toMatchObject({ acted: false, why: expect.stringContaining("track") });
    expect(await db.syncRun.count({ where: { shop } })).toBe(0);
  });

  it("a failed vendor read changes nothing (never zero on error)", async () => {
    const { app } = await liveVendorWithPair();
    const failing: RealtimeDeps = { ...deps(0, 10), readVendorQty: async () => ({ ok: false, reason: "timeout" }) };
    expect(await applyInventoryWebhook(db, app.id, 111n, failing)).toMatchObject({ acted: false, why: expect.stringContaining("timeout") });
    expect(await db.syncRun.count({ where: { shop } })).toBe(0);
  });

  it("a refused write is logged as not applied", async () => {
    const { app } = await liveVendorWithPair();
    const refusing: RealtimeDeps = { ...deps(42, 10), writer: async () => ({ ok: false, error: "compare mismatch" }) };
    const r = await applyInventoryWebhook(db, app.id, 111n, refusing);
    expect(r).toMatchObject({ acted: true, applied: false, error: "compare mismatch" });
    const run = await db.syncRun.findFirstOrThrow({ where: { shop }, include: { changeRows: true } });
    expect(run.error).toBe("compare mismatch");
    expect(run.changeRows[0].applied).toBe(false);
  });
});

describe("catalogue-change rematching", () => {
  it("runs at most once per window", async () => {
    const { app } = await liveVendorWithPair();
    let ran = 0;
    const run = async () => { ran += 1; await db.matchRun.create({ data: { shop, vendorId: app.vendorId, vendorVariants: 0, setuVariants: 0, newSku: 0, newBarcode: 0, newFuzzy: 0, unmapped: [] } }); };
    expect(await maybeRematch(db, app.id, run)).toMatchObject({ ran: true });
    expect(await maybeRematch(db, app.id, run)).toMatchObject({ ran: false });
    expect(ran).toBe(1);
    // outside the window it runs again
    const later = () => new Date(Date.now() + 11 * 60_000);
    expect(await maybeRematch(db, app.id, run, later)).toMatchObject({ ran: true });
  });
});

describe("webhook subscriptions", () => {
  it("subscribes all three topics and tolerates already-taken answers", async () => {
    const topics: string[] = [];
    const fetcher: Fetcher = async (_url, init) => {
      const body = JSON.parse(init.body) as { variables: { topic: string } };
      topics.push(body.variables.topic);
      return {
        ok: true, status: 200,
        json: async () => ({ data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ message: "Address for this topic has already been taken" }] } } }),
      };
    };
    const r = await ensureSyncWebhooks(fetcher, "wearzing-realtime-test.myshopify.com", "token", "https://portal.test");
    expect(r).toEqual({ ok: true });
    expect(topics).toEqual([...SYNC_WEBHOOK_TOPICS]);
  });

  it("reports a real refusal with its topic", async () => {
    const fetcher: Fetcher = async () => ({ ok: true, status: 200, json: async () => ({ data: { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ message: "Callback url is not allowed" }] } } }) });
    const r = await ensureSyncWebhooks(fetcher, "wearzing-realtime-test.myshopify.com", "token", "https://portal.test");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("APP_UNINSTALLED");
  });
});
