import { createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { configureNotices, noticesSettled, resumeNotices } from "../app/lib/sync/notices.server";
import type { RealtimeOutcome } from "../app/lib/sync/realtime.server";
import { sealSecret } from "../app/lib/sync/secrets.server";
import { action } from "../app/routes/sync.webhooks";

/** Notices from the vendors' stores are answered first and acted on afterwards. */
const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
process.env.SHOPIFY_API_SECRET ??= "server-secret-for-tests";
const DOMAINS = ["notices-a.myshopify.com", "notices-b.myshopify.com"];

async function cleanup() {
  await db.syncWebhookEvent.deleteMany({ where: { vendorDomain: { in: DOMAINS } } });
  await db.vendorSyncApp.deleteMany({ where: { vendorDomain: { in: DOMAINS } } });
  await db.vendor.deleteMany({ where: { shop, vendorName: { startsWith: "Notices " } } });
}
beforeEach(async () => { await noticesSettled(); configureNotices(); await cleanup(); });
afterAll(async () => { await noticesSettled(); configureNotices(); await cleanup(); await db.$disconnect(); });

async function vendorStore(domain: string) {
  const vendor = await db.vendor.create({ data: { shop, vendorName: `Notices ${domain}`, displayName: domain } });
  return db.vendorSyncApp.create({ data: { shop, vendorId: vendor.id, vendorDomain: domain, clientId: "client", clientSecretEnc: sealSecret("secret", process.env)!, clientSecretHint: "cret", status: "installed", dryRun: false } });
}
let seq = 0;
const send = (domain: string, topic: string, body: unknown, id = `notice-${++seq}-${Date.now()}`) => {
  const raw = JSON.stringify(body);
  return action({
    request: new Request("https://portal.test/sync/webhooks", { method: "POST", body: raw, headers: { "X-Shopify-Shop-Domain": domain, "X-Shopify-Topic": topic, "X-Shopify-Webhook-Id": id, "X-Shopify-Hmac-Sha256": createHmac("sha256", "secret").update(raw).digest("base64") } }),
    params: {}, context: {},
  } as never) as Promise<Response>;
};
const done: RealtimeOutcome = { acted: true, runId: "r", oldQty: 1, newQty: 2, applied: true };
const pending = () => db.syncWebhookEvent.count({ where: { vendorDomain: { in: DOMAINS }, pending: true } });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("notices from a vendor's store", () => {
  it("are answered at once, however long the work takes; a repeat is answered and not worked on again", async () => {
    const app = await vendorStore(DOMAINS[0]);
    const items: bigint[] = []; let matched = 0;
    configureNotices({ gatherMs: 5, work: { stock: async (_d, id, item) => { expect(id).toBe(app.id); await pause(400); items.push(item); return done; }, catalogue: async () => { await pause(400); matched++; } } });
    const t = performance.now();
    expect((await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 111, available: 5 }, "same-id")).status).toBe(200);
    expect((await send(DOMAINS[0], "products/update", { id: 1 })).status).toBe(200);
    expect(performance.now() - t).toBeLessThan(300);
    expect(items).toEqual([]);
    expect(await pending()).toBe(2);
    expect((await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 111, available: 5 }, "same-id")).status).toBe(200);
    await noticesSettled();
    expect(items).toEqual([111n]);
    expect(matched).toBe(1);
    expect(await pending()).toBe(0);
    // A forged one gets nowhere, and what isn't followed is acknowledged without a trace.
    expect((await action({ request: new Request("https://portal.test/sync/webhooks", { method: "POST", body: "{}", headers: { "X-Shopify-Shop-Domain": DOMAINS[0], "X-Shopify-Topic": "products/update", "X-Shopify-Hmac-Sha256": "bm8=" } }), params: {}, context: {} } as never) as Response).status).toBe(401);
    expect((await send(DOMAINS[0], "orders/create", { id: 1 }, "not-followed")).status).toBe(200);
    expect(await db.syncWebhookEvent.count({ where: { id: "not-followed" } })).toBe(0);
  });

  it("a burst for one item is read once; stock doesn't wait for a catalogue comparison, nor one vendor for another", async () => {
    await vendorStore(DOMAINS[0]); await vendorStore(DOMAINS[1]);
    const log: string[] = []; let now = 0, most = 0;
    configureNotices({ gatherMs: 40, work: {
      stock: async (_d, _a, item) => { now++; most = Math.max(most, now); await pause(20); now--; log.push(`stock ${item}`); return done; },
      catalogue: async () => { await pause(500); log.push("catalogue"); },
    } });
    await send(DOMAINS[0], "products/update", { id: 1 });
    for (let i = 0; i < 5; i++) await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 1 });
    for (let i = 2; i <= 8; i++) await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: i });
    await send(DOMAINS[1], "inventory_levels/update", { inventory_item_id: 99 });
    await noticesSettled();
    expect(log.filter((l) => l === "stock 1")).toHaveLength(1);
    expect(log).toHaveLength(10);
    expect(log.at(-1)).toBe("catalogue");
    expect(most).toBeLessThanOrEqual(4); // three of the first vendor's, one of the second's
    expect(await pending()).toBe(0);
  });

  it("a store that doesn't answer is asked again; what never works is left to the reconcile", async () => {
    await vendorStore(DOMAINS[0]);
    let tries = 0;
    configureNotices({ gatherMs: 1, retryMs: [5, 5, 5], work: { stock: async (_d, _a, item) => {
      if (item === 2n) throw new Error("fetch failed");
      return ++tries < 3 ? { acted: false, why: "vendor read failed: the vendor's store answered 503" } : done;
    } } });
    await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 1 });
    await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 2 });
    await noticesSettled();
    expect(tries).toBe(3);
    expect(await pending()).toBe(0);
    // Nothing to do is not a failure.
    tries = 0;
    configureNotices({ gatherMs: 1, retryMs: [5, 5, 5], work: { stock: async () => { tries++; return { acted: false, why: "vendor is in dry run" }; } } });
    await send(DOMAINS[0], "inventory_levels/update", { inventory_item_id: 3 });
    await noticesSettled();
    expect(tries).toBe(1);
  });

  it("what was answered but not done when the app stopped is done after the next start; what is a day old is not", async () => {
    await vendorStore(DOMAINS[0]);
    const row = (id: string, itemId: bigint | null, ago: number) => ({ id, shop, vendorDomain: DOMAINS[0], topic: itemId ? "inventory_levels/update" : "products/update", itemId, pending: true, receivedAt: new Date(Date.now() - ago) });
    await db.syncWebhookEvent.createMany({ data: [row("left-1", 7n, 60_000), row("left-2", 7n, 50_000), row("left-3", null, 1000), row("old", 8n, 25 * 3600_000)] });
    const items: bigint[] = []; let matched = 0;
    configureNotices({ gatherMs: 1, work: { stock: async (_d, _a, item) => { items.push(item); return done; }, catalogue: async () => { matched++; } } });
    expect(await resumeNotices(db)).toBe(3);
    await noticesSettled();
    expect(items).toEqual([7n]);
    expect(matched).toBe(1);
    expect(await pending()).toBe(0);
  });
});
