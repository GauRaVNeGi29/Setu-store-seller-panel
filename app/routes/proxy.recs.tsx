/**
 * Storefront address: /apps/setu-seller/recs (Shopify app proxy → /proxy/recs).
 * Shopify signs every proxied request and adds the customer id when the buyer is logged in.
 *
 *   GET ?placement=home | product | collection | cart | search
 *       &vid=<visitor id>&sid=<visit id>     from the _setu_vid and _setu_sid cookies, when the visitor consented
 *       &product=<product id>                on a product page
 *       &collection_title=<title>            on a collection page
 *       &cart=<product ids>&exclude=<product ids>      comma-separated
 *       &sections=for_you,similar&limit=12   optional
 *       &render=cards&list=for_you           answer with product cards instead of JSON (one list)
 *
 * The storefront rows say `list`, never `sections`: on a storefront address Shopify
 * reads `sections` itself (its section rendering) and answers in our place whenever
 * our answer is Liquid.
 *
 * The JSON answer holds product ids and handles in display order. With
 * `render=cards` the answer is Liquid, which Shopify turns into product cards
 * before it reaches the browser. Either way prices, images and availability
 * come from Shopify at that moment, never from our copy.
 *
 * Consent: the `_setu_vid` cookie exists only in a browser whose visitor accepted
 * tracking. Without `vid` the lists are the non-personal ones, even for a
 * logged-in customer whose other browsers we know.
 */
import type { LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { toId } from "../lib/discovery/ingest/schema";
import { MAX_CARDS, cardsLiquid } from "../lib/discovery/reco/cards.server";
import { DEFAULT_SECTIONS, PLACEMENTS, SECTION_KEYS, type Placement, type SectionKey } from "../lib/discovery/reco/rank";
import { recommendFor } from "../lib/discovery/reco/recommend.server";
import { authenticate } from "../shopify.server";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const uuid = (value: string | null) => (value && UUID_RE.test(value) ? value : null);
const id = (value: string | null) => {
  const n = toId(value ?? undefined);
  return n ? String(n) : null;
};
const ids = (value: string | null): string[] =>
  (value ?? "")
    .split(",")
    .slice(0, 60)
    .flatMap((part) => id(part.trim()) ?? []);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { liquid } = await authenticate.public.appProxy(request);
  const params = new URL(request.url).searchParams;
  const shop = params.get("shop") ?? "";
  assertAllowedShop(shop);

  const placement = (PLACEMENTS as readonly string[]).includes(params.get("placement") ?? "") ? (params.get("placement") as Placement) : "home";
  const sections = (params.get("sections") ?? "").split(",").filter((key): key is SectionKey => (SECTION_KEYS as readonly string[]).includes(key));
  const limit = Number(params.get("limit"));
  const asCards = params.get("render") === "cards";
  const list = (SECTION_KEYS as readonly string[]).includes(params.get("list") ?? "") ? (params.get("list") as SectionKey) : null;

  const visitorId = uuid(params.get("vid"));
  try {
    const answer = await recommendFor(db, {
      shop,
      placement,
      visitorId,
      sessionId: visitorId ? uuid(params.get("sid")) : null,
      // With consent in this browser, a logged-in customer's other browsers count too.
      customerId: visitorId ? toId(params.get("logged_in_customer_id") ?? undefined) : null,
      // Being logged in decides the heading only; that needs no tracking consent.
      loggedIn: Boolean(toId(params.get("logged_in_customer_id") ?? undefined)),
      productId: id(params.get("product")),
      collectionTitle: params.get("collection_title")?.slice(0, 200) || null,
      // An empty "cart=" means an empty cart; no "cart" at all means the theme did not say.
      cartIds: params.has("cart") ? ids(params.get("cart")) : null,
      exclude: ids(params.get("exclude")),
      // Cards are drawn for one list at a time: the block that asked for it.
      sections: asCards ? [list ?? sections[0] ?? DEFAULT_SECTIONS[placement][0]] : sections.length ? sections : undefined,
      limit: Number.isFinite(limit) && limit > 0 ? (asCards ? Math.min(limit, MAX_CARDS) : limit) : undefined,
    });
    if (asCards) {
      return liquid(cardsLiquid(answer.sections[0] ?? null, { requestId: answer.requestId, profileVersion: answer.profileVersion }), {
        layout: false,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return json({
      request_id: answer.requestId,
      profile_version: answer.profileVersion,
      personal_share: Math.round(answer.share * 100) / 100,
      sections: answer.sections.map((section) => ({
        key: section.key,
        title: section.title,
        items: section.items.map((item) => ({ id: item.id, handle: item.handle, source: item.source })),
      })),
    });
  } catch (e) {
    // The storefront shows its fallback lists; the page itself is never affected.
    console.error(`[discovery] recommendations failed for ${shop}:`, (e as Error).message);
    return json({ request_id: null, sections: [] }, 503);
  }
};
