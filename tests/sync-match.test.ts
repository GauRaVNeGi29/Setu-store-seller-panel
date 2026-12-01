import { describe, expect, it } from "vitest";
import { matchCatalogs, normalise, sameOptions, titleScore, type CatalogVariant } from "../app/lib/sync/match";

let nextId = 1n;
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

describe("normalisation", () => {
  it("drops case, punctuation and plurals", () => {
    expect(normalise("Enamel Butterfly Studs")).toBe("enamel butterfly stud");
    expect(normalise("Butterfly  enamel-stud, earrings!")).toBe("butterfly enamel stud earring");
  });
  it("drops purity markers, so 18k Gold equals Gold", () => {
    expect(normalise("18k Gold")).toBe("gold");
    expect(normalise("925 Sterling Silver")).toBe("silver");
  });
});

describe("title score and options", () => {
  it("scores reordered titles high", () => {
    expect(titleScore("Enamel Butterfly Studs", "Butterfly Enamel Stud Earrings")).toBeGreaterThanOrEqual(80);
  });
  it("scores unrelated titles low", () => {
    expect(titleScore("Beaded Anklet", "Vintage Coin Necklace")).toBeLessThan(50);
  });
  it("matches options in any order, ignoring Default Title", () => {
    const a = variant({ productTitle: "A", options: ["18k Gold", "Small"] });
    const b = variant({ productTitle: "B", options: ["small", "Gold"] });
    expect(sameOptions(a, b)).toBe(true);
    const c = variant({ productTitle: "C", options: ["Default Title"] });
    const d = variant({ productTitle: "D", options: [] });
    expect(sameOptions(c, d)).toBe(true);
    expect(sameOptions(a, c)).toBe(false);
  });
});

describe("matching the catalogues", () => {
  it("pairs by SKU, then barcode, then fuzzy; the rest stays unmatched", () => {
    const vendor = [
      variant({ productTitle: "Druzy Agate Ring", variantTitle: "Ocean", options: ["Ocean"], sku: "WZ-DAR-OCE" }),
      variant({ productTitle: "Brass Hoop Earrings", variantTitle: "Small", options: ["Small"], barcode: "8901111000073" }),
      variant({ productTitle: "Enamel Butterfly Studs", variantTitle: "18k Gold", options: ["18k Gold"] }),
      variant({ productTitle: "Beaded Anklet", variantTitle: "Indigo", options: ["Indigo"], sku: "WZ-BA-IND" }),
    ];
    const setu = [
      variant({ productTitle: "Druzy Agate Ring", variantTitle: "Ocean", options: ["Ocean"], sku: "wz-dar-oce" }), // case differs
      variant({ productTitle: "Hammered Brass Hoops", variantTitle: "Small", options: ["Small"], barcode: "8901111000073" }),
      variant({ productTitle: "Butterfly Enamel Stud Earrings", variantTitle: "Gold", options: ["Gold"] }),
      variant({ productTitle: "Vintage Coin Necklace", sku: "WZ-VCN-001" }),
    ];
    const r = matchCatalogs(vendor, setu);
    expect(r.matches.map((m) => m.method).sort()).toEqual(["barcode", "fuzzy", "sku"]);
    const fuzzy = r.matches.find((m) => m.method === "fuzzy")!;
    expect(fuzzy.vendor.productTitle).toBe("Enamel Butterfly Studs");
    expect(fuzzy.confidence).toBeGreaterThanOrEqual(50);
    expect(r.unmatchedVendor.map((v) => v.productTitle)).toEqual(["Beaded Anklet"]);
    expect(r.unmatchedSetu.map((v) => v.productTitle)).toEqual(["Vintage Coin Necklace"]);
  });

  it("never pairs on an ambiguous SKU or barcode", () => {
    const vendor = [
      variant({ productTitle: "Ring A", sku: "DUP" }),
      variant({ productTitle: "Ring B", sku: "DUP" }),
    ];
    const setu = [variant({ productTitle: "Ring A", sku: "DUP" })];
    const r = matchCatalogs(vendor, setu);
    expect(r.matches.filter((m) => m.method === "sku")).toEqual([]);
  });

  it("fuzzy is one-to-one, best score first, and needs matching options", () => {
    const vendor = [
      variant({ productTitle: "Silver Moon Ring", options: ["6"] }),
      variant({ productTitle: "Silver Moon Ring", options: ["7"] }),
    ];
    const setu = [
      variant({ productTitle: "Moon Ring Silver", options: ["7"] }),
      variant({ productTitle: "Moon Ring in Silver", options: ["6"] }),
    ];
    const r = matchCatalogs(vendor, setu);
    expect(r.matches.length).toBe(2);
    for (const m of r.matches) expect(m.vendor.options).toEqual(m.setu.options);
  });
});
