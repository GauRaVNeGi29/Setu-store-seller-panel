import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogVariant } from "../app/lib/sync/match";
import { decideMapping, mappingOverview, runMatching, type MatchingDeps } from "../app/lib/sync/matching.server";
import { sealSecret } from "../app/lib/sync/secrets.server";

const db = new PrismaClient();
const shop = "seller-panel-matching-test.myshopify.com";
const env = { SHOPIFY_API_SECRET: "server-secret-for-tests" };

afterAll(() => db.$disconnect());
beforeEach(async () => {
  await db.matchRun.deleteMany({ where: { shop } });
  await db.variantMapping.deleteMany({ where: { shop } });
  await db.vendorSyncApp.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
});

let nextId = 1000n;
const variant = (o: Partial<CatalogVariant> & { productTitle: string }): CatalogVariant => ({
  variantId: nextId++,
  inventoryItemId: nextId++,
  sku: null,
  barcode: null,
  variantTitle: "Default Title",
  options: [],
  available: null,
  ...o,
});

async function connectedVendor() {
  const vendor = await db.vendor.create({ data: { shop, vendorName: "Wear Zing", displayName: "Wear Zing" } });
  await db.vendorSyncApp.create({
    data: {
      shop, vendorId: vendor.id, vendorDomain: "wearzing-matching-test.myshopify.com",
      clientId: "client", clientSecretEnc: sealSecret("secret", env)!, clientSecretHint: "cret", status: "installed",
    },
  });
  return vendor;
}

const deps = (vendorSide: CatalogVariant[], setuSide: CatalogVariant[]): MatchingDeps => ({
  pullSetu: async () => setuSide,
  pullVendor: async () => ({ ok: true, variants: vendorSide }),
  fetcher: async () => ({ ok: true, status: 200, json: async () => ({}) }),
});

describe("running the matcher", () => {
  it("stores sku/barcode pairs approved, fuzzy proposed, and the unmapped report", async () => {
    const vendor = await connectedVendor();
    const vSku = variant({ productTitle: "Druzy Agate Ring", variantTitle: "Ocean", options: ["Ocean"], sku: "WZ-DAR-OCE" });
    const vBar = variant({ productTitle: "Brass Hoop Earrings", variantTitle: "Small", options: ["Small"], barcode: "890111" });
    const vFuz = variant({ productTitle: "Enamel Butterfly Studs", variantTitle: "18k Gold", options: ["18k Gold"] });
    const vOnly = variant({ productTitle: "Beaded Anklet", sku: "WZ-BA" });
    const sSku = variant({ productTitle: "Druzy Agate Ring", variantTitle: "Ocean", options: ["Ocean"], sku: "WZ-DAR-OCE" });
    const sBar = variant({ productTitle: "Hammered Brass Hoops", variantTitle: "Small", options: ["Small"], barcode: "890111" });
    const sFuz = variant({ productTitle: "Butterfly Enamel Stud Earrings", variantTitle: "Gold", options: ["Gold"] });
    const sOnly = variant({ productTitle: "Vintage Coin Necklace" });

    const r = await runMatching(db, shop, vendor.id, "admin:test", deps([vSku, vBar, vFuz, vOnly], [sSku, sBar, sFuz, sOnly]));
    expect(r).toMatchObject({ ok: true, counts: { newSku: 1, newBarcode: 1, newFuzzy: 1, unmappedVendor: 1, unmappedSetu: 1 } });

    const { mappings, lastRun } = await mappingOverview(db, shop, vendor.id);
    expect(mappings.filter((m) => m.status === "approved").map((m) => m.method).sort()).toEqual(["barcode", "sku"]);
    const fuzzy = mappings.find((m) => m.method === "fuzzy")!;
    expect(fuzzy.status).toBe("proposed");
    expect(lastRun!.unmapped.map((u) => u.side).sort()).toEqual(["setu", "vendor"]);
  });

  it("re-running changes nothing already decided or proposed", async () => {
    const vendor = await connectedVendor();
    const v = variant({ productTitle: "Ring", sku: "R1" });
    const s = variant({ productTitle: "Ring", sku: "R1" });
    const d = deps([v], [s]);
    await runMatching(db, shop, vendor.id, "admin:test", d);
    const again = await runMatching(db, shop, vendor.id, "admin:test", d);
    expect(again).toMatchObject({ ok: true, counts: { newSku: 0, newBarcode: 0, newFuzzy: 0 } });
    expect(await db.variantMapping.count({ where: { shop } })).toBe(1);
  });

  it("refuses when the vendor app isn't connected, and stores nothing on a failed read", async () => {
    const vendor = await db.vendor.create({ data: { shop, vendorName: "No App", displayName: "No App" } });
    expect(await runMatching(db, shop, vendor.id, "admin:test", deps([], []))).toMatchObject({ ok: false });

    const connected = await connectedVendor();
    const failing: MatchingDeps = { ...deps([], []), pullVendor: async () => ({ ok: false, reason: "timeout", needsReinstall: false }) };
    expect(await runMatching(db, shop, connected.id, "admin:test", failing)).toMatchObject({ ok: false, error: expect.stringContaining("timeout") });
    expect(await db.variantMapping.count({ where: { shop } })).toBe(0);
    expect(await db.matchRun.count({ where: { shop } })).toBe(0);
  });
});

describe("deciding proposed pairs", () => {
  async function withProposal() {
    const vendor = await connectedVendor();
    const v = variant({ productTitle: "Enamel Butterfly Studs", options: ["18k Gold"] });
    const s = variant({ productTitle: "Butterfly Enamel Stud Earrings", options: ["Gold"] });
    await runMatching(db, shop, vendor.id, "admin:test", deps([v], [s]));
    const row = await db.variantMapping.findFirstOrThrow({ where: { shop, status: "proposed" } });
    return { vendor, row, v, s };
  }

  it("approve and reject record who decided; a decided pair can't be decided again", async () => {
    const { row } = await withProposal();
    expect(await decideMapping(db, shop, row.id, "approved", "admin:harsh@test")).toMatchObject({ ok: true });
    const saved = await db.variantMapping.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved.status).toBe("approved");
    expect(saved.decidedBy).toBe("admin:harsh@test");
    expect(await decideMapping(db, shop, row.id, "rejected", "admin:other")).toMatchObject({ ok: false });
  });

  it("a rejected pair is never proposed again, but its variants may pair differently", async () => {
    const { vendor, row, v, s } = await withProposal();
    await decideMapping(db, shop, row.id, "rejected", "admin:harsh@test");

    // Same two catalogues: the rejected pair must not come back.
    const again = await runMatching(db, shop, vendor.id, "admin:test", deps([v], [s]));
    expect(again).toMatchObject({ ok: true, counts: { newFuzzy: 0 } });
    expect(await db.variantMapping.count({ where: { shop, status: "rejected" } })).toBe(1);

    // A better partner appears (same SKU): the stale rejected rows give way.
    const vWithSku = { ...v, sku: "BES-1" };
    const sNew = variant({ productTitle: "Butterfly Studs", options: ["Gold"], sku: "BES-1" });
    const r = await runMatching(db, shop, vendor.id, "admin:test", deps([vWithSku], [sNew, s]));
    expect(r).toMatchObject({ ok: true, counts: { newSku: 1 } });
    const rows = await db.variantMapping.findMany({ where: { shop, vendorVariantId: v.variantId } });
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe("approved");
    expect(rows[0].setuVariantId).toBe(sNew.variantId);
  });
});
