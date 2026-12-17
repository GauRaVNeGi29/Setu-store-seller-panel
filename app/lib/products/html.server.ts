import sanitizeHtml from "sanitize-html";

/**
 * A product description as a vendor may write it: text structure, links and
 * pictures. Scripts, event handlers, frames, forms and styles are dropped,
 * because Shopify themes print the description into the storefront as it is.
 */
export function cleanDescription(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ["p", "br", "h2", "h3", "h4", "h5", "h6", "strong", "b", "em", "i", "u", "s", "sub", "sup", "ul", "ol", "li", "a", "blockquote", "hr", "span", "div", "table", "thead", "tbody", "tr", "th", "td", "img"],
    allowedAttributes: { a: ["href", "title", "target", "rel"], img: ["src", "alt", "width", "height"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan", "scope"] },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["https"] },
    allowProtocolRelative: false,
    // An h1 belongs to the page title; anything a link opens in a new tab must not get a handle on this page.
    transformTags: {
      h1: "h2",
      a: (tagName, attribs) => ({ tagName, attribs: attribs.target === "_blank" ? { ...attribs, rel: "noopener noreferrer" } : { ...attribs, target: "", rel: "" } }),
    },
    exclusiveFilter: (frame) => frame.tag === "a" && !frame.attribs.href && !frame.text.trim(),
  })
    .replace(/ (target|rel)=""/g, "")
    .trim();
}

/** Plain words of a description, for length checks and previews. */
export const descriptionText = (html: string) => sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/\s+/g, " ").trim();
