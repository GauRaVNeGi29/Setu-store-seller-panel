import type { LoaderFunctionArgs } from "react-router";
import { requireVendor } from "../lib/portal/context.server";
import { importTemplate } from "../lib/products/import.server";

/** GET /portal/products/import/template – a starting file: the columns that are read and one example product. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  await requireVendor(request);
  return new Response(importTemplate(), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="setu-store-product-template.csv"', "Cache-Control": "no-store" } });
};
