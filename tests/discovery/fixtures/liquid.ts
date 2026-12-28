/**
 * Renders the theme extension's Liquid in the tests, with stand-ins for the
 * few Shopify-only filters and tags it uses. Not Shopify's renderer, but the
 * same language: a syntax slip or a wrong variable shows up here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Liquid, type TagToken, type TopLevelToken } from "liquidjs";

const EXTENSION = fileURLToPath(new URL("../../../extensions/setu-vendor-details/", import.meta.url));
export const read = (path: string) => readFileSync(`${EXTENSION}${path}`, "utf8");

export const engine = new Liquid({ root: [`${EXTENSION}snippets`], partials: [`${EXTENSION}snippets`], extname: ".liquid" });
engine.registerFilter("image_url", (image: { src?: string } | undefined, ...args: [string, unknown][]) => {
  const width = args.find((arg) => Array.isArray(arg) && arg[0] === "width")?.[1];
  return image?.src ? `${image.src}?width=${width}` : "";
});
engine.registerFilter("money", (cents: number) => `Rs. ${(Number(cents) / 100).toFixed(2)}`);
// {% schema %} … {% endschema %} holds JSON for the theme editor: nothing to render.
engine.registerTag("schema", {
  parse(_tag: TagToken, remaining: TopLevelToken[]) {
    let token: TopLevelToken | undefined;
    while ((token = remaining.shift())) if ((token as TagToken).name === "endschema") return;
  },
  render: () => "",
});

export type MockProduct = {
  id: number;
  handle: string;
  url: string;
  title: string;
  vendor: string;
  price: number;
  price_varies: boolean;
  compare_at_price: number | null;
  available: boolean;
  featured_image: { src: string; alt: string | null; width: number; height: number } | null;
};

export const mockProduct = (id: number, over: Partial<MockProduct> = {}): MockProduct => ({
  id,
  handle: `p-${id}`,
  url: `/products/p-${id}`,
  title: `Product ${id}`,
  vendor: "Art Palace",
  price: 129900,
  price_varies: false,
  compare_at_price: null,
  available: true,
  featured_image: { src: `https://cdn.shopify.com/p-${id}.jpg`, alt: null, width: 1200, height: 1200 },
  ...over,
});

export const render = (template: string, scope: Record<string, unknown> = {}): string => engine.parseAndRenderSync(template, scope);

/** The app block as the storefront would get it. */
export function renderBlock(settings: Record<string, unknown> = {}, scope: Record<string, unknown> = {}): string {
  return render(read("blocks/recommendations.liquid"), {
    block: { id: "abc", shopify_attributes: 'data-shopify-editor-block="abc"', settings: { list: "auto", heading: "", limit: 12, lines: 1, fallback_collection: null, show_vendor: true, ...settings } },
    request: { page_type: "index", design_mode: false },
    cart: { items: [] },
    ...scope,
  });
}

export function blockSchema(): { name: string; target: string; javascript: string; stylesheet: string; settings: { id: string; type: string; default?: unknown; options?: { value: string }[] }[] } {
  return JSON.parse(/\{%\s*schema\s*%\}([\s\S]*?)\{%\s*endschema\s*%\}/.exec(read("blocks/recommendations.liquid"))![1]);
}
