import type { LoaderFunctionArgs } from "react-router";
import { requireVendor } from "../lib/portal/context.server";
import { importTemplate, importTemplateXlsx } from "../lib/products/import.server";

/** GET /portal/products/import/template – a starting file: the columns that are read and one example product. `?format=xlsx` gives it as an Excel workbook. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  await requireVendor(request);
  if (new URL(request.url).searchParams.get("format") === "xlsx") {
    const bytes = importTemplateXlsx();
    return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": 'attachment; filename="setu-store-product-template.xlsx"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    } });
  }
  return new Response(importTemplate(), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="setu-store-product-template.csv"', "Cache-Control": "no-store" } });
};
