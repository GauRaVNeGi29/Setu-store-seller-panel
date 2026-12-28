/**
 * Storefront address: /apps/setu-seller/visitor (Shopify app proxy → /proxy/visitor).
 * Shopify signs every proxied request; `authenticate.public.appProxy` rejects anything unsigned.
 *
 *  GET  – a ping the bridge script and the team can use to check the proxy works.
 *  POST – { "vid": "<visitor id>" }: the visitor withdrew consent, erase their data now.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { deleteVisitor } from "../lib/discovery/privacy.server";
import { authenticate } from "../shopify.server";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function shopOf(request: Request): string {
  const shop = new URL(request.url).searchParams.get("shop") ?? "";
  assertAllowedShop(shop);
  return shop;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.public.appProxy(request);
  shopOf(request);
  return json({ ok: true, loggedIn: Boolean(new URL(request.url).searchParams.get("logged_in_customer_id")) });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  await authenticate.public.appProxy(request);
  const shop = shopOf(request);

  let vid: unknown;
  try {
    vid = ((await request.json()) as { vid?: unknown }).vid;
  } catch {
    return json({ ok: false }, 400);
  }
  if (typeof vid !== "string" || !UUID_RE.test(vid)) return json({ ok: false }, 400);

  await deleteVisitor(db, shop, vid, "consent_withdrawn");
  return json({ ok: true });
};
