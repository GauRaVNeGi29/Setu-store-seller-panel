import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { flagsOf, vendorCounts } from "../lib/admin/vendors.server";
import { portalBaseUrl } from "../lib/portal/context.server";
import { updateAllStoreListings } from "../lib/storefront/update.server";
import { cell, headRow, inr, table, Tabs, vendorHref, vendorTabs } from "../lib/admin/ui";
import { VendorList } from "../lib/admin/vendor-list";
import { bulkVendorAction, manageVendorAction } from "../lib/admin/manage.server";

/**
 * Vendors: everything about sellers in one place.
 *  - All vendors: every vendor with portal access, with owner, people,
 *    commission, minimum order, processing time, rating, sales and status.
 *  - Needs attention: only the vendors with something for the team to do.
 *  - Sign-ups: new sellers waiting for approval (its own page, same tabs).
 *  - Without portal access: Shopify vendors that have orders but no account.
 * Each vendor has "Manage": change its status (Active, Needs approval,
 * Paused) or delete it with all its data.
 */
const VIEWS = ["all", "attention", "no-access"] as const;
type View = (typeof VIEWS)[number];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const asked = new URL(request.url).searchParams.get("view");
  const view: View = (VIEWS as readonly string[]).includes(asked ?? "") ? (asked as View) : "all";
  const { vendors, overview, noAccess, counts } = await vendorCounts(db, session.shop);
  const sales = new Map(overview.vendors.map((v) => [v.vendorName, v]));
  const rows = vendors.map((v) => {
    const s = sales.get(v.vendorName);
    return { ...v, flags: flagsOf(v), net: s?.net ?? null, orders: s?.orders ?? 0, unitsToShip: s?.unitsToShip ?? 0 };
  });
  return {
    view, counts, portalUrl: portalBaseUrl(request),
    vendors: view === "attention" ? rows.filter((v) => v.flags.length > 0) : rows,
    noAccess,
    storeNotUpdated: vendors.filter((v) => v.store !== "ok").length,
  };
};

/** Status and delete (Manage), and copying every vendor's brand details to its store listing. */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const form = await request.formData();
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const managed = await manageVendorAction(db, admin.graphql, session.shop, form, actor);
  if (managed) return managed;
  const bulk = await bulkVendorAction(db, admin.graphql, session.shop, form, actor);
  if (bulk) return bulk;
  if (form.get("intent") !== "store_listings") return { ok: false, error: "Unknown action" };
  const r = await updateAllStoreListings(db, session.shop);
  if (!r.failed.length) return { ok: true, message: `Store listings updated (${r.updated} of ${r.total})` };
  const first = r.failed[0];
  return {
    ok: false,
    error: r.stopped
      ? first.error
      : `${r.updated} of ${r.total} updated. Not updated: ${r.failed.map((f) => `${f.name} (${f.error})`).join("; ")}`,
  };
};

export default function Vendors() {
  const { view, counts, vendors, noAccess, storeNotUpdated, portalUrl } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  useEffect(() => {
    const r = fetcher.data;
    if (r?.ok && "message" in r && r.message) shopify.toast.show(r.message);
  }, [fetcher.data, shopify]);

  return (
    <s-page heading="Vendors" inlineSize="large">
      {/* Top right of the page: the seller panel, opened in a new tab. A real link
          with target _blank: the seller panel refuses to load inside Shopify admin's frame, so it must never open there. */}
      <s-button slot="secondary-actions" href={`${portalUrl}/portal/login`} target="_blank">Open seller panel</s-button>
      <Tabs label="Vendors" current={view} tabs={vendorTabs(counts)} />
      {fetcher.data && !fetcher.data.ok && "error" in fetcher.data && <s-banner tone="critical">{fetcher.data.error}</s-banner>}

      {view === "no-access" ? (
        <s-section heading="Shopify vendors without portal access">
          <s-paragraph>
            These vendor names appear on orders, but nobody can sign in to the vendor portal for them yet. Open one to set up access, or approve a sign-up for it.
          </s-paragraph>
          {noAccess.length === 0 ? (
            <s-paragraph>Every vendor with an order has portal access.</s-paragraph>
          ) : (
            <table style={table}>
              <thead>
                <tr style={headRow}>
                  <th style={cell}>Shopify vendor</th>
                  <th style={cell}>Orders</th>
                  <th style={cell}>Net sales</th>
                  <th style={cell}>Units to ship</th>
                </tr>
              </thead>
              <tbody>
                {noAccess.map((v) => (
                  <tr key={v.vendorName}>
                    <td style={cell}><s-link href={vendorHref(v.vendorName)}>{v.vendorName}</s-link></td>
                    <td style={cell}>{v.orders}</td>
                    <td style={cell}>{inr(v.net)}</td>
                    <td style={cell}>{v.unitsToShip}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </s-section>
      ) : (
        <s-section heading={view === "attention" ? "Vendors that need something from you" : "Vendors with portal access"}>
          <VendorList
            vendors={vendors}
            emptyText={view === "attention"
              ? "No vendor needs anything from you."
              : "No vendor has portal access yet. Approve a sign-up, or set up access for a vendor under “Without portal access”."}
          />
        </s-section>
      )}

      {view === "all" && (
        <s-section heading="Tools">
          <s-paragraph>
            <b>Store listings.</b> Each vendor&apos;s logo, brand name, descriptions, minimum order value, processing time and brand values are copied to the store
            whenever details are saved. {storeNotUpdated > 0
              ? <>{storeNotUpdated} {storeNotUpdated === 1 ? "vendor's listing isn't" : "vendors' listings aren't"} up to date.</>
              : <>All listings are up to date.</>}
          </s-paragraph>
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="store_listings" />
            <s-button type="submit" {...(fetcher.state !== "idle" ? { loading: true } : {})}>Update all store listings</s-button>
          </fetcher.Form>
          <s-paragraph>
            <b>Seller panel.</b> Sellers sign in at {portalUrl}/portal/login. To see exactly what one vendor sees, open the vendor and choose &ldquo;View portal&rdquo;.
          </s-paragraph>
          <s-button href={`${portalUrl}/portal/login`} target="_blank">Open seller panel</s-button>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
