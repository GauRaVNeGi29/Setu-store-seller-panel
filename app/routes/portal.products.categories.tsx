import type { LoaderFunctionArgs } from "react-router";
import { requireVendor } from "../lib/portal/context.server";
import { productAdmin } from "../lib/products/portal.server";
import { searchCategories } from "../lib/products/shopify.server";
import { tr } from "../lib/i18n/t";

/** GET /portal/products/categories?q=… – Shopify's standard product categories matching the words typed, for the product form. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 80);
  if (q.length < 2) return Response.json({ categories: [] });
  try {
    return Response.json({ categories: await searchCategories(await productAdmin(me.shop), q) }, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch (e) {
    console.error("[vendor-portal] category search failed", e);
    return Response.json({ categories: [], error: tr("Categories could not be read just now.") }, { status: 503 });
  }
};
