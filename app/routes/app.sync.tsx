import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { createSyncApp, listSyncApps, removeSyncApp, setSyncMode, vendorsWithoutSyncApp } from "../lib/sync/apps.server";
import { reconcileAll } from "../lib/sync/reconcile.server";
import { vendorAccessToken } from "../lib/sync/tokens.server";
import { ensureSyncWebhooks } from "../lib/sync/webhooks.server";
import type { Fetcher } from "../lib/sync/oauth.server";
import { syncScopesText } from "../lib/sync/scopes";
import { portalBaseUrl } from "../lib/portal/context.server";
import { cell, headRow, input, muted, table, when } from "../lib/admin/ui";

/**
 * Inventory sync: one read-only app per vendor, installed on the vendor's own
 * Shopify store, keeps that vendor's stock on Setu Store up to date. This
 * page is where the team registers each app's credentials (created in the
 * Dev Dashboard) and watches where every vendor stands.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const [apps, vendors, pending] = await Promise.all([
    listSyncApps(db, session.shop),
    vendorsWithoutSyncApp(db, session.shop),
    db.variantMapping.groupBy({ by: ["vendorId"], where: { shop: session.shop, status: "proposed" }, _count: true }),
  ]);
  const toApprove = Object.fromEntries(pending.map((p) => [p.vendorId, p._count]));
  return { apps, vendors, toApprove, baseUrl: portalBaseUrl(request) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "add") {
    const r = await createSyncApp(db, session.shop, {
      vendorId: String(form.get("vendorId") ?? ""),
      vendorDomain: String(form.get("vendorDomain") ?? ""),
      clientId: String(form.get("clientId") ?? ""),
      clientSecret: String(form.get("clientSecret") ?? ""),
    }, actor);
    return r.ok ? { ok: true, message: "Sync app saved." } : { ok: false, error: r.error };
  }
  if (intent === "remove") {
    const ok = await removeSyncApp(db, session.shop, String(form.get("id") ?? ""), actor);
    return ok ? { ok: true, message: "Sync app removed." } : { ok: false, error: "Unknown sync app." };
  }
  if (intent === "set_mode") {
    const dryRun = String(form.get("mode")) !== "live";
    const ok = await setSyncMode(db, session.shop, String(form.get("id") ?? ""), dryRun, actor);
    return ok
      ? { ok: true, message: dryRun ? "Back to dry run: nothing will be written." : "Live: reconciles now write to Setu Store." }
      : { ok: false, error: "Unknown sync app." };
  }
  if (intent === "refresh_webhooks") {
    const app = await db.vendorSyncApp.findFirst({ where: { id: String(form.get("id") ?? ""), shop: session.shop } });
    if (!app || app.status !== "installed") return { ok: false, error: "That vendor isn't connected." };
    const token = await vendorAccessToken(db, app, fetch as unknown as Fetcher);
    if (!token.ok) return { ok: false, error: `No working token: ${token.reason}` };
    const hooks = await ensureSyncWebhooks(fetch as unknown as Fetcher, app.vendorDomain, token.accessToken, portalBaseUrl(request));
    return hooks.ok
      ? { ok: true, message: "Webhooks point at this server now." }
      : { ok: false, error: hooks.error ?? "Webhook subscription failed." };
  }
  if (intent === "reconcile") {
    const outcomes = await reconcileAll(db, session.shop, `manual:${actor}`);
    const ran = outcomes.filter((o) => o.ran);
    if (!ran.length) return { ok: false, error: "No connected vendor has approved pairs yet." };
    const problems = ran.filter((o) => o.error);
    const changes = ran.reduce((n, o) => n + (o.changes ?? 0), 0);
    return problems.length
      ? { ok: false, error: `${problems.length} vendor(s) had problems — see the runs page.` }
      : { ok: true, message: `Compared ${ran.length} vendor(s): ${changes} change(s) found. See the runs page.` };
  }
  return { ok: false, error: "Unknown action" };
};

const STATUS_TEXT: Record<string, string> = {
  configured: "Waiting for the vendor to install",
  installed: "Connected",
  needs_reinstall: "Needs a new install",
  uninstalled: "Removed by the vendor",
};

function AddForm({ vendors }: { vendors: { id: string; name: string; domain: string | null }[] }) {
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      if (fetcher.data.ok) shopify.toast.show(fetcher.data.message ?? "Saved");
      else shopify.toast.show(fetcher.data.error ?? "That didn't work", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);
  const [domain, setDomain] = useState("");
  return (
    <fetcher.Form method="post">
      <input type="hidden" name="intent" value="add" />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "end" }}>
        <label style={{ fontSize: 13 }}>Vendor<br />
          <select
            name="vendorId" required style={{ ...input, minWidth: 180 }}
            onChange={(e) => {
              // The vendor may have named their store in their brand details: offer it.
              const known = vendors.find((v) => v.id === e.target.value)?.domain;
              if (known) setDomain(known);
            }}
          >
            <option value="">Choose…</option>
            {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}{v.domain ? ` — ${v.domain}` : ""}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 13 }}>Their store (.myshopify.com)<br />
          <input name="vendorDomain" required placeholder="wearzing.myshopify.com" value={domain} onChange={(e) => setDomain(e.target.value)} style={{ ...input, minWidth: 230 }} />
        </label>
        <label style={{ fontSize: 13 }}>Client ID<br />
          <input name="clientId" required autoComplete="off" style={{ ...input, minWidth: 230 }} />
        </label>
        <label style={{ fontSize: 13 }}>Client secret<br />
          <input name="clientSecret" required type="password" autoComplete="off" style={{ ...input, minWidth: 230 }} />
        </label>
        <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>Save</s-button>
      </div>
    </fetcher.Form>
  );
}

export default function SyncPage() {
  const { apps, vendors, toApprove, baseUrl } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      if (fetcher.data.ok) shopify.toast.show(fetcher.data.message ?? "Done");
      else shopify.toast.show(fetcher.data.error ?? "That didn't work", { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);
  return (
    <s-page heading="Inventory sync">
      <s-section heading="How it works">
        <s-paragraph>
          Each vendor gets their own app (&ldquo;Setu Store Sync &ndash; vendor&rdquo;), created in the Shopify Dev
          Dashboard with <b>custom distribution</b> for their store and only the scopes <b>{syncScopesText}</b>. Set
          the app URL to <code>{baseUrl}/sync/install</code> and the redirect URL to <code>{baseUrl}/sync/callback</code>,
          save the credentials here, then send the vendor their install link (&ldquo;Copy install link&rdquo; in the
          row). The same note and link appear on the seller&apos;s own portal dashboard the moment the app is saved
          here, so they can connect themselves. One click connects their stock; the connection can only ever read.
        </s-paragraph>
      </s-section>

      <s-section heading={`Vendor apps (${apps.length})`}>
        {apps.length === 0 ? (
          <s-paragraph>No sync apps yet. Add the first one below.</s-paragraph>
        ) : (
          <table style={table}>
            <thead>
              <tr style={headRow}>
                <th style={cell}>Vendor</th>
                <th style={cell}>Their store</th>
                <th style={cell}>Client ID</th>
                <th style={cell}>Secret</th>
                <th style={cell}>Status</th>
                <th style={cell}>Mode</th>
                <th style={cell}>Installed</th>
                <th style={cell}>Matches</th>
                <th style={cell}>Problem</th>
                <th style={cell}></th>
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.id}>
                  <td style={cell}>{a.vendorName}</td>
                  <td style={cell}>{a.vendorDomain}</td>
                  <td style={cell}><code style={{ fontSize: 12 }}>{a.clientId}</code></td>
                  <td style={cell}><span style={muted}>&bull;&bull;&bull;&bull;{a.clientSecretHint}</span></td>
                  <td style={cell}>
                    {STATUS_TEXT[a.status] ?? a.status}
                    {a.status === "installed" && <div style={{ fontSize: 12, ...muted }}>token good until {when(a.tokenGoodUntil)}</div>}
                    {a.status !== "installed" && (
                      <div style={{ marginTop: 4 }}>
                        <s-button
                          variant="tertiary"
                          onClick={() => {
                            const link = `${baseUrl}/sync/install?shop=${encodeURIComponent(a.vendorDomain)}`;
                            navigator.clipboard?.writeText(link).then(
                              () => shopify.toast.show("Install link copied — send it to the seller"),
                              () => shopify.toast.show(link),
                            );
                          }}
                        >
                          Copy install link
                        </s-button>
                      </div>
                    )}
                  </td>
                  <td style={cell}>
                    {a.dryRun ? "Dry run" : <b>Live</b>}
                    <fetcher.Form
                      method="post"
                      onSubmit={(e) => {
                        if (a.dryRun && !confirm(`Go LIVE for ${a.vendorName}? Reconciles will write real quantities to Setu Store.`)) e.preventDefault();
                      }}
                    >
                      <input type="hidden" name="intent" value="set_mode" />
                      <input type="hidden" name="id" value={a.id} />
                      <input type="hidden" name="mode" value={a.dryRun ? "live" : "dry"} />
                      <s-button type="submit" variant="tertiary">{a.dryRun ? "Go live" : "Back to dry run"}</s-button>
                    </fetcher.Form>
                  </td>
                  <td style={cell}>{when(a.installedAt)}</td>
                  <td style={cell}>
                    <Link to={`/app/sync/matches?vendor=${encodeURIComponent(a.vendorId)}`}>Matches</Link>
                    {a.status === "installed" && (
                      <fetcher.Form method="post" style={{ display: "inline-block", marginLeft: 8 }}>
                        <input type="hidden" name="intent" value="refresh_webhooks" />
                        <input type="hidden" name="id" value={a.id} />
                        <s-button type="submit" variant="tertiary">Refresh webhooks</s-button>
                      </fetcher.Form>
                    )}
                    {toApprove[a.vendorId] ? <span style={{ marginLeft: 6, fontSize: 12, color: "#8a1f11" }}>{toApprove[a.vendorId]} to approve</span> : null}
                  </td>
                  <td style={{ ...cell, color: a.lastAuthError ? "#8a1f11" : undefined }}>{a.lastAuthError ?? "—"}</td>
                  <td style={cell}>
                    <fetcher.Form method="post" onSubmit={(e) => { if (!confirm("Remove this sync app and its stored credentials?")) e.preventDefault(); }}>
                      <input type="hidden" name="intent" value="remove" />
                      <input type="hidden" name="id" value={a.id} />
                      <s-button type="submit" variant="tertiary" tone="critical">Remove</s-button>
                    </fetcher.Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </s-section>

      <s-section heading="Reconcile">
        <s-paragraph>
          A reconcile compares every approved pair&apos;s quantity: Setu Store should show exactly what the vendor has
          (minus that vendor&apos;s safety buffer, if one is set). A vendor in <b>dry run</b> only gets changes
          recorded; a vendor switched <b>live</b> gets them written to Setu Store, under the safety cap.{" "}
          <Link to="/app/sync/runs">See all runs</Link>
        </s-paragraph>
        <fetcher.Form method="post">
          <input type="hidden" name="intent" value="reconcile" />
          <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>Run a reconcile now</s-button>
        </fetcher.Form>
      </s-section>

      <s-section heading="Add a vendor app">
        {vendors.length === 0 && apps.length > 0 ? (
          <s-paragraph>Every vendor already has a sync app.</s-paragraph>
        ) : (
          <AddForm vendors={vendors} />
        )}
        <s-paragraph>
          The client secret is stored encrypted and never shown again; only its last four characters stay readable.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
