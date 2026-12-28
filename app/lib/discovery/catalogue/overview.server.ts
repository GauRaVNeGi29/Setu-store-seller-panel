/** Figures for the team's Catalogue page: how complete is the cleaned-up catalogue? Plain JSON only. */
import type { PrismaClient } from "@prisma/client";
import { syncUnderWay } from "./sync.server";

export type CatalogueOverview = {
  /** `interrupted`: a copy was cut off part-way and has to be started again. */
  sync: { running: boolean; interrupted: boolean; lastFullSyncAt: string | null; lastError: string | null; removed: number };
  products: number;
  available: number;
  /**
   * Share of available products with at least one value in each dimension, 0–100.
   * `of` is what the share is taken of: all available products, or for stone
   * only the jewellery, since nothing else can have one.
   */
  coverage: { dimension: string; products: number; of: number; percent: number }[];
  types: { category: string; type: string; products: number }[];
  sellers: { vendor: string; products: number; percent: number }[];
  topValues: { dimension: string; value: string; products: number }[];
  /** Available products the rules could not place: the list to review. */
  unplaced: { id: string; title: string; vendor: string; rawType: string }[];
  unplacedCount: number;
};

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

export async function catalogueOverview(db: PrismaClient, shop: string): Promise<CatalogueOverview> {
  const where = { shop, available: true };
  const [state, products, available, jewellery, types, sellers, unplaced, unplacedCount, coverageRows, topRows] = await Promise.all([
    db.catalogueSync.findUnique({ where: { shop } }),
    db.catalogueProduct.count({ where: { shop } }),
    db.catalogueProduct.count({ where }),
    db.catalogueProduct.count({ where: { ...where, category: "Jewellery" } }),
    db.catalogueProduct.groupBy({ by: ["category", "type"], where, _count: { _all: true } }),
    db.catalogueProduct.groupBy({ by: ["vendor"], where, _count: { _all: true } }),
    db.catalogueProduct.findMany({ where: { ...where, type: "Other" }, orderBy: { id: "desc" }, take: 25 }),
    db.catalogueProduct.count({ where: { ...where, type: "Other" } }),
    db.$queryRaw<{ dimension: string; products: bigint }[]>`
      SELECT a."dimension", count(DISTINCT a."productId") AS products
      FROM "CatalogueAttribute" a JOIN "CatalogueProduct" p ON p."shop" = a."shop" AND p."id" = a."productId"
      WHERE a."shop" = ${shop} AND p."available" AND NOT (a."dimension" IN ('category', 'type') AND a."value" = 'Other')
      GROUP BY a."dimension"`,
    db.$queryRaw<{ dimension: string; value: string; products: bigint }[]>`
      SELECT dimension, value, products FROM (
        SELECT a."dimension" AS dimension, a."value" AS value, count(*) AS products,
               row_number() OVER (PARTITION BY a."dimension" ORDER BY count(*) DESC, a."value") AS rank
        FROM "CatalogueAttribute" a JOIN "CatalogueProduct" p ON p."shop" = a."shop" AND p."id" = a."productId"
        WHERE a."shop" = ${shop} AND p."available" AND a."dimension" IN ('material', 'stone', 'style')
        GROUP BY a."dimension", a."value"
      ) ranked WHERE rank <= 8 ORDER BY dimension, products DESC`,
  ]);

  const order = ["category", "type", "material", "stone", "style", "price_band"];
  const byDimension = new Map(coverageRows.map((r) => [r.dimension, Number(r.products)]));

  return {
    sync: {
      running: syncUnderWay(state),
      interrupted: !!state?.running && !syncUnderWay(state),
      lastFullSyncAt: state?.lastFullSyncAt?.toISOString() ?? null,
      lastError: state?.lastError ?? null,
      removed: state?.removed ?? 0,
    },
    products,
    available,
    coverage: order.map((dimension) => {
      const of = dimension === "stone" ? jewellery : available;
      return { dimension, products: byDimension.get(dimension) ?? 0, of, percent: percent(byDimension.get(dimension) ?? 0, of) };
    }),
    types: types
      .map((t) => ({ category: t.category, type: t.type, products: t._count._all }))
      .sort((a, b) => a.category.localeCompare(b.category) || b.products - a.products),
    sellers: sellers
      .map((s) => ({ vendor: s.vendor || "(no vendor)", products: s._count._all, percent: percent(s._count._all, available) }))
      .sort((a, b) => b.products - a.products),
    topValues: topRows.map((r) => ({ dimension: r.dimension, value: r.value, products: Number(r.products) })),
    unplaced: unplaced.map((p) => ({ id: String(p.id), title: p.title, vendor: p.vendor, rawType: p.rawType })),
    unplacedCount,
  };
}
