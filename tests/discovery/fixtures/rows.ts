import type { Prisma } from "@prisma/client";

/** A row of the catalogue copy, on sale, with made-up values where a test does not care. */
export const catalogueRow = (shop: string, id: bigint, title: string, over: Partial<Prisma.CatalogueProductUncheckedCreateInput> = {}): Prisma.CatalogueProductUncheckedCreateInput => ({
  shop, id, title, handle: `p-${id}`, vendor: "Ashnur", rawType: "", status: "ACTIVE", published: true, available: true, minPrice: "100.00", currency: "INR",
  category: "Home & Living", type: "Candles", shopifyCreatedAt: new Date("2026-12-01T00:00:00Z"), shopifyUpdatedAt: new Date("2026-12-01T00:00:00Z"), publishedAt: new Date("2026-12-01T00:00:00Z"), ...over,
});
