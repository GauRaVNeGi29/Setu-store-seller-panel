import { afterEach, describe, expect, it, vi } from "vitest";
import { loader } from "../app/routes/_index/route";

/** The app's bare address sends everyone on; it has no page of its own. */
const visit = async (path: string, headers: Record<string, string> = {}) => {
  try {
    await loader({ request: new Request(`https://app.test${path}`, { headers }), params: {}, context: {} } as never);
  } catch (r) {
    if (r instanceof Response) return r.headers.get("location");
    throw r;
  }
  return null;
};

describe("the app's bare address", () => {
  afterEach(() => vi.unstubAllEnvs());
  const reopen = "/auth/exit-iframe?shop=seller-panel-dev.myshopify.com&exitIframe=" + encodeURIComponent("https://admin.shopify.com/store/seller-panel-dev/apps/key123");

  it("Shopify admin opening the app goes into the app with what admin sent", async () => {
    expect(await visit("/?shop=seller-panel-dev.myshopify.com&host=abc&embedded=1")).toBe("/app?shop=seller-panel-dev.myshopify.com&host=abc&embedded=1");
  });

  it("the admin frame landing here without the store details has admin reopen the app, not a shop-domain form", async () => {
    vi.stubEnv("SHOPIFY_API_KEY", "key123");
    vi.stubEnv("ALLOWED_SHOPS", "seller-panel-dev.myshopify.com");
    expect(await visit("/", { "sec-fetch-dest": "iframe" })).toBe(reopen);
    expect(await visit("/", { referer: "https://admin.shopify.com/store/seller-panel-dev/apps/setu-store-seller-panel" })).toBe(reopen);
    expect(await visit("/?embedded=1", {})).toBe(reopen);
  });

  it("without a single known store it falls back to the app's own recovery", async () => {
    vi.stubEnv("SHOPIFY_API_KEY", "key123");
    vi.stubEnv("PORTAL_SHOP", "");
    vi.stubEnv("ALLOWED_SHOPS", "a.myshopify.com,b.myshopify.com");
    expect(await visit("/", { "sec-fetch-dest": "iframe" })).toBe("/app");
  });

  it("anyone else goes to the sellers' sign-in page", async () => {
    expect(await visit("/", { "sec-fetch-dest": "document" })).toBe("/portal/login");
    expect(await visit("/", { referer: "https://www.google.com/" })).toBe("/portal/login");
    expect(await visit("/")).toBe("/portal/login");
  });
});
