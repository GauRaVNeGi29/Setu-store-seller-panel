import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { decideMapping, mappingOverview, runMatching } from "../lib/sync/matching.server";
import { cell, headRow, muted, plural, table, Tabs, when } from "../lib/admin/ui";
import { readIds, runEach } from "../lib/admin/bulk.server";
import { BulkBar, SelectAllBox, SelectBox, useBulkAction, useSelection, type Selection } from "../lib/admin/bulk";

/**
 * The pairs for one vendor: which of their variants is which of ours.
 * sku/barcode pairs arrive approved; fuzzy ones wait under "To approve" for
 * a person's yes or no (one at a time, or tick several and approve or reject
 * them together). Unmapped shows what has no partner (from the last run).
 */

const VIEWS = ["proposed", "approved", "rejected", "unmapped"] as const;
type View = (typeof VIEWS)[number];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const vendorId = url.searchParams.get("vendor") ?? "";
  const asked = url.searchParams.get("view");
  const view: View = (VIEWS as readonly string[]).includes(asked ?? "") ? (asked as View) : "proposed";

  const vendor = await db.vendor.findFirst({ where: { id: vendorId, shop: session.shop }, include: { syncApp: true } });
  if (!vendor) throw new Response("Unknown vendor", { status: 404 });

  const { mappings, lastRun } = await mappingOverview(db, session.shop, vendorId);
  return {
    view,
    vendorId,
    vendorName: vendor.displayName || vendor.vendorName,
    connected: vendor.syncApp?.status === "installed",
    mappings,
    lastRun,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const vendorId = String(form.get("vendorId") ?? "");

  if (intent === "run") {
    const r = await runMatching(db, session.shop, vendorId, actor);
    return r.ok
      ? {
          ok: true,
          message: `Matched: ${r.counts.newSku} by SKU, ${r.counts.newBarcode} by barcode, ${r.counts.newFuzzy} to approve. Unmapped: ${
            r.counts.unmappedVendor + r.counts.unmappedSetu
          }.`,
        }
      : { ok: false, error: r.error };
  }
  if (intent === "pairs_approve" || intent === "pairs_reject") {
    const approve = intent === "pairs_approve";
    const r = await runEach(readIds(form), (id) => decideMapping(db, session.shop, id, approve ? "approved" : "rejected", actor),
      (n) => `${plural(n, "pair")} ${approve ? "approved" : "rejected"}.`);
    return r.ok ? { ok: true, message: r.message } : { ok: false, error: r.error };
  }
  if (intent === "approve" || intent === "reject") {
    const r = await decideMapping(db, session.shop, String(form.get("id") ?? ""), intent === "approve" ? "approved" : "rejected", actor);
    return r.ok ? { ok: true, message: intent === "approve" ? "Pair approved." : "Pair rejected." } : { ok: false, error: r.error };
  }
  return { ok: false, error: "Unknown action" };
};

const METHOD_TEXT = { sku: "same SKU", barcode: "same barcode", fuzzy: "looks alike", manual: "paired by hand" } as const;

function useToast(fetcher: ReturnType<typeof useFetcher<typeof action>>) {
  const shopify = useAppBridge();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      if (fetcher.data.ok) shopify.toast.show(fetcher.data.message ?? "Done");
      else shopify.toast.show(fetcher.data.error ?? "That didn't work", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);
}

export default function MatchesPage() {
  const { view, vendorId, vendorName, connected, mappings, lastRun } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const runFetcher = useFetcher<typeof action>();
  const decideFetcher = useFetcher<typeof action>();
  useToast(runFetcher);
  useToast(decideFetcher);

  const counts = {
    proposed: mappings.filter((m) => m.status === "proposed").length,
    approved: mappings.filter((m) => m.status === "approved").length,
    rejected: mappings.filter((m) => m.status === "rejected").length,
    unmapped: lastRun?.unmapped.length ?? 0,
  };
  const href = (v: View) => `/app/sync/matches?vendor=${encodeURIComponent(params.get("vendor") ?? vendorId)}&view=${v}`;
  const shown = mappings.filter((m) => m.status === view);
  const sel = useSelection(view === "proposed" ? shown.map((m) => m.id) : []);

  return (
    <s-page heading={`Matches – ${vendorName}`}>
      <s-section>
        <s-paragraph>
          Each row pairs one of {vendorName}&apos;s variants with one of Setu Store&apos;s. Only approved pairs will
          ever sync stock. Last read: {lastRun ? when(lastRun.at) : "never"}
          {lastRun ? ` — ${lastRun.vendorVariants} variants on their store, ${lastRun.setuVariants} on Setu Store.` : "."}
        </s-paragraph>
        <runFetcher.Form method="post">
          <input type="hidden" name="intent" value="run" />
          <input type="hidden" name="vendorId" value={vendorId} />
          <s-button type="submit" {...(runFetcher.state !== "idle" ? { loading: true } : {})} {...(!connected ? { disabled: true } : {})}>
            Read both stores and match
          </s-button>
        </runFetcher.Form>
        {!connected && <s-paragraph>The vendor&apos;s sync app isn&apos;t connected, so their catalogue can&apos;t be read.</s-paragraph>}
      </s-section>

      <s-section>
        <Tabs
          label="Match views"
          current={view}
          tabs={[
            { id: "proposed", to: href("proposed"), label: "To approve", count: counts.proposed },
            { id: "approved", to: href("approved"), label: "Approved", count: counts.approved },
            { id: "rejected", to: href("rejected"), label: "Rejected", count: counts.rejected },
            { id: "unmapped", to: href("unmapped"), label: "Unmapped", count: counts.unmapped },
          ]}
        />

        {view === "unmapped" ? (
          !lastRun || lastRun.unmapped.length === 0 ? (
            <s-paragraph>Nothing unmapped in the last read.</s-paragraph>
          ) : (
            <table style={table}>
              <thead>
                <tr style={headRow}>
                  <th style={cell}>Where it exists</th>
                  <th style={cell}>Variant</th>
                  <th style={cell}>SKU</th>
                </tr>
              </thead>
              <tbody>
                {lastRun.unmapped.map((u, i) => (
                  <tr key={i}>
                    <td style={cell}>{u.side === "vendor" ? `Only on ${vendorName}'s store` : "Only on Setu Store"}</td>
                    <td style={cell}>{u.title}</td>
                    <td style={cell}>{u.sku ?? <span style={muted}>no SKU</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : shown.length === 0 ? (
          <s-paragraph>
            {view === "proposed" ? "Nothing waiting for approval." : view === "approved" ? "No approved pairs yet." : "No rejected pairs."}
          </s-paragraph>
        ) : (
          <>
          {view === "proposed" && <PairsBulkBar sel={sel} />}
          <table style={table}>
            <thead>
              <tr style={headRow}>
                {view === "proposed" && <th style={{ ...cell, width: 20, paddingRight: 0 }}><SelectAllBox sel={sel} label="pairs to approve" /></th>}
                <th style={cell}>On {vendorName}&apos;s store</th>
                <th style={cell}>On Setu Store</th>
                <th style={cell}>Why paired</th>
                {view !== "proposed" && <th style={cell}>Decided by</th>}
                {view === "proposed" && <th style={cell}></th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((m) => (
                <tr key={m.id}>
                  {view === "proposed" && <td style={{ ...cell, width: 20, paddingRight: 0 }}><SelectBox sel={sel} id={m.id} label={`pair ${m.vendorTitle}`} /></td>}
                  <td style={cell}>
                    {m.vendorTitle}
                    <div style={{ fontSize: 12, ...muted }}>{m.vendorSku ?? "no SKU"}</div>
                  </td>
                  <td style={cell}>
                    {m.setuTitle}
                    <div style={{ fontSize: 12, ...muted }}>{m.setuSku ?? "no SKU"}</div>
                  </td>
                  <td style={cell}>
                    {METHOD_TEXT[m.method]}
                    {m.method === "fuzzy" && <span style={muted}> ({m.confidence}% alike)</span>}
                  </td>
                  {view !== "proposed" && <td style={cell}>{m.decidedBy ?? "—"}</td>}
                  {view === "proposed" && (
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>
                      <decideFetcher.Form method="post" style={{ display: "inline-block", marginRight: 6 }}>
                        <input type="hidden" name="intent" value="approve" />
                        <input type="hidden" name="vendorId" value={vendorId} />
                        <input type="hidden" name="id" value={m.id} />
                        <s-button type="submit" variant="primary">Approve</s-button>
                      </decideFetcher.Form>
                      <decideFetcher.Form method="post" style={{ display: "inline-block" }}>
                        <input type="hidden" name="intent" value="reject" />
                        <input type="hidden" name="vendorId" value={vendorId} />
                        <input type="hidden" name="id" value={m.id} />
                        <s-button type="submit" variant="tertiary" tone="critical">Reject</s-button>
                      </decideFetcher.Form>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          </>
        )}
      </s-section>
    </s-page>
  );
}

/** Approve or reject the selected pairs together. */
function PairsBulkBar({ sel }: { sel: Selection }) {
  const bulk = useBulkAction(sel);
  return (
    <>
      <BulkBar sel={sel} noun={["pair", "pairs"]}>
        <s-button variant="primary" {...(bulk.busy ? { disabled: true } : {})} {...(bulk.pending === "pairs_approve" ? { loading: true } : {})}
          onClick={() => bulk.run("pairs_approve")}>Approve</s-button>
        <s-button tone="critical" {...(bulk.busy ? { disabled: true } : {})} {...(bulk.pending === "pairs_reject" ? { loading: true } : {})}
          onClick={() => bulk.run("pairs_reject")}>Reject</s-button>
      </BulkBar>
      {bulk.error && <s-banner tone="critical">{bulk.error}</s-banner>}
    </>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
