/**
 * The storefront row: the card snippet, the app block around it, and the
 * Liquid the server sends for the recommended products.
 */
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { MAX_CARDS, cardsLiquid } from "../../app/lib/discovery/reco/cards.server";
import { SECTION_KEYS, type Reco, type Section } from "../../app/lib/discovery/reco/rank";
import { blockSchema, mockProduct, read, render, renderBlock } from "./fixtures/liquid";

const dom = (html: string) => new JSDOM(`<body>${html}</body>`).window.document;
const item = (id: number, over: Partial<Reco> = {}): Reco => ({ id: String(id), handle: `p-${id}`, title: `Product ${id}`, vendor: "Art Palace", type: "Rings", source: "personal", score: 1, reason: "", ...over });
const section = (items: Reco[], over: Partial<Section> = {}): Section => ({ key: "for_you", title: "Recommended for you", items, ...over });

describe("product card", () => {
  const card = (product: unknown) => dom(render(`{% render 'setu-rec-card', product: product %}`, { product })).querySelector("a")!;

  it("links to the product and carries what click and view tracking need", () => {
    const a = card(mockProduct(7, { title: "Turquoise Ring", vendor: "Art Palace" }));
    expect(a.getAttribute("href")).toBe("/products/p-7");
    expect(a.hasAttribute("data-setu-rec-item")).toBe(true);
    expect(a.getAttribute("data-product-id")).toBe("7");
    expect(a.querySelector(".setu-rec__title")!.textContent).toBe("Turquoise Ring");
    expect(a.querySelector(".setu-rec__vendor")!.textContent).toBe("Art Palace");
    expect(a.querySelector(".setu-rec__price")!.textContent!.trim()).toBe("Rs. 1299.00");
  });

  it("gives the image a size, so the row does not jump when it loads, and a description", () => {
    const img = card(mockProduct(7, { title: "Turquoise Ring" })).querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://cdn.shopify.com/p-7.jpg?width=480");
    expect(img.getAttribute("srcset")).toContain("?width=240 240w");
    expect(img.getAttribute("width")).toBe("1200");
    expect(img.getAttribute("height")).toBe("1200");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("alt")).toBe("Turquoise Ring"); // the title, when the image has no description of its own
    expect(card(mockProduct(7, { featured_image: null })).querySelector("img")).toBeNull();
  });

  it("shows 'From' for a range of prices, and the retail price as MSRP like the theme's cards", () => {
    expect(card(mockProduct(7, { price_varies: true })).querySelector(".setu-rec__price")!.textContent!.trim()).toBe("From Rs. 1299.00");
    const reduced = card(mockProduct(7, { compare_at_price: 159900 })).querySelector(".setu-rec__price")!;
    expect(reduced.textContent!.trim()).toBe("Rs. 1299.00 MSRP Rs. 1599.00");
    expect(reduced.querySelector(".setu-rec__msrp")!.textContent).toBe("MSRP Rs. 1599.00");
    expect(card(mockProduct(7, { compare_at_price: 129900 })).querySelector(".setu-rec__msrp")).toBeNull(); // not when it is no higher
    // Amounts are marked the way currency converters look for them.
    expect([...reduced.querySelectorAll(".money")].map((el) => el.textContent)).toEqual(["Rs. 1299.00", "Rs. 1599.00"]);
  });

  it("reads like the theme's cards: picture, title, price, seller", () => {
    const a = card(mockProduct(7));
    expect([...a.children].map((el) => el.className)).toEqual(["setu-rec__media", "setu-rec__title", "setu-rec__price", "setu-rec__vendor"]);
  });

  it("cannot be broken by a title with markup in it", () => {
    const a = card(mockProduct(7, { title: `Ring "Aurora" <script>alert(1)</script>`, vendor: "A & B" }));
    expect(a.querySelector("script")).toBeNull();
    expect(a.querySelector(".setu-rec__title")!.textContent).toBe(`Ring "Aurora" <script>alert(1)</script>`);
    expect(a.querySelector(".setu-rec__vendor")!.textContent).toBe("A & B");
  });
});

describe("the server's answer for a row", () => {
  const products = { "p-1": mockProduct(1), "p-2": mockProduct(2, { available: false }), "p-3": mockProduct(3, { vendor: "Ashnur" }) };
  const answer = (s: Section | null, requestId: string | null = "11111111-1111-4111-8111-111111111111") =>
    dom(render(cardsLiquid(s, { requestId, profileVersion: "6.abc" }), { all_products: products })).querySelector("[data-setu-rec-result]")!;

  it("names the products; Shopify fills in the cards, in order, leaving out what is no longer on sale", () => {
    const result = answer(section([item(3), item(1), item(2), item(99)]));
    expect([...result.querySelectorAll("[data-setu-rec-item]")].map((a) => a.getAttribute("data-product-id"))).toEqual(["3", "1"]); // 2 sold out, 99 gone
    expect(result.getAttribute("data-request-id")).toBe("11111111-1111-4111-8111-111111111111");
    expect(result.getAttribute("data-title")).toBe("Recommended for you");
    expect(result.getAttribute("data-section")).toBe("for_you");
    expect(result.querySelector(".setu-rec__vendor")!.textContent).toBe("Ashnur");
  });

  it("holds no price, title or image of its own: only handles", () => {
    const liquid = cardsLiquid(section([item(1, { title: "Secret title" })]), { requestId: null, profileVersion: "0.0" });
    expect(liquid).toContain("all_products['p-1']");
    expect(liquid).not.toContain("Secret title");
    expect(liquid).not.toMatch(/\d+\.\d\d/);
    expect(liquid).not.toContain("comment"); // the snippet's note to developers is not sent to every visitor
  });

  it("is safe against odd handles and titles", () => {
    const liquid = cardsLiquid(section([item(1, { handle: "x'] %}{{ shop.secret }}" }), item(3)], { title: `Popular in "Rings" {{ shop.name }} {% x %}` }), { requestId: null, profileVersion: "0.0" });
    expect(liquid).not.toContain("shop.secret");
    const result = dom(render(liquid, { all_products: products, shop: { name: "LEAK" } })).querySelector("[data-setu-rec-result]")!;
    expect(result.querySelectorAll("[data-setu-rec-item]")).toHaveLength(1);
    expect(result.getAttribute("data-title")).toContain(`Popular in "Rings"`);
    expect(result.outerHTML).not.toContain("LEAK");
  });

  it("lets Shopify write a logged-in customer's first name into the heading, and never sees it itself", () => {
    const named = section([item(1)], { title: "Picked for you", titleWithName: `Picked for you, {name} & "co"` });
    const liquid = cardsLiquid(named, { requestId: null, profileVersion: "0.0" });
    expect(liquid).toContain("customer.first_name | escape");
    const title = (customer?: { first_name: string | null }) =>
      dom(render(liquid, { all_products: products, customer })).querySelector("[data-setu-rec-result]")!.getAttribute("data-title");
    expect(title({ first_name: "Priya" })).toBe(`Picked for you, Priya & "co"`);
    expect(title({ first_name: `<b>"Q"</b>` })).toBe(`Picked for you, <b>"Q"</b> & "co"`); // as text, whatever the name holds
    expect(title({ first_name: "" })).toBe("Picked for you");
    expect(title({ first_name: null })).toBe("Picked for you");
    expect(title(undefined)).toBe("Picked for you"); // not logged in after all
    // A heading without a place for the name stays plain text.
    expect(cardsLiquid(section([item(1)], { title: "Welcome back" }), { requestId: null, profileVersion: "0.0" })).not.toContain("customer");
  });

  it("stays within what Liquid can look up in one page, and says plainly when there is nothing", () => {
    const many = cardsLiquid(section(Array.from({ length: 30 }, (_, i) => item(i + 1))), { requestId: null, profileVersion: "0.0" });
    expect(many.match(/all_products\[/g)).toHaveLength(MAX_CARDS);
    for (const empty of [cardsLiquid(null, { requestId: null, profileVersion: "0.0" }), cardsLiquid(section([]), { requestId: null, profileVersion: "0.0" })]) {
      expect(dom(empty).querySelector("[data-setu-rec-result][data-empty]")).not.toBeNull();
    }
  });
});

describe("app block", () => {
  const row = (html: string) => dom(html).querySelector(".setu-rec")!;

  it("asks for the list that fits the page it is on", () => {
    const on = (page_type: string, scope: Record<string, unknown> = {}) => {
      const el = row(renderBlock({}, { request: { page_type, design_mode: false }, ...scope }));
      return [el.getAttribute("data-setu-rec"), el.getAttribute("data-list"), el.querySelector("[data-heading]")!.textContent];
    };
    expect(on("index")).toEqual(["home", "for_you", "Recommended for you"]);
    expect(on("product", { product: mockProduct(7) })).toEqual(["product", "similar", "Similar products"]);
    expect(on("collection", { collection: { title: "Candles" } })).toEqual(["collection", "popular", "Popular right now"]);
    expect(on("cart")).toEqual(["cart", "complementary", "Goes well with this"]);
    expect(on("search")).toEqual(["search", "search", "Related to your searches"]);
    expect(on("page")).toEqual(["home", "for_you", "Recommended for you"]);
  });

  it("tells the script what the page is about", () => {
    const product = row(renderBlock({}, { request: { page_type: "product" }, product: mockProduct(7) }));
    expect(product.getAttribute("data-product")).toBe("7");
    const collection = row(renderBlock({}, { request: { page_type: "collection" }, collection: { title: `Rings & "Bands"` } }));
    expect(collection.getAttribute("data-collection-title")).toBe(`Rings & "Bands"`);
    const cart = row(renderBlock({}, { request: { page_type: "cart" }, cart: { items: [{ product_id: 5 }, { product_id: 9 }, { product_id: 5 }] } }));
    expect(cart.getAttribute("data-cart")).toBe("5,9");
    expect(row(renderBlock({}, { request: { page_type: "cart" } })).getAttribute("data-cart")).toBe(""); // an empty cart is still said
    const home = row(renderBlock());
    for (const attr of ["data-product", "data-collection-title", "data-cart"]) expect(home.hasAttribute(attr)).toBe(false);
    expect(home.getAttribute("data-proxy")).toBe("/apps/setu-seller");
    expect(home.getAttribute("data-limit")).toBe("12");
    expect(home.hasAttribute("data-loading")).toBe(true);
    expect(home.getAttribute("data-shopify-editor-block")).toBe("abc");
  });

  it("honours the merchant's choices: list, heading, size, seller name", () => {
    const el = row(renderBlock({ list: "new", heading: "Just landed", limit: 6, show_vendor: false }));
    expect(el.getAttribute("data-list")).toBe("new");
    expect(el.querySelector("[data-heading]")!.textContent).toBe("Just landed");
    expect(el.hasAttribute("data-own-heading")).toBe(true);
    expect(el.getAttribute("data-limit")).toBe("6");
    expect(el.classList.contains("setu-rec--no-vendor")).toBe(true);
    expect(row(renderBlock()).hasAttribute("data-own-heading")).toBe(false);
  });

  it("can be several lines instead of one: four products a line, as many lines as the team chose", () => {
    const fallback = { products: Array.from({ length: 20 }, (_, i) => mockProduct(i + 1)) };
    // One setting decides it: the number of lines. (It used to take two, and setting only the lines did nothing.)
    const grid = row(renderBlock({ lines: 4, limit: 6, fallback_collection: fallback }));
    expect(grid.classList.contains("setu-rec--grid")).toBe(true);
    expect(grid.getAttribute("style")).toContain("--setu-rec-lines: 4");
    expect(grid.getAttribute("data-limit")).toBe("16"); // 4 lines of 4, not the one-line setting
    expect(grid.querySelectorAll("[data-track] [data-setu-rec-item]")).toHaveLength(16);
    expect(row(renderBlock({ lines: 2 })).getAttribute("data-limit")).toBe("8");
    expect(row(renderBlock({ lines: 3 })).getAttribute("style")).toContain("--setu-rec-lines: 3");

    const line = row(renderBlock({ lines: 1, limit: 6 }));
    expect(line.classList.contains("setu-rec--grid")).toBe(false);
    expect(line.getAttribute("data-limit")).toBe("6");
    expect(line.hasAttribute("style")).toBe(false);

    const css = read("assets/setu-recs.css").replace(/\s+/g, " ");
    expect(css).toMatch(/\.setu-rec--grid \.setu-rec__track \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    expect(css).toMatch(/@media \(min-width: 750px\) \{ \.setu-rec--grid \.setu-rec__track \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/);
    expect(css).toMatch(/\.setu-rec--grid \.setu-rec__arrow \{ display: none; \}/);
    // The largest grid still fits what Liquid can look up in one answer.
    const lines = blockSchema().settings.find((s) => s.id === "lines") as unknown as { min: number; max: number; default: number };
    expect(lines.max * 4).toBeLessThanOrEqual(MAX_CARDS);
    expect([lines.min, lines.default]).toEqual([1, 1]); // a block added earlier stays one line until the team changes it
  });

  it("has a row for what the visitor ordered or put in the cart before", () => {
    const el = row(renderBlock({ list: "again" }));
    expect([el.getAttribute("data-list"), el.querySelector("[data-heading]")!.textContent]).toEqual(["again", "Pick up where you left off"]);
  });

  it("shows the fallback collection's products straight away, as the same cards", () => {
    const fallback = { products: [mockProduct(1), mockProduct(2, { available: false }), mockProduct(3), mockProduct(4)] };
    const el = row(renderBlock({ fallback_collection: fallback, limit: 3 }));
    expect([...el.querySelectorAll("[data-track] [data-setu-rec-item]")].map((a) => a.getAttribute("data-product-id"))).toEqual(["1", "3"]);
    expect(row(renderBlock()).querySelectorAll("[data-setu-rec-item]")).toHaveLength(0);
  });

  it("puts the arrows over the row, and the heading in the theme's section-heading style", () => {
    const el = row(renderBlock());
    expect(el.querySelector("[data-heading]")!.classList.contains("h2")).toBe(true);
    const viewport = el.querySelector(".setu-rec__viewport")!;
    expect(viewport.querySelector("[data-track]")).not.toBeNull();
    expect([...viewport.querySelectorAll("button[data-setu-rec-step]")].map((b) => [b.getAttribute("data-setu-rec-step"), b.getAttribute("type"), b.getAttribute("aria-label")])).toEqual([
      ["-1", "button", "Previous products"],
      ["1", "button", "More products"],
    ]);
  });

  it("takes the full width inside the theme's block section, and no picture or title can widen the row", () => {
    // Found on the dev store: the theme (Dwell) puts app blocks in a column that hugs its content.
    // The row was as wide as its heading, then thousands of pixels wide once the pictures arrived.
    const css = read("assets/setu-recs.css").replace(/\s+/g, " ");
    expect(css).toMatch(/\.shopify-app-block:has\(> \.setu-rec\) \{ width: 100%; min-width: 0; align-self: stretch; \}/);
    expect(css).toMatch(/\.setu-rec__card \{[^}]*contain: inline-size;/);
    expect(css).toMatch(/\.section--page-width > \.custom-section-content:has\(\.setu-rec\) \{ grid-column: 2 \/ 4; \}/);
  });

  it("explains itself in the theme editor only", () => {
    expect(row(renderBlock({}, { request: { page_type: "index", design_mode: true } })).querySelector(".setu-rec__note")).not.toBeNull();
    expect(row(renderBlock()).querySelector(".setu-rec__note")).toBeNull();
  });

  it("has a schema the theme editor accepts", () => {
    const schema = blockSchema();
    expect(schema.name.length).toBeLessThanOrEqual(25);
    expect(schema).toMatchObject({ target: "section", javascript: "setu-recs.js", stylesheet: "setu-recs.css" });
    expect(schema.settings.map((s) => s.id)).toEqual(["list", "heading", "lines", "limit", "fallback_collection", "show_vendor"]);
    // Every list the server knows can be chosen, and nothing else.
    expect(schema.settings[0].options!.map((o) => o.value).sort()).toEqual(["auto", ...SECTION_KEYS].sort());
    for (const asset of ["setu-recs.js", "setu-recs.css", "setu-tracking.js"]) {
      const size = statSync(fileURLToPath(new URL(`../../extensions/setu-vendor-details/assets/${asset}`, import.meta.url))).size;
      expect(size, `${asset} must stay under Shopify's 10 KB advice for app scripts`).toBeLessThan(10_000);
    }
    expect(read("blocks/recommendations.liquid")).not.toMatch(/\bSetu\b(?! Store)/); // the brand is always "Setu Store"
  });
});
