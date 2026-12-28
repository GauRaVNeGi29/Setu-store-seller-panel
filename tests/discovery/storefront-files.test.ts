import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The storefront files as one app: a Shopify app can have one theme
 * extension, so the recommendation rows share it with the vendor details, and
 * all of them talk to the store address set in shopify.app.toml.
 */
const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(root + path, "utf8");
const EXT = "extensions/setu-vendor-details/";
const files = (dir: string) => readdirSync(root + EXT + dir).map((f) => `${EXT}${dir}/${f}`);

describe("the theme extension that holds everything", () => {
  it("is the only one, and stays inside Shopify's limits (100 KB of Liquid, 30 blocks)", () => {
    const types = readdirSync(root + "extensions").map((d) => /^type\s*=\s*"([^"]+)"/m.exec(read(`extensions/${d}/shopify.extension.toml`))![1]);
    expect(types.sort()).toEqual(["theme", "web_pixel_extension"]);
    const liquid = [...files("blocks"), ...files("snippets")];
    expect(liquid.reduce((n, f) => n + statSync(root + f).size, 0)).toBeLessThan(100_000);
    expect(files("blocks").length).toBeLessThanOrEqual(30);
  });

  it("every block has its own name, and every file a block or script names is there", () => {
    const names = files("blocks").map((f) => (JSON.parse(/\{%\s*schema\s*%\}([\s\S]*?)\{%\s*endschema\s*%\}/.exec(read(f))![1]) as { name: string; javascript?: string; stylesheet?: string }));
    expect(new Set(names.map((n) => n.name)).size).toBe(names.length);
    expect(names.map((n) => n.name)).toEqual(expect.arrayContaining(["Vendor details", "Recommendations", "Recommendation tracking"]));
    const assets = new Set(files("assets").map((f) => f.split("/").pop()));
    for (const n of names) for (const a of [n.javascript, n.stylesheet]) if (a) expect(assets, a).toContain(a);
    for (const f of files("blocks")) for (const [, a] of read(f).matchAll(/'([\w-]+\.(?:js|css))'\s*\|\s*asset_url/g)) expect(assets, a).toContain(a);
  });

  it("speaks to this app's storefront address only", () => {
    const subpath = /^subpath\s*=\s*"([^"]+)"/m.exec(read("shopify.app.toml"))![1];
    for (const f of [...files("blocks"), ...files("snippets"), ...files("assets")]) {
      for (const [address] of read(f).matchAll(/\/apps\/[\w-]+/g)) expect(address, f).toBe(`/apps/${subpath}`);
    }
  });
});

describe("the tracking pixel", () => {
  it("loads only for visitors who allow analytics and preferences, and sells nothing", () => {
    const toml = read("extensions/setu-recommendations-pixel/shopify.extension.toml");
    for (const line of ['runtime_context = "strict"', "analytics = true", "marketing = false", "preferences = true", 'sale_of_data = "disabled"']) expect(toml).toContain(line);
  });

  it("the app asks for the permissions it needs, the same in both places", () => {
    const scopes = (text: string, re: RegExp) => re.exec(text)![1].split(",");
    const app = scopes(read("shopify.app.toml"), /^scopes\s*=\s*"([^"]+)"/m);
    expect(app).toEqual(expect.arrayContaining(["write_pixels", "read_customer_events", "write_app_proxy", "write_products"]));
    expect(scopes(read(".env.example"), /^SCOPES=(.+)$/m)).toEqual(app);
  });
});
