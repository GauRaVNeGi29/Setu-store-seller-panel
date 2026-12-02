import { describe, expect, it } from "vitest";
import { cleanShopifyDomain } from "../app/lib/vendors/fields";

describe("the vendor's Shopify store address", () => {
  it("is normalised to <name>.myshopify.com from every way people write it", () => {
    for (const given of [
      "setu-store-20",
      "setu-store-20.myshopify.com",
      "SETU-STORE-20.MYSHOPIFY.COM",
      "https://setu-store-20.myshopify.com",
      "https://setu-store-20.myshopify.com/admin",
      "http://www.setu-store-20.myshopify.com/",
      "https://admin.shopify.com/store/setu-store-20",
    ]) {
      expect(cleanShopifyDomain(given), given).toEqual({ value: "setu-store-20.myshopify.com" });
    }
  });
  it("is optional", () => {
    expect(cleanShopifyDomain("")).toEqual({ value: "" });
    expect(cleanShopifyDomain("   ")).toEqual({ value: "" });
  });
  it("refuses a custom domain and anything that isn't a store name", () => {
    for (const bad of ["setustore.com", "https://setustore.com", "wearzing.co.in", "not a store!", "my_store"]) {
      const r = cleanShopifyDomain(bad);
      expect(r.value, bad).toBe("");
      expect(r.error, bad).toContain(".myshopify.com");
    }
  });
});
