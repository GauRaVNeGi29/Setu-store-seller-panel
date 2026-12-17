import { useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { readIds } from "../lib/admin/bulk.server";
import { BulkBar, SelectAllBox, SelectBox, useBulkAction, useSelection } from "../lib/admin/bulk";
import { cell, day, headRow, input, inr, muted, plural, ProductStatusBadge as StatusBadge, table, Tabs, vendorHref } from "../lib/admin/ui";
import { MARKET_STATUSES, MARKET_STATUS_LABEL } from "../lib/products/rules";
import { COMMON_REASONS, REASON_MAX, approveProducts, disapproveProducts, isTeamTab, listTeamProducts, setTeamStatuses, settleProblem, teamCounts } from "../lib/products/team.server";

/**
 * Products: the vendor products that need the team. Not a copy of the
 * Shopify catalogue.
 *  - Requires approval (opens first), Disapproved, Problems (out of step with
 *    Shopify, or a change that did not reach it), Deleted by vendor.
 *  - Find any product: a search over every vendor's products in any status,
 *    to open its review page and change its status.
 *  - Tick products to approve them, disapprove them with one reason, or set
 *    a status, together. Each product is handled on its own.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const q = new URL(request.url).searchParams;
  const view = q.get("view");
  const [counts, vendors] = await Promise.all([
    teamCounts(db, session.shop),
    db.vendor.findMany({ where: { shop: session.shop }, select: { id: true, vendorName: true, displayName: true }, orderBy: { vendorName: "asc" } }),
  ]);
  const vendorId = vendors.find((v) => v.id === q.get("vendor"))?.id ?? "";
  const list = await listTeamProducts(db, session.shop, { tab: isTeamTab(view) ? view : "waiting", q: q.get("q") ?? "", vendorId, page: Number(q.get("page")) || 1 });
  return { counts, list, vendors: vendors.map((v) => ({ id: v.id, name: v.displayName || v.vendorName })), reasons: COMMON_REASONS, reasonMax: REASON_MAX, statuses: MARKET_STATUSES.map((s) => ({ value: s, label: MARKET_STATUS_LABEL[s] })) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const f = (k: string) => String(form.get(k) ?? "");
  const intent = f("intent");
  const graphql = admin.graphql as never;
  if (intent === "products_approve") return approveProducts(db, graphql, session.shop, readIds(form), actor);
  if (intent === "products_disapprove") return disapproveProducts(db, graphql, session.shop, readIds(form), actor, f("reason"));
  if (intent === "products_status") return setTeamStatuses(db, graphql, session.shop, readIds(form), f("to"), actor);
  if (intent === "problem_retry" || intent === "problem_draft") {
    const r = await settleProblem(db, graphql, session.shop, f("id"), actor, intent === "problem_draft");
    return r.ok ? { ok: true, message: r.message, done: 1, failed: 0 } : { ok: false, error: r.error, done: 0, failed: 1 };
  }
  return { ok: false, error: "Unknown action", done: 0, failed: 0 };
};

const price = (min: string | null, max: string | null) => (min === null ? "–" : max === null || max === min ? inr(min) : `${inr(min)} to ${inr(max)}`);

export default function Products() {
  const { counts, list, vendors, reasons, reasonMax, statuses } = useLoaderData<typeof loader>();
  const sel = useSelection(list.products.map((p) => p.id));
  const filtered = !!(list.q || list.vendorId);
  const link = (o: { view?: string; page?: number } = {}) => {
    const q = new URLSearchParams();
    const view = o.view ?? list.tab;
    if (view !== "waiting") q.set("view", view);
    if (o.view === undefined) { if (list.q) q.set("q", list.q); if (list.vendorId) q.set("vendor", list.vendorId); }
    if ((o.page ?? 1) > 1) q.set("page", String(o.page));
    const s = q.toString();
    return `/app/products${s ? `?${s}` : ""}`;
  };
  const empty = list.tab === "waiting" ? "No product is waiting for approval." : list.tab === "disapproved" ? "No product is disapproved." : list.tab === "problems" ? "No product is out of step with Shopify."
    : list.tab === "deleted" ? "No vendor has deleted a product that was on sale." : "Search by title, SKU or barcode, or choose a vendor.";

  return (
    <s-page heading="Products">
      <Tabs label="Products" current={list.tab} tabs={[
        { id: "waiting", label: "Requires approval", to: link({ view: "waiting" }), count: counts.waiting },
        { id: "disapproved", label: "Disapproved", to: link({ view: "disapproved" }), count: counts.disapproved },
        { id: "problems", label: "Problems", to: link({ view: "problems" }), count: counts.problems },
        { id: "deleted", label: "Deleted by vendor", to: link({ view: "deleted" }), count: counts.deleted },
        { id: "all", label: "Find any product", to: link({ view: "all" }) },
      ]} />
      <s-section heading={list.tab === "all" ? "Find any product" : undefined}>
        <Form method="get" style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end", margin: "0 0 14px" }}>
          {list.tab !== "waiting" && <input type="hidden" name="view" value={list.tab} />}
          <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
            Title, SKU or barcode
            <input name="q" defaultValue={list.q} key={list.q} maxLength={100} style={{ ...input, minWidth: 220 }} />
          </label>
          <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
            Vendor
            <select name="vendor" defaultValue={list.vendorId} key={list.vendorId} style={{ ...input, minWidth: 200 }}>
              <option value="">All vendors</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <s-button type="submit">Show</s-button>
          {filtered && <s-link href={link({ view: list.tab })}>Clear</s-link>}
        </Form>

        {list.total === 0 ? (
          <s-paragraph>{filtered ? "No product matches." : empty}</s-paragraph>
        ) : (
          <>
            <s-paragraph>{plural(list.total, "product")}{filtered ? " match" : ""}{list.tab === "waiting" ? ", longest wait first" : ""}.</s-paragraph>
            {list.tab !== "deleted" && <ProductBulkBar sel={sel} reasons={reasons} reasonMax={reasonMax} statuses={statuses} />}
            <div style={{ overflowX: "auto" }}>
              <table style={table}>
                <thead>
                  <tr style={headRow}>
                    {list.tab !== "deleted" && <th style={{ ...cell, width: 20, paddingRight: 0 }}><SelectAllBox sel={sel} label="products on this page" /></th>}
                    <th style={cell}>Product</th>
                    <th style={cell}>Vendor</th>
                    <th style={cell}>Price</th>
                    <th style={cell}>Type</th>
                    <th style={cell}>{list.tab === "deleted" ? "Deleted" : "Sent"}</th>
                    <th style={cell}>Status</th>
                    <th style={cell}></th>
                  </tr>
                </thead>
                <tbody>
                  {list.products.map((p) => (
                    <tr key={p.id}>
                      {list.tab !== "deleted" && <td style={{ ...cell, paddingRight: 0 }}><SelectBox sel={sel} id={p.id} label={p.title} /></td>}
                      <td style={cell}>
                        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                          {p.imageUrl ? <img src={p.imageUrl} alt="" width={40} height={40} loading="lazy" style={{ borderRadius: 6, objectFit: "cover", border: "1px solid #e3e3e3", flex: "none" }} />
                            : <span aria-hidden="true" style={{ width: 40, height: 40, borderRadius: 6, background: "#f1f1f1", border: "1px solid #e3e3e3", flex: "none" }} />}
                          <div>
                            <s-link href={`/app/products/${p.id}`}><b>{p.title}</b></s-link>
                            <div style={muted}>{p.sku ?? "No SKU"}{p.note ? ` · ${p.note}` : ""}</div>
                            {p.problem && <div style={{ color: "#8e1f0b" }}>{p.problem}</div>}
                            {p.reason && <div style={muted}>Reason: {p.reason}</div>}
                          </div>
                        </div>
                      </td>
                      <td style={cell}><s-link href={vendorHref(p.vendor.vendorName)}>{p.vendor.name}</s-link></td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>{price(p.priceMin, p.priceMax)}</td>
                      <td style={cell}>{p.productType || <span style={muted}>–</span>}</td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>{p.deleted ? <>{day(p.deleted.at)}<div style={muted}>{p.deleted.by}</div></> : p.submittedAt ? day(p.submittedAt) : <span style={muted}>–</span>}</td>
                      <td style={cell}><StatusBadge status={p.status} /></td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>
                        {list.tab === "problems" ? <ProblemButtons id={p.id} live={p.problem?.includes("has not been approved") ?? false} /> : <s-link href={`/app/products/${p.id}`}>{list.tab === "waiting" ? "Review" : "Open"}</s-link>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {list.pages > 1 && (
          <s-paragraph>
            {list.page > 1 && <><s-link href={link({ page: list.page - 1 })}>Previous</s-link>{" "}</>}
            Page {list.page} of {list.pages}
            {list.page < list.pages && <>{" "}<s-link href={link({ page: list.page + 1 })}>Next</s-link></>}
          </s-paragraph>
        )}
        <s-paragraph>
          {list.tab === "problems"
            ? "A product is listed here when Shopify shows it on sale without an approval, or when a change did not reach Shopify. Read again once the cause is fixed."
            : "Approving makes a product Active in Shopify and publishes it to the Online Store and Point of Sale. A vendor's later change to anything but the title, price, MSRP or stock brings it back here."}
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

/** Read a problem product from Shopify again, or first put one that is on sale without approval back to Draft. */
function ProblemButtons({ id, live }: { id: string; live: boolean }) {
  const sel = useSelection([id]);
  const one = useBulkAction(sel);
  const send = (intent: string) => one.run(intent, { id });
  return (
    <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
      <s-link href={`/app/products/${id}`}>Open</s-link>
      <s-button variant="tertiary" {...(one.busy ? { disabled: true } : {})} onClick={() => send("problem_retry")}>Read again</s-button>
      {live && <s-button variant="tertiary" {...(one.busy ? { disabled: true } : {})} onClick={() => send("problem_draft")}>Back to Draft</s-button>}
      {one.error && <span style={{ color: "#8e1f0b", whiteSpace: "normal" }}>{one.error}</span>}
    </span>
  );
}

/** Approve, disapprove with one optional reason, or set a status, for the selected products. */
function ProductBulkBar({ sel, reasons, reasonMax, statuses }: { sel: ReturnType<typeof useSelection>; reasons: string[]; reasonMax: number; statuses: { value: string; label: string }[] }) {
  const bulk = useBulkAction(sel);
  const [mode, setMode] = useState<"" | "reason" | "status">("");
  const [reason, setReason] = useState("");
  const [to, setTo] = useState("draft");
  const off = bulk.busy ? { disabled: true } : {};
  return (
    <>
      <BulkBar sel={sel} noun={["product", "products"]}>
        {mode === "reason" ? (
          <>
            <label htmlFor="bulk-reason" style={{ fontSize: 13 }}>Reason, if any. The vendors see it.</label>
            <input id="bulk-reason" list="bulk-reasons" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={reasonMax} style={{ ...input, minWidth: 280 }} />
            <datalist id="bulk-reasons">{reasons.map((r) => <option key={r} value={r} />)}</datalist>
            <s-button tone="critical" variant="primary" {...off} onClick={() => { bulk.run("products_disapprove", { reason }); setMode(""); setReason(""); }}>Disapprove {sel.count}</s-button>
            <s-button variant="tertiary" onClick={() => setMode("")}>Cancel</s-button>
          </>
        ) : mode === "status" ? (
          <>
            <label htmlFor="bulk-status" style={{ fontSize: 13 }}>Set status to</label>
            <select id="bulk-status" value={to} onChange={(e) => setTo(e.target.value)} style={input}>
              {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
            <s-button variant="primary" {...off} onClick={() => { bulk.run("products_status", { to }); setMode(""); }}>Set for {sel.count}</s-button>
            <s-button variant="tertiary" onClick={() => setMode("")}>Cancel</s-button>
          </>
        ) : (
          <>
            <s-button variant="primary" {...off} {...(bulk.pending === "products_approve" ? { loading: true } : {})} onClick={() => bulk.run("products_approve")}>Approve</s-button>
            <s-button tone="critical" {...off} onClick={() => setMode("reason")}>Disapprove…</s-button>
            <s-button {...off} onClick={() => setMode("status")}>Change status…</s-button>
          </>
        )}
      </BulkBar>
      {bulk.error && <s-banner tone="critical">{bulk.error}</s-banner>}
    </>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
