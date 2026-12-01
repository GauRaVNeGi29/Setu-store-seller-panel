import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import { displayTitle, matchCatalogs, type CatalogVariant, type Match } from "./match";
import { setuCatalog, vendorCatalog } from "./catalog.server";
import type { Fetcher } from "./oauth.server";

/**
 * One matching run for one vendor: read both catalogues, pair what the
 * matcher can, and store the result.
 *
 *  - sku and barcode pairs arrive approved: the evidence is the identifier.
 *  - fuzzy pairs arrive proposed and wait for a person.
 *  - a decided row is never changed behind the team's back: variants already
 *    in a proposed or approved row sit the run out, and a rejected pair is
 *    never proposed again (a rejected variant may pair differently later).
 *
 * Reads only, on both stores. The unmapped lists go in the MatchRun row, so
 * the page can show what has no partner yet.
 */

export type MatchingDeps = {
  pullSetu: (shop: string, vendorName: string) => Promise<CatalogVariant[]>;
  pullVendor: (
    db: PrismaClient,
    app: VendorSyncApp,
    fetcher: Fetcher,
  ) => Promise<{ ok: true; variants: CatalogVariant[] } | { ok: false; reason: string; needsReinstall: boolean }>;
  fetcher: Fetcher;
};

const realDeps = (): MatchingDeps => ({
  pullSetu: setuCatalog,
  pullVendor: vendorCatalog,
  fetcher: fetch as unknown as Fetcher,
});

const UNMAPPED_CAP = 200;

export type MatchingOutcome =
  | {
      ok: true;
      runId: string;
      counts: { vendorVariants: number; setuVariants: number; newSku: number; newBarcode: number; newFuzzy: number; unmappedVendor: number; unmappedSetu: number };
    }
  | { ok: false; error: string };

export async function runMatching(
  db: PrismaClient,
  shop: string,
  vendorId: string,
  actor: string,
  deps: MatchingDeps = realDeps(),
): Promise<MatchingOutcome> {
  const vendor = await db.vendor.findFirst({ where: { id: vendorId, shop }, include: { syncApp: true } });
  if (!vendor) return { ok: false, error: "Unknown vendor." };
  if (!vendor.syncApp || vendor.syncApp.status !== "installed")
    return { ok: false, error: "The vendor's sync app isn't connected, so their catalogue can't be read." };

  const fromVendor = await deps.pullVendor(db, vendor.syncApp, deps.fetcher);
  if (!fromVendor.ok) return { ok: false, error: `Reading the vendor's catalogue failed: ${fromVendor.reason}` };
  let fromSetu: CatalogVariant[];
  try {
    fromSetu = await deps.pullSetu(shop, vendor.vendorName);
  } catch (e) {
    return { ok: false, error: `Reading the Setu Store catalogue failed: ${e instanceof Error ? e.message : e}` };
  }

  // Variants already spoken for sit this run out.
  const existing = await db.variantMapping.findMany({ where: { shop, vendorId } });
  const heldV = new Set(existing.filter((m) => m.status !== "rejected").map((m) => m.vendorVariantId));
  const heldS = new Set(existing.filter((m) => m.status !== "rejected").map((m) => m.setuVariantId));
  const rejectedPairs = new Set(existing.filter((m) => m.status === "rejected").map((m) => `${m.vendorVariantId}:${m.setuVariantId}`));
  const rejectedByV = new Map(existing.filter((m) => m.status === "rejected").map((m) => [m.vendorVariantId, m.id]));
  const rejectedByS = new Map(existing.filter((m) => m.status === "rejected").map((m) => [m.setuVariantId, m.id]));

  const result = matchCatalogs(
    fromVendor.variants.filter((v) => !heldV.has(v.variantId)),
    fromSetu.filter((s) => !heldS.has(s.variantId)),
  );

  const counts = { newSku: 0, newBarcode: 0, newFuzzy: 0 };
  for (const m of result.matches) {
    if (rejectedPairs.has(`${m.vendor.variantId}:${m.setu.variantId}`)) continue; // the team said no once already
    // A differently-paired rejected row is replaced; its variant gets a new chance.
    const stale = [rejectedByV.get(m.vendor.variantId), rejectedByS.get(m.setu.variantId)].filter((x): x is string => !!x);
    if (stale.length) await db.variantMapping.deleteMany({ where: { id: { in: stale } } });
    await db.variantMapping.create({ data: rowOf(shop, vendorId, m) });
    if (m.method === "sku") counts.newSku += 1;
    else if (m.method === "barcode") counts.newBarcode += 1;
    else counts.newFuzzy += 1;
  }

  const unmapped = [
    ...result.unmatchedVendor.map((v) => ({ side: "vendor" as const, title: displayTitle(v), sku: v.sku })),
    ...result.unmatchedSetu.map((v) => ({ side: "setu" as const, title: displayTitle(v), sku: v.sku })),
  ].slice(0, UNMAPPED_CAP);

  const run = await db.matchRun.create({
    data: {
      shop,
      vendorId,
      vendorVariants: fromVendor.variants.length,
      setuVariants: fromSetu.length,
      ...counts,
      unmapped,
    },
  });
  await db.auditLog.create({
    data: { shop, actor, action: "sync.match.run", target: `vendor:${vendorId}`, detail: { ...counts, unmapped: unmapped.length } },
  });

  return {
    ok: true,
    runId: run.id,
    counts: {
      vendorVariants: fromVendor.variants.length,
      setuVariants: fromSetu.length,
      ...counts,
      unmappedVendor: result.unmatchedVendor.length,
      unmappedSetu: result.unmatchedSetu.length,
    },
  };
}

const rowOf = (shop: string, vendorId: string, m: Match) => ({
  shop,
  vendorId,
  vendorVariantId: m.vendor.variantId,
  vendorInventoryItemId: m.vendor.inventoryItemId,
  vendorSku: m.vendor.sku,
  vendorBarcode: m.vendor.barcode,
  vendorTitle: displayTitle(m.vendor),
  setuVariantId: m.setu.variantId,
  setuInventoryItemId: m.setu.inventoryItemId,
  setuSku: m.setu.sku,
  setuTitle: displayTitle(m.setu),
  matchMethod: m.method,
  confidence: m.confidence,
  ...(m.method === "fuzzy"
    ? { status: "proposed" as const }
    : { status: "approved" as const, decidedBy: "matcher", decidedAt: new Date() }),
});

/** The team's verdict on a proposed pair. Only proposed rows can be decided. */
export async function decideMapping(
  db: PrismaClient,
  shop: string,
  mappingId: string,
  verdict: "approved" | "rejected",
  actor: string,
): Promise<{ ok: boolean; error?: string }> {
  const updated = await db.variantMapping.updateMany({
    where: { id: mappingId, shop, status: "proposed" },
    data: { status: verdict, decidedBy: actor, decidedAt: new Date() },
  });
  if (updated.count !== 1) return { ok: false, error: "This pair was already decided or doesn't exist." };
  const row = await db.variantMapping.findUniqueOrThrow({ where: { id: mappingId } });
  await db.auditLog.create({
    data: {
      shop,
      actor,
      action: verdict === "approved" ? "sync.mapping.approved" : "sync.mapping.rejected",
      target: `vendor:${row.vendorId}`,
      detail: { vendorTitle: row.vendorTitle, setuTitle: row.setuTitle, confidence: row.confidence },
    },
  });
  return { ok: true };
}

/** What the matches page shows for one vendor. */
export async function mappingOverview(db: PrismaClient, shop: string, vendorId: string) {
  const rows = await db.variantMapping.findMany({
    where: { shop, vendorId },
    orderBy: [{ status: "asc" }, { confidence: "desc" }, { vendorTitle: "asc" }],
  });
  const lastRun = await db.matchRun.findFirst({ where: { shop, vendorId }, orderBy: { at: "desc" } });
  return {
    mappings: rows.map((r) => ({
      id: r.id,
      vendorTitle: r.vendorTitle,
      vendorSku: r.vendorSku,
      setuTitle: r.setuTitle,
      setuSku: r.setuSku,
      method: r.matchMethod,
      confidence: r.confidence,
      status: r.status,
      decidedBy: r.decidedBy,
    })),
    lastRun: lastRun
      ? {
          at: lastRun.at.toISOString(),
          vendorVariants: lastRun.vendorVariants,
          setuVariants: lastRun.setuVariants,
          unmapped: lastRun.unmapped as { side: "vendor" | "setu"; title: string; sku: string | null }[],
        }
      : null,
  };
}
