import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { approveSignup, listSignups, rejectSignup } from "../lib/vendors/vendors.server";
import { vendorCounts } from "../lib/admin/vendors.server";
import { plural, Tabs, vendorTabs } from "../lib/admin/ui";
import { readIds, runEach } from "../lib/admin/bulk.server";
import { BulkBar, SelectAllBox, SelectBox, useBulkAction, useSelection, type Selection } from "../lib/admin/bulk";

/**
 * Sign-ups waiting for review: one of the views of Vendors (same tabs). Approving links the person to a Shopify vendor
 * name; from then on they see that vendor's orders. Until then they see nothing.
 * Tick several sign-ups to approve them together (each under the vendor name in
 * its own card) or decline them together.
 */

const VENDORS_QUERY = `#graphql
  query SetuVendorNames { productVendors(first: 250) { nodes } }`;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const [pending, rejected, vendorsRes, { counts }] = await Promise.all([
    listSignups(db, session.shop, "pending"),
    listSignups(db, session.shop, "rejected"),
    admin.graphql(VENDORS_QUERY).then((r) => r.json()).catch(() => null),
    vendorCounts(db, session.shop),
  ]);
  const shopifyVendors: string[] = vendorsRes?.data?.productVendors?.nodes ?? [];
  return { pending, rejected: rejected.slice(-20).reverse(), shopifyVendors, counts };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const userId = String(form.get("userId") ?? "");
  if (form.get("intent") === "signups_approve" || form.get("intent") === "signups_reject") {
    const ids = readIds(form);
    const people = await db.vendorUser.findMany({ where: { shop: session.shop, id: { in: ids } }, select: { id: true, name: true, email: true } });
    const who = new Map(people.map((p) => [p.id, p.name || p.email]));
    const label = (id: string) => who.get(id) ?? "A sign-up that no longer exists";
    if (form.get("intent") === "signups_reject") {
      const r = await runEach(ids, (id) => rejectSignup(db, session.shop, id, actor), (n) => `${plural(n, "sign-up")} declined`, label);
      return r.ok ? { ok: true, message: r.message } : { ok: false, error: r.error };
    }
    let names: Record<string, string> = {};
    try { names = JSON.parse(String(form.get("names") ?? "{}")); } catch { /* none given */ }
    const r = await runEach(ids, (id) => {
      const name = String(names[id] ?? "").trim();
      return name ? approveSignup(db, session.shop, id, name, actor) : Promise.resolve({ ok: false, error: "no vendor name given in its card" });
    }, (n) => `${plural(n, "sign-up")} approved – they can now see their orders`, label);
    return r.ok ? { ok: true, message: r.message } : { ok: false, error: r.error };
  }
  if (form.get("intent") === "approve") {
    const r = await approveSignup(db, session.shop, userId, String(form.get("vendorName") ?? ""), actor);
    return r.ok ? { ok: true, message: "Approved – they can now see their orders" } : r;
  }
  if (form.get("intent") === "reject") {
    const r = await rejectSignup(db, session.shop, userId, actor);
    return r.ok ? { ok: true, message: "Sign-up declined" } : r;
  }
  return { ok: false, error: "Unknown action" };
};

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

type Signup = Awaited<ReturnType<typeof loader>>["pending"][number];

function SignupCard({ s, vendors, vendorName, setVendorName, sel }: { s: Signup; vendors: string[]; vendorName: string; setVendorName: (v: string) => void; sel: Selection }) {
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const busy = fetcher.state !== "idle";
  const a = s.application;
  useEffect(() => {
    const r = fetcher.data;
    if (r && "message" in r && r.message) shopify.toast.show(r.message);
  }, [fetcher.data, shopify]);
  const listId = `vendors-${s.id}`;

  // Sign-up asks for the person's details and the brand name. Older sign-ups also carried a city and state; show them if present.
  const rows: [string, string | null | undefined][] = [
    ["Seller name", s.name],
    ["Email", s.email],
    ["Phone", s.phone],
    ...(a.brandName ? ([["Brand name (from sign-up)", a.brandName]] as [string, string][]) : []),
    ...(a.city || a.state ? ([["City / state", [a.city, a.state].filter(Boolean).join(", ")]] as [string, string][]) : []),
  ];

  return (
    <s-section heading={s.name || s.email}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, margin: "0 0 6px" }}>
        <SelectBox sel={sel} id={s.id} label={s.name || s.email} /> <span aria-hidden="true">Select</span>
      </div>
      <s-paragraph>Signed up {when(s.createdAt)}</s-paragraph>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <td style={{ padding: "4px 8px 4px 0", color: "#666", width: 130, verticalAlign: "top" }}>{k}</td>
              <td style={{ padding: "4px 0", whiteSpace: "pre-wrap" }}>{v || "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {fetcher.data && "error" in fetcher.data && fetcher.data.error && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
        <label htmlFor={`v-${s.id}`} style={{ fontSize: 13 }}>Sells on Setu Store as</label>
        <input
          id={`v-${s.id}`} list={listId} value={vendorName} onChange={(e) => setVendorName(e.target.value)}
          placeholder="Shopify vendor name" style={{ padding: 6, minWidth: 240 }}
        />
        <datalist id={listId}>{vendors.map((v) => <option key={v} value={v} />)}</datalist>
        <s-button variant="primary" {...(busy || !vendorName.trim() ? { disabled: true } : {})}
          onClick={() => fetcher.submit({ intent: "approve", userId: s.id, vendorName }, { method: "POST" })}>Approve</s-button>
        <s-button tone="critical" variant="tertiary" {...(busy ? { disabled: true } : {})}
          onClick={() => fetcher.submit({ intent: "reject", userId: s.id }, { method: "POST" })}>Decline</s-button>
      </div>
      <s-paragraph>
        They will see orders for products whose Shopify vendor is exactly this name.
        {vendorName && !vendors.includes(vendorName.trim()) && " No products use this vendor name yet."}
      </s-paragraph>
    </s-section>
  );
}

/** The vendor name each sign-up starts with: the Shopify vendor whose name matches the brand they gave, if any. */
const guessOf = (s: Signup, vendors: string[]) => vendors.find((v) => v.toLowerCase() === (s.application.brandName ?? "").trim().toLowerCase()) ?? "";

export default function Signups() {
  const { pending, rejected, shopifyVendors, counts } = useLoaderData<typeof loader>();
  const sel = useSelection(pending.map((s) => s.id));
  const [names, setNames] = useState<Record<string, string>>({});
  const nameOf = (s: Signup) => names[s.id] ?? guessOf(s, shopifyVendors);

  return (
    <s-page heading="Vendors">
      <Tabs label="Vendors" current="signups" tabs={vendorTabs(counts)} />
      {pending.length === 0 ? (
        <s-section heading="Sign-ups waiting for approval"><s-paragraph>No sign-ups are waiting.</s-paragraph></s-section>
      ) : (
        <>
          <s-section>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
              <SelectAllBox sel={sel} label="sign-ups" /> <span>Select all {plural(pending.length, "sign-up")} to approve or decline them together</span>
            </div>
          </s-section>
          <SignupBulkBar sel={sel} names={Object.fromEntries(pending.map((s) => [s.id, nameOf(s)]))} />
          {pending.map((s) => (
            <SignupCard key={s.id} s={s} vendors={shopifyVendors} sel={sel}
              vendorName={nameOf(s)} setVendorName={(v) => setNames((n) => ({ ...n, [s.id]: v }))} />
          ))}
        </>
      )}
      {rejected.length > 0 && (
        <s-section heading="Recently declined">
          {rejected.map((s) => (
            <s-paragraph key={s.id}>{s.name ?? "–"} · {s.email} · declined {s.reviewedAt ? when(s.reviewedAt) : ""}</s-paragraph>
          ))}
        </s-section>
      )}
    </s-page>
  );
}

/** Approve the selected sign-ups (each under the vendor name in its card) or decline them. */
function SignupBulkBar({ sel, names }: { sel: Selection; names: Record<string, string> }) {
  const bulk = useBulkAction(sel);
  const missing = sel.selected.filter((id) => !names[id]?.trim()).length;
  return (
    <>
      <BulkBar sel={sel} noun={["sign-up", "sign-ups"]}>
        {missing > 0 && <span style={{ fontSize: 13, color: "#8a5a12" }}>{missing} without a vendor name</span>}
        <s-button variant="primary" {...(bulk.busy || missing === sel.count ? { disabled: true } : {})} {...(bulk.pending === "signups_approve" ? { loading: true } : {})}
          onClick={() => bulk.run("signups_approve", { names: JSON.stringify(Object.fromEntries(sel.selected.map((id) => [id, names[id] ?? ""]))) })}>Approve</s-button>
        <s-button tone="critical" {...(bulk.busy ? { disabled: true } : {})} {...(bulk.pending === "signups_reject" ? { loading: true } : {})}
          onClick={() => bulk.run("signups_reject")}>Decline</s-button>
      </BulkBar>
      {bulk.error && <s-banner tone="critical">{bulk.error}</s-banner>}
    </>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
