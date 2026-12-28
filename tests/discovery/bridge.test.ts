/**
 * Runs the real bridge script (extensions/setu-vendor-details/assets/setu-tracking.js)
 * in a simulated browser page and checks what it hands to the pixel.
 */
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { EVENT_NAMES } from "../../app/lib/discovery/ingest/schema";

const CODE = readFileSync(new URL("../../extensions/setu-vendor-details/assets/setu-tracking.js", import.meta.url), "utf8");
const VID = "11111111-1111-4111-8111-111111111111";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Published = { name: string; data: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

function page(options: { pageType?: string; consent?: boolean; body?: string } = {}) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <script data-setu-tracking data-page-type="${options.pageType ?? "index"}" data-proxy="/apps/setu-seller"></script>
      ${options.body ?? ""}
    </body></html>`,
    { url: "https://seller-panel-dev.myshopify.com/", runScripts: "outside-only" },
  );
  const { window } = dom;
  const published: Published[] = [];
  const fetched: { url: string; init: RequestInit }[] = [];
  Object.assign(window, {
    Shopify: {
      analytics: { publish: (name: string, data: Record<string, unknown>) => published.push({ name, data }) },
      customerPrivacy: { analyticsProcessingAllowed: () => options.consent ?? true },
    },
    fetch: (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return Promise.resolve({ ok: true });
    },
  });
  window.eval(CODE);

  const fire = (type: string, props: Record<string, unknown>) =>
    window.document.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), props));
  const click = (selector: string) =>
    window.document.querySelector(selector)!.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  return { window, published, fetched, fire, click };
}

describe("bridge script", () => {
  it("search results page: forwards the query, filters, sort order and result count", async () => {
    const { published, fire } = page({ pageType: "search" });
    fire("shopify:search:update", {
      search: {
        query: "silver ring",
        sortKey: "PRICE",
        productFilters: [
          { productVendor: "Urban Store" },
          { price: { min: 500, max: 2000 } },
          { variantOption: { name: "Plating", value: "18k Gold" } },
          { taxonomyMetafield: { key: "jewelry-material", value: "silver" } },
        ],
      },
      promise: Promise.resolve({ totalCount: 12 }),
    });
    await wait(30);
    expect(published).toEqual([
      {
        name: "setu:search_update",
        data: {
          query: "silver ring",
          sortKey: "PRICE",
          predictive: false,
          resultCount: 12,
          filters: [
            { k: "vendor", v: "Urban Store" },
            { k: "price", v: "500-2000" },
            { k: "option:Plating", v: "18k Gold" },
            { k: "attribute:jewelry-material", v: "silver" },
          ],
        },
      },
    ]);
  });

  it("predictive search: keeps only where the typing stops", async () => {
    const { published, fire } = page({ pageType: "index" });
    for (const query of ["s", "si", "silver"]) {
      fire("shopify:search:update", { search: { query }, promise: Promise.resolve({ totalCount: 4 }) });
      await wait(50);
    }
    expect(published).toHaveLength(0);
    await wait(1000);
    expect(published).toHaveLength(1);
    expect(published[0].data).toMatchObject({ query: "silver", predictive: true, resultCount: 4 });
  });

  it("collection filters and sorting", async () => {
    const { published, fire } = page({ pageType: "collection" });
    fire("shopify:collection:update", {
      collection: { id: "gid://shopify/Collection/55", handle: "earrings", productsCount: 800 },
      productFilters: [{ productType: "Stud Earring" }, { available: true }],
      sortKey: "CREATED",
    });
    expect(published).toEqual([
      {
        name: "setu:collection_update",
        data: {
          collectionId: "gid://shopify/Collection/55",
          handle: "earrings",
          sortKey: "CREATED",
          filters: [
            { k: "type", v: "Stud Earring" },
            { k: "available", v: "true" },
          ],
        },
      },
    ]);
  });

  it("variant choice: waits for the chosen variant", async () => {
    const { published, fire } = page({ pageType: "product" });
    fire("shopify:product:select", {
      product: { id: "7513594", title: "Round Crystal Ring", handle: "round-crystal-ring" },
      selectedOptions: [{ name: "Plating", value: "Silver" }],
      promise: Promise.resolve({ variant: { id: "99" } }),
    });
    await wait(30);
    expect(published[0]).toEqual({
      name: "setu:variant_selected",
      data: { productId: "7513594", handle: "round-crystal-ring", options: [{ name: "Plating", value: "Silver" }], variantId: "99" },
    });
  });

  it("product card clicks carry the product, the list and the position", () => {
    const { published, click } = page({
      pageType: "collection",
      body: `<ul class="product-grid">
        <li><product-card data-product-id="1"><a href="/products/a"><img id="first"></a></product-card></li>
        <li><product-card data-product-id="2"><a href="/products/b"><span id="second">B</span></a></product-card></li>
      </ul>`,
    });
    click("#second");
    expect(published).toEqual([{ name: "setu:product_clicked", data: { productId: "2", list: "collection", position: 2 } }]);
  });

  it("clicks inside our own carousel are reported as recommendation clicks", () => {
    const { published, click } = page({
      body: `<div data-setu-rec="home_for_you" data-request-id="req-1">
        <product-card data-product-id="7"><a href="/products/x" id="x">X</a></product-card>
        <product-card data-product-id="8"><a href="/products/y" id="y">Y</a></product-card>
      </div>`,
    });
    click("#y");
    expect(published).toEqual([
      { name: "setu:rec_clicked", data: { productId: "8", placement: "home_for_you", requestId: "req-1", position: 2 } },
    ]);
  });

  it("menu clicks are reported with the path only", () => {
    const { published, click } = page({ body: `<header><a id="nav" href="/collections/rings?sort_by=price">Rings</a></header>` });
    click("#nav");
    expect(published).toEqual([{ name: "setu:nav_clicked", data: { to: "/collections/rings" } }]);
  });

  it("publishes nothing when the visitor has not consented", async () => {
    const { published, fire, click } = page({
      pageType: "search",
      consent: false,
      body: `<product-card data-product-id="1"><a href="/products/a" id="a">A</a></product-card>`,
    });
    fire("shopify:search:update", { search: { query: "ring" }, promise: Promise.resolve({ totalCount: 1 }) });
    fire("shopify:collection:update", { collection: { handle: "x" } });
    click("#a");
    await wait(30);
    expect(published).toHaveLength(0);
  });

  it("only publishes event names the server accepts", async () => {
    const { published, fire, click } = page({
      pageType: "search",
      body: `<header><a id="nav" href="/x">X</a></header>
        <product-card data-product-id="1"><a href="/products/a" id="a">A</a></product-card>
        <div data-setu-rec="p"><product-card data-product-id="2"><a href="/products/b" id="b">B</a></product-card></div>`,
    });
    fire("shopify:search:update", { search: { query: "ring" }, promise: Promise.resolve(null) });
    fire("shopify:collection:update", { collection: { handle: "x" } });
    fire("shopify:product:select", { product: { id: "1" }, selectedOptions: [], promise: Promise.resolve(null) });
    click("#nav");
    click("#a");
    click("#b");
    await wait(30);
    expect(published.length).toBe(6);
    for (const { name } of published) expect(EVENT_NAMES.has(name)).toBe(true);
  });

  it("consent withdrawn: asks the app to erase the visitor and removes our cookies", () => {
    const { window, fetched } = page();
    window.document.cookie = `_setu_vid=${VID}; path=/`;
    window.document.cookie = `_setu_sid=${VID}; path=/`;
    window.localStorage.setItem("_setu_vid", VID);

    window.document.dispatchEvent(
      new window.CustomEvent("visitorConsentCollected", { detail: { analyticsAllowed: false, preferencesAllowed: true } }),
    );

    expect(fetched).toHaveLength(1);
    expect(fetched[0].url).toBe("/apps/setu-seller/visitor");
    expect(fetched[0].init.method).toBe("POST");
    expect(JSON.parse(String(fetched[0].init.body))).toEqual({ vid: VID });
    expect(window.document.cookie).not.toContain("_setu_vid");
    expect(window.document.cookie).not.toContain("_setu_sid");
    expect(window.localStorage.getItem("_setu_vid")).toBeNull();
  });

  it("consent granted: nothing is erased", () => {
    const { window, fetched } = page();
    window.document.cookie = `_setu_vid=${VID}; path=/`;
    window.document.dispatchEvent(
      new window.CustomEvent("visitorConsentCollected", { detail: { analyticsAllowed: true, preferencesAllowed: true } }),
    );
    expect(fetched).toHaveLength(0);
    expect(window.document.cookie).toContain("_setu_vid");
  });
});
