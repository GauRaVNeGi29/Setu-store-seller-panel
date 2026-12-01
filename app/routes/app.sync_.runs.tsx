import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { recentRuns } from "../lib/sync/reconcile.server";
import { cell, headRow, muted, table, when } from "../lib/admin/ui";

/**
 * Reconcile runs: what each pass compared and what it would change (dry) or
 * changed (live). This log is the proof the sync behaves before it may write.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const vendorId = new URL(request.url).searchParams.get("vendor");
  const runs = await recentRuns(db, session.shop, vendorId);
  return { runs, filtered: !!vendorId };
};

export default function RunsPage() {
  const { runs, filtered } = useLoaderData<typeof loader>();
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
