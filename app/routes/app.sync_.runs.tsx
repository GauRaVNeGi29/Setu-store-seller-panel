import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { recentRuns, reconcileVendor } from "../lib/sync/reconcile.server";
import { cell, headRow, muted, table, when } from "../lib/admin/ui";

/**
 * Reconcile runs: what each pass compared and what it would change (dry) or
 * changed (live). This log is the proof the sync behaves before it may write.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const vendorId = new URL(request.url).searchParams.get("vendor");
  const runs = await recentRuns(db, session.shop, vendorId);
  const live = await db.vendorSyncApp.findMany({ where: { shop: session.shop, dryRun: false }, select: { vendorId: true } });
  return { runs, filtered: !!vendorId, liveVendors: live.map((l) => l.vendorId) };
};

/**
 * The one deliberate override: when a LIVE run stopped at the cap and the big
 * change is expected (a first sync, a stocktake), a person can run it again
 * with the cap lifted for that one run.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  if (form.get("intent") !== "apply_large") return { ok: false, error: "Unknown action" };
  const r = await reconcileVendor(db, session.shop, String(form.get("vendorId") ?? ""), `manual-override:${actor}`, undefined, { allowLarge: true });
  if (!r.ran) return { ok: false, error: r.note ?? "The vendor can't be reconciled." };
  if (r.error) return { ok: false, error: r.error };
  return { ok: true, message: `Done: ${r.changes} change(s) this run.` };
};

export default function RunsPage() {
  const { runs, filtered, liveVendors } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      if (fetcher.data.ok) shopify.toast.show(fetcher.data.message ?? "Done");
      else shopify.toast.show(fetcher.data.error ?? "That didn't work", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);
  const newestByVendor = new Set(runs.filter((r, i) => runs.findIndex((x) => x.vendorId === r.vendorId) === i).map((r) => r.id));
  return (
    <s-page heading="Inventory sync runs">
      <s-section>
        <s-paragraph>
          Newest first{filtered ? ", one vendor" : ""}. A dry run records what it <i>would</i> change and writes
          nothing. <Link to="/app/sync">Back to Inventory sync</Link>
        </s-paragraph>
        {runs.length === 0 ? (
          <s-paragraph>No runs yet. Start one from the Inventory sync page.</s-paragraph>
        ) : (
          runs.map((r) => (
            <div key={r.id} style={{ margin: "0 0 20px", border: "1px solid #e3e3e3", borderRadius: 8, padding: 12 }}>
              <div style={{ fontSize: 13, marginBottom: 6 }}>
                <b>{r.vendorName}</b> — {when(r.at)} — {r.mode === "dry" ? "dry run" : "live"} ({r.trigger}) —{" "}
                {r.checked} compared, {r.changes.length} {r.mode === "dry" ? "would change" : "changes"}
                {r.missing > 0 && <span style={{ color: "#8a1f11" }}> — {r.missing} missing, skipped (never zeroed)</span>}
                {r.capTriggered && <span style={{ color: "#8a1f11" }}> — above the safety cap</span>}
                {r.error && <span style={{ color: "#8a1f11" }}> — {r.error}</span>}
              </div>
              {r.capTriggered && r.mode === "live" && liveVendors.includes(r.vendorId) && newestByVendor.has(r.id) && (
                <fetcher.Form
                  method="post"
                  style={{ margin: "0 0 10px" }}
                  onSubmit={(e) => {
                    if (!confirm(`Apply this large change to Setu Store for ${r.vendorName}? The cap is lifted for this one run.`)) e.preventDefault();
                  }}
                >
                  <input type="hidden" name="intent" value="apply_large" />
                  <input type="hidden" name="vendorId" value={r.vendorId} />
                  <s-button type="submit" tone="critical" {...(fetcher.state !== "idle" ? { loading: true } : {})}>
                    Run again with the cap lifted (writes)
                  </s-button>
                </fetcher.Form>
              )}
              {r.changes.length > 0 && (
                <table style={table}>
                  <thead>
                    <tr style={headRow}>
                      <th style={cell}>Variant</th>
                      <th style={cell}>SKU</th>
                      <th style={cell}>On Setu Store</th>
                      <th style={cell}>{r.mode === "dry" ? "Would become" : "Becomes"}</th>
                      <th style={cell}>Applied</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.changes.map((c, i) => (
                      <tr key={i}>
                        <td style={cell}>{c.title}</td>
                        <td style={cell}>{c.sku ?? <span style={muted}>no SKU</span>}</td>
                        <td style={cell}>{c.oldQty}</td>
                        <td style={cell}><b>{c.newQty}</b></td>
                        <td style={cell}>{c.applied ? "yes" : "no"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
