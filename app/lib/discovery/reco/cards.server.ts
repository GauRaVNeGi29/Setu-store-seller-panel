/**
 * The answer for the storefront's recommendation rows, as Liquid.
 *
 * We know which products to show; Shopify knows what they cost for this buyer
 * in this market right now. So instead of sending product data, the app sends
 * a short Liquid template naming the products, and Shopify fills in the cards
 * (app proxy responses with the Liquid content type are rendered by the store).
 *
 * The card itself is the theme extension's own snippet, read from the same
 * file the app block uses, so both always look alike.
 */
import cardSnippet from "../../../../extensions/setu-vendor-details/snippets/setu-rec-card.liquid?raw";
import { NAME, type Section } from "./rank";

/** Liquid can look up at most 20 different products by handle in one page. */
export const MAX_CARDS = 20;

const CARD = cardSnippet.replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/, "").trim();
const HANDLE = /^[a-z0-9][a-z0-9_-]*$/i;
const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\{/g, "&#123;").replace(/%/g, "&#37;");

/**
 * The heading as Shopify should write it into the answer. A heading with a
 * place for the customer's first name becomes a little Liquid: Shopify fills
 * in the name for a logged-in customer who has one, and uses the plain
 * heading otherwise. The name never passes through this app.
 */
function titleLiquid(section: Section): string {
  if (!section.titleWithName) return attribute(section.title);
  const named = section.titleWithName.split(NAME).map(attribute).join("{{ customer.first_name | escape }}");
  return `{%- if customer.first_name != blank -%}${named}{%- else -%}${attribute(section.title)}{%- endif -%}`;
}

export function cardsLiquid(section: Section | null, meta: { requestId: string | null; profileVersion: string }): string {
  const items = (section?.items ?? []).filter((item) => HANDLE.test(item.handle)).slice(0, MAX_CARDS);
  if (!section || items.length === 0) return `<div data-setu-rec-result data-empty></div>`;

  const cards = items
    // A product that sold out or was unpublished since our copy was made simply does not appear.
    .map((item) => `{%- assign product = all_products['${item.handle}'] -%}{%- if product.available -%}${CARD}{%- endif -%}`)
    .join("\n");
  return [
    `<div data-setu-rec-result data-section="${section.key}" data-title="${titleLiquid(section)}" data-request-id="${meta.requestId ?? ""}" data-version="${attribute(meta.profileVersion)}">`,
    cards,
    `</div>`,
  ].join("\n");
}
