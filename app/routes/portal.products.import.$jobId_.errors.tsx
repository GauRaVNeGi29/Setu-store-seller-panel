import type { LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { errorReport } from "../lib/products/import.server";
import { tr } from "../lib/i18n/t";

/** GET /portal/products/import/<id>/errors – the rows of an upload that were not imported, with an Error column, as a CSV file. */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const report = await errorReport(db, { shop: me.shop, vendorId: me.vendor.id }, params.jobId ?? "");
  if (!report) throw new Response(tr("This import was not found."), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(report.csv, { headers: {
    "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${report.fileName.replace(/[^\w .()-]+/g, "_")}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
};
