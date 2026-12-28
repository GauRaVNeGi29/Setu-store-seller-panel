/**
 * Runs the real storefront script (extensions/setu-vendor-details/assets/setu-recs.js)
 * in a simulated page built from the real app block, answering its requests
 * with the Liquid the server would send, rendered.
 */
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { cardsLiquid } from "../../app/lib/discovery/reco/cards.server";
import type { Reco, Section } from "../../app/lib/discovery/reco/rank";
import { mockProduct, render, renderBlock } from "./fixtures/liquid";

const RECS = readFileSync(new URL("../../extensions/setu-vendor-details/assets/setu-recs.js", import.meta.url), "utf8");
const BRIDGE = readFileSync(new URL("../../extensions/setu-vendor-details/assets/setu-tracking.js", import.meta.url), "utf8");
const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PRODUCTS = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p-${i + 1}`, mockProduct(i + 1)]));
const item = (id: number): Reco => ({ id: String(id), handle: `p-${id}`, title: "", vendor: "", type: "", source: "personal", score: 1, reason: "" });
/** What the browser receives for a list of product ids: the server's Liquid, rendered by "Shopify". */
const answer = (ids: number[], over: Partial<Section> = {}, requestId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001") =>
  render(cardsLiquid({ key: "for_you", title: "Recommended for you", items: ids.map(item), ...over }, { requestId, profileVersion: "1.x" }), { all_products: PRODUCTS });

type Reply = string | { status: number } | "late" | "network-error";
type Published = { name: string; data: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

function page(options: { body: string; replies?: Reply[]; cookies?: boolean; consent?: boolean; observers?: boolean; designMode?: boolean; bridge?: boolean }) {
  const dom = new JSDOM(`<!doctype html><html><body><script data-setu-tracking data-page-type="index"></script>${options.body}</body></html>`, {
    url: "https://seller-panel-dev.myshopify.com/",
    runScripts: "outside-only",
  });
  const { window } = dom;
  if (options.cookies) {
    window.document.cookie = `_setu_vid=${VID}; path=/`;
    window.document.cookie = `_setu_sid=${SID}; path=/`;
  }
  const published: Published[] = [];
  const requests: URL[] = [];
  const replies = [...(options.replies ?? [])];
  /** Answers a "late" request, long after it was made. */
  let arrive: (html: string) => void = () => undefined;
  // Stand-in for the browser's IntersectionObserver: the test decides what has come into view.
  const watchers: { callback: (entries: unknown[]) => void; targets: Set<Element>; options: Record<string, unknown> }[] = [];
  class Observer {
    private readonly entry: (typeof watchers)[number];
    constructor(callback: (entries: unknown[]) => void, opts: Record<string, unknown> = {}) {
      this.entry = { callback, targets: new Set(), options: opts };
      watchers.push(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
  }
  Object.assign(window, {
    Shopify: {
      designMode: options.designMode ?? false,
      analytics: { publish: (name: string, data: Record<string, unknown>) => published.push({ name, data }) },
      customerPrivacy: { analyticsProcessingAllowed: () => options.consent ?? true },
    },
    fetch: (url: string) => {
      requests.push(new URL(url, window.location.href));
      const reply = replies.shift() ?? "";
      if (reply === "late") return new Promise((resolve) => (arrive = (html) => resolve({ ok: true, status: 200, text: () => Promise.resolve(html) })));
      if (reply === "network-error") return Promise.reject(new Error("offline"));
      if (typeof reply === "object") return Promise.resolve({ ok: false, status: reply.status, text: () => Promise.resolve("Server error") });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(reply) });
    },
    ...(options.observers ? { IntersectionObserver: Observer } : {}),
  });
  if (options.bridge) window.eval(BRIDGE);
  window.eval(RECS);

  const rows = () => [...window.document.querySelectorAll<HTMLElement>(".setu-rec")];
  const ids = (row: Element) => [...row.querySelectorAll("[data-setu-rec-item]")].map((a) => a.getAttribute("data-product-id"));
  /** Brings elements "into view" for the observer watching them (the row loader, or the card watcher). */
  const reveal = (targets: Element[]) => {
    for (const watcher of watchers) {
      const hits = targets.filter((t) => watcher.targets.has(t));
      if (hits.length) watcher.callback(hits.map((target) => ({ target, isIntersecting: true })));
    }
  };
  return { window, published, requests, rows, ids, reveal, watchers, arrive: (html: string) => arrive(html) };
}

const param = (url: URL, key: string) => url.searchParams.get(key);

describe("recommendation rows", () => {
  it("fills each row with the products the app names, one row after another, never repeating a product", async () => {
    const body = renderBlock() + renderBlock({ list: "new", heading: "Just landed" });
    const { requests, rows, ids } = page({ body, replies: [answer([3, 1, 2]), answer([7, 8], { key: "new", title: "New arrivals" }, "aaaaaaaa-aaaa-4aaa-8aaa-000000000002")] });
    await wait(20);

    const [first, second] = rows();
    expect(ids(first)).toEqual(["3", "1", "2"]);
    expect(ids(second)).toEqual(["7", "8"]);
    expect(first.getAttribute("data-request-id")).toBe("aaaaaaaa-aaaa-4aaa-8aaa-000000000001");
    expect(second.getAttribute("data-request-id")).toBe("aaaaaaaa-aaaa-4aaa-8aaa-000000000002");
    expect(first.querySelector("[data-heading]")!.textContent).toBe("Recommended for you");
    expect(second.querySelector("[data-heading]")!.textContent).toBe("Just landed"); // the merchant's own heading stays
    for (const row of [first, second]) {
      expect(row.hidden).toBe(false);
      expect(row.hasAttribute("data-loading")).toBe(false);
    }

    expect(requests).toHaveLength(2);
    expect(requests[0].pathname).toBe("/apps/setu-seller/recs");
    expect(Object.fromEntries(requests[0].searchParams)).toEqual({ render: "cards", placement: "home", list: "for_you", limit: "12" });
    expect(param(requests[1], "list")).toBe("new");
    // "sections" belongs to Shopify on storefront addresses: with it, Shopify answers instead of the app.
    for (const request of requests) for (const reserved of ["sections", "section_id", "view"]) expect(request.searchParams.has(reserved)).toBe(false);
    expect(param(requests[1], "exclude")).toBe("3,1,2"); // what the first row already shows
  });

  it("sends the visitor id only when the visitor has one, which means they accepted tracking", async () => {
    const withConsent = page({ body: renderBlock(), replies: [answer([1])], cookies: true });
    await wait(20);
    expect(param(withConsent.requests[0], "vid")).toBe(VID);
    expect(param(withConsent.requests[0], "sid")).toBe(SID);

    const without = page({ body: renderBlock(), replies: [answer([1])] });
    await wait(20);
    expect(without.requests[0].searchParams.has("vid")).toBe(false);
    expect(without.requests[0].searchParams.has("sid")).toBe(false);
    expect(without.ids(without.rows()[0])).toEqual(["1"]); // they still get a list
  });

  it("says which product, collection or cart the page is about", async () => {
    const product = page({ body: renderBlock({}, { request: { page_type: "product" }, product: mockProduct(7) }), replies: [answer([1])] });
    const collection = page({ body: renderBlock({}, { request: { page_type: "collection" }, collection: { title: "Rings & Bands" } }), replies: [answer([1])] });
    const cart = page({ body: renderBlock({}, { request: { page_type: "cart" }, cart: { items: [{ product_id: 5 }, { product_id: 9 }] } }), replies: [answer([1])] });
    const emptyCart = page({ body: renderBlock({}, { request: { page_type: "cart" } }), replies: [answer([1])] });
    await wait(20);
    expect(Object.fromEntries(product.requests[0].searchParams)).toMatchObject({ placement: "product", list: "similar", product: "7" });
    expect(Object.fromEntries(collection.requests[0].searchParams)).toMatchObject({ placement: "collection", list: "popular", collection_title: "Rings & Bands" });
    expect(Object.fromEntries(cart.requests[0].searchParams)).toMatchObject({ placement: "cart", list: "complementary", cart: "5,9" });
    expect(emptyCart.requests[0].searchParams.get("cart")).toBe(""); // "the cart is empty" is different from not saying
  });

  it("keeps the fallback products when the app has nothing, fails or is unreachable; hides a row that has none", async () => {
    const fallback = { products: [mockProduct(31), mockProduct(32)] };
    for (const reply of [answer([]), { status: 503 }, "network-error", "<p>not ours</p>"] as Reply[]) {
      const { rows, ids } = page({ body: renderBlock({ fallback_collection: fallback }) + renderBlock({ list: "new" }), replies: [reply, reply] });
      await wait(20);
      const [withFallback, bare] = rows();
      expect(ids(withFallback), String(reply)).toEqual(["31", "32"]);
      expect(withFallback.hidden).toBe(false);
      expect(withFallback.hasAttribute("data-request-id")).toBe(false);
      expect(withFallback.hasAttribute("data-loading")).toBe(false);
      expect(bare.hidden).toBe(true);
    }
  });

  it("replaces the fallback when recommendations arrive, and does not offer the fallback's products to the next row twice", async () => {
    const fallback = { products: [mockProduct(31), mockProduct(32)] };
    const { rows, ids, requests } = page({ body: renderBlock({ fallback_collection: fallback }) + renderBlock({ list: "new" }), replies: [answer([4, 5]), answer([6])] });
    await wait(20);
    expect(ids(rows()[0])).toEqual(["4", "5"]);
    expect(param(requests[1], "exclude")).toBe("4,5");
  });

  it("after 4 seconds lets the next row go ahead; an answer that comes later is still shown, without repeats", async () => {
    const { rows, ids, requests, arrive } = page({ body: renderBlock() + renderBlock({ list: "new" }), replies: ["late", answer([9])] });
    await wait(20);
    expect(requests).toHaveLength(1); // the second row waits its turn
    expect(rows()[0].hidden).toBe(false); // its space is kept while it loads
    await wait(2600);
    expect(rows()[0].hidden).toBe(false); // slow, but still in time
    await wait(1500);
    expect(rows()[0].hidden).toBe(true);
    expect(requests).toHaveLength(2);
    expect(ids(rows()[1])).toEqual(["9"]);
    arrive(answer([1, 9, 2]));
    await wait(20);
    expect(rows()[0].hidden).toBe(false);
    expect(ids(rows()[0])).toEqual(["1", "2"]); // 9 is already in the other row
    expect(rows()[0].getAttribute("data-request-id")).toBe("aaaaaaaa-aaaa-4aaa-8aaa-000000000001");
    expect(requests).toHaveLength(2);
  }, 8000);

  it("a late answer replaces the fallback products", async () => {
    const fallback = { products: [mockProduct(31), mockProduct(32)] };
    const { rows, ids, arrive } = page({ body: renderBlock({ fallback_collection: fallback }), replies: ["late"] });
    await wait(4100);
    expect(ids(rows()[0])).toEqual(["31", "32"]);
    arrive(answer([31, 5]));
    await wait(20);
    expect(ids(rows()[0])).toEqual(["31", "5"]); // its own fallback product may stay if it is recommended
  }, 8000);

  it("loads a row only when the visitor scrolls near it", async () => {
    const { requests, rows, reveal, watchers, ids } = page({ body: renderBlock() + renderBlock({ list: "new" }), replies: [answer([1]), answer([2])], observers: true });
    await wait(20);
    expect(requests).toHaveLength(0);
    expect(watchers.find((w) => w.options.rootMargin)!.options.rootMargin).toBe("400px 0px");
    reveal([rows()[1]]); // the lower row first: whichever comes into view
    await wait(20);
    expect(requests).toHaveLength(1);
    expect(param(requests[0], "list")).toBe("new");
    reveal([rows()[0]]);
    await wait(20);
    expect(ids(rows()[0])).toEqual(["2"]); // second reply
    expect(param(requests[1], "exclude")).toBe("1");
  });

  it("reports the cards that were actually seen, once, with the answer they belong to", async () => {
    const { published, rows, reveal } = page({ body: renderBlock(), replies: [answer([3, 1, 2])], observers: true, cookies: true });
    await wait(5);
    reveal(rows());
    await wait(20);
    const cards = [...rows()[0].querySelectorAll("[data-setu-rec-item]")];
    reveal(cards.slice(0, 2));
    expect(published).toEqual([]); // a moment is allowed for more cards to come into view
    await wait(1100);
    expect(published).toEqual([
      { name: "setu:rec_impression", data: { requestId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001", placement: "home", section: "for_you", productIds: ["3", "1"] } },
    ]);
    reveal(cards.slice(0, 2)); // already reported: no longer watched
    reveal(cards.slice(2));
    await wait(1100);
    expect(published).toHaveLength(2);
    expect(published[1].data.productIds).toEqual(["2"]);
  }, 6000);

  it("reports nothing without consent, and nothing for fallback products", async () => {
    const denied = page({ body: renderBlock(), replies: [answer([3, 1])], observers: true, consent: false });
    const fallback = page({ body: renderBlock({ fallback_collection: { products: [mockProduct(31)] } }), replies: [{ status: 500 }], observers: true });
    await wait(5);
    denied.reveal(denied.rows());
    fallback.reveal(fallback.rows());
    await wait(20);
    expect(denied.ids(denied.rows()[0])).toEqual(["3", "1"]);
    expect(fallback.ids(fallback.rows()[0])).toEqual(["31"]);
    denied.reveal([...denied.rows()[0].querySelectorAll("[data-setu-rec-item]")]);
    fallback.reveal([...fallback.rows()[0].querySelectorAll("[data-setu-rec-item]")]);
    await wait(1100);
    expect(denied.published).toEqual([]);
    expect(fallback.published).toEqual([]);
  }, 6000);

  it("works together with the bridge: a click on a recommended card is reported with its answer and position", async () => {
    const { window, published, rows } = page({ body: renderBlock(), replies: [answer([3, 1, 2])], bridge: true });
    await wait(20);
    rows()[0].querySelectorAll("[data-setu-rec-item]")[1].dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(published).toEqual([
      { name: "setu:rec_clicked", data: { productId: "1", placement: "home", requestId: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001", position: 2 } },
    ]);
  });

  it("scrolls the row with the arrows", async () => {
    const { window, rows } = page({ body: renderBlock(), replies: [answer([1, 2, 3])] });
    await wait(20);
    const track = rows()[0].querySelector<HTMLElement>("[data-track]")!;
    Object.defineProperty(track, "clientWidth", { value: 1000 });
    const moves: number[] = [];
    track.scrollBy = ((options: { left: number }) => void moves.push(options.left)) as typeof track.scrollBy;
    const press = (step: string) => rows()[0].querySelector(`[data-setu-rec-step="${step}"]`)!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    press("1");
    press("-1");
    expect(moves).toEqual([800, -800]);
  });

  it("offers only the arrows that lead somewhere", async () => {
    const { window, rows } = page({ body: renderBlock(), replies: [answer([1, 2, 3, 4, 5, 6])] });
    await wait(20);
    const row = rows()[0];
    const track = row.querySelector<HTMLElement>("[data-track]")!;
    Object.defineProperty(track, "clientWidth", { value: 1000 });
    Object.defineProperty(track, "scrollWidth", { value: 2500 });
    const at = (left: number) => {
      track.scrollLeft = left;
      track.dispatchEvent(new window.Event("scroll"));
      return [row.hasAttribute("data-at-start"), row.hasAttribute("data-at-end")];
    };
    expect(at(0)).toEqual([true, false]);
    expect(at(700)).toEqual([false, false]);
    expect(at(1500)).toEqual([false, true]);
  });

  it("stays visible in the theme editor when empty, and picks up a block added there", async () => {
    const { window, rows, ids } = page({ body: renderBlock({}, { request: { page_type: "index", design_mode: true } }), replies: [answer([]), answer([5])], designMode: true });
    await wait(20);
    expect(rows()[0].hidden).toBe(false);
    window.document.body.insertAdjacentHTML("beforeend", renderBlock({ list: "new" }));
    window.document.dispatchEvent(new window.Event("shopify:section:load"));
    await wait(20);
    expect(ids(rows()[1])).toEqual(["5"]);
  });

  it("runs once, however often the theme includes it", async () => {
    const { window, requests } = page({ body: renderBlock(), replies: [answer([1])] });
    window.eval(RECS);
    await wait(20);
    expect(requests).toHaveLength(1);
  });
});
