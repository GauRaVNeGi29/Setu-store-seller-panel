import type { LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { exportCsv, exportTargets, isProductTab, MAX_EXPORT_IDS, productAdmin } from "../lib/products/portal.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/export – the signed-in vendor's products as a CSV file in
 * Shopify's product layout. With ?id=…&id=… only those products; otherwise
 * the tab and search given (?status=…&q=…), or everything.
 *
 * Read-only, so staff with view access can use it. The vendor always comes
 * from the session: ids belonging to another vendor match nothing.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const url = new URL(request.url);
  const ids = url.searchParams.getAll("id").filter((x) => /^[a-z0-9]{1,40}$/.test(x)).slice(0, MAX_EXPORT_IDS);
  const status = url.searchParams.get("status");
  const scope = { shop: me.shop, vendorId: me.vendor.id, vendorName: me.vendor.vendorName };

  const targets = await exportTargets(db, scope, ids.length
    ? { ids }
    : { tab: isProductTab(status) ? status : "all", q: url.searchParams.get("q") ?? "" });

  let graphql;
  try {
    graphql = await productAdmin(me.shop);
  } catch (e) {
    console.error("[vendor-portal] product export could not reach the store", e);
    throw new Response(tr("Setu Store could not read your products just now. Try again in a few minutes."), { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  await db.auditLog.create({ data: {
    shop: me.shop, actor: me.teamViewer ?? `portal:${me.user.email}`, action: "product.export", target: `vendor:${me.vendor.id}`,
    detail: { products: targets.length, picked: ids.length > 0, ...(ids.length ? {} : { status: isProductTab(status) ? status : "all" }) },
  } });

  // Sent as it is read, a few products at a time, so a large catalogue starts downloading at once.
  const chunks = exportCsv(db, graphql, scope, targets);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (e) {
        // Ends the download as failed in the browser, instead of a short file that looks complete.
        console.error(`[vendor-portal] product export for vendor ${me.vendor.id} stopped`, e);
        controller.error(e);
      }
    },
    async cancel() { await chunks.return(undefined); },
  });

  const slug = me.vendor.vendorName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "vendor";
  const date = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD
  return new Response(body, { headers: {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="setu-store-products-${slug}-${date}.csv"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } });
};
