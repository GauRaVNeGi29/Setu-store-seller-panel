import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { cell, day, headRow, input, inr, muted, ProductStatusBadge, table, vendorHref, when } from "../lib/admin/ui";
import { MARKET_STATUSES, MARKET_STATUS_LABEL } from "../lib/products/rules";
import { ProductError } from "../lib/products/shopify.server";
import { COMMON_REASONS, REASON_MAX, approveProduct, deleteForGood, disapproveProduct, loadTeamProduct, restoreApproved, restoreDeleted, setTeamStatus, settleProblem } from "../lib/products/team.server";

/**
 * One vendor product, for review: everything the vendor entered, read from
 * Shopify as it is now; what changed since the approved version; the review
 * history; and the team's actions (approve, disapprove with a reason, set a
 * status, restore the approved version, restore or delete a product the
 * vendor deleted).
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  let p;
  try {
    p = await loadTeamProduct(db, admin.graphql as never, session.shop, params.id ?? "");
  } catch (e) {
    if (e instanceof ProductError) throw new Response("Shopify could not be read just now. Try again in a minute.", { status: 503 });
    throw e;
  }
  if (!p) throw new Response("This product was not found.", { status: 404 });
  return { p, reasons: COMMON_REASONS, reasonMax: REASON_MAX, statuses: MARKET_STATUSES.filter((s) => s !== p.status).map((s) => ({ value: s, label: MARKET_STATUS_LABEL[s] })) };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const f = (k: string) => String(form.get(k) ?? "");
  const id = params.id ?? "";
  const graphql = admin.graphql as never;
  const intent = f("intent");
  const r =
    intent === "approve" ? await approveProduct(db, graphql, session.shop, id, actor)
    : intent === "disapprove" ? await disapproveProduct(db, graphql, session.shop, id, actor, f("reason"))
    : intent === "status" ? await setTeamStatus(db, graphql, session.shop, id, f("to"), actor, f("reason"))
    : intent === "restore_approved" ? await restoreApproved(db, graphql, session.shop, id, actor)
    : intent === "restore_deleted" ? await restoreDeleted(db, graphql, session.shop, id, actor)
    : intent === "delete_for_good" ? await deleteForGood(db, graphql, session.shop, id, actor)
    : intent === "problem_retry" || intent === "problem_draft" ? await settleProblem(db, graphql, session.shop, id, actor, intent === "problem_draft")
    : { ok: false as const, error: "Unknown action" };
  return { intent, ...(r.ok ? { ok: true as const, message: r.message, error: undefined } : { ok: false as const, error: r.error, message: undefined }) };
};

const DECISION: Record<string, string> = { waiting: "Waiting", approved: "Approved", disapproved: "Disapproved", withdrawn: "Withdrawn" };
const UNIT: Record<string, string> = { GRAMS: "g", KILOGRAMS: "kg", OUNCES: "oz", POUNDS: "lb" };
const label = { fontSize: 12, color: "#616161", margin: "0 0 2px" } as const;
const dl = { display: "grid", gridTemplateColumns: "minmax(110px, 160px) 1fr", gap: "8px 14px", margin: 0, fontSize: 13 } as const;

export default function ReviewProduct() {
  const { p, reasons, reasonMax, statuses } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const seen = useRef<unknown>(null);
  const [reason, setReason] = useState("");
  const [to, setTo] = useState<string>(statuses[0]?.value ?? "draft");
  const [sure, setSure] = useState(false);
  const busy = fetcher.state !== "idle";
  const off = busy ? { disabled: true } : {};
  const send = (intent: string, extra: Record<string, string> = {}) => fetcher.submit({ intent, ...extra }, { method: "POST" });
  const data = fetcher.data;
  useEffect(() => {
    if (!data || seen.current === data || fetcher.state !== "idle") return;
    seen.current = data;
    if (data.ok && data.message) shopify.toast.show(data.message);
    if (data.ok && data.intent === "delete_for_good") window.location.assign("/app/products?view=deleted");
  }, [data, fetcher.state, shopify]);

  const c = p.content;
  const waiting = p.status === "requires_approval";
  const shared = c?.variants[0];

  return (
    <s-page heading={p.title}>
      <s-link slot="breadcrumb-actions" href="/app/products">Products</s-link>

      {data && !data.ok && <s-banner tone="critical">{data.error}</s-banner>}
      {p.deleted && <s-banner tone="warning">The vendor deleted this product on {day(p.deleted.at)} ({p.deleted.by}). It is archived in Shopify and hidden from the vendor.</s-banner>}
      {p.problem && <s-banner tone="critical">{p.problem.text}</s-banner>}
      {p.vendorMismatch && <s-banner tone="critical">In Shopify this product&apos;s Vendor is “{p.inShopify?.vendor}”, not “{p.vendor.vendorName}”. It can&apos;t be approved until the Vendor is corrected in Shopify admin.</s-banner>}
      {!c && <s-banner tone="warning">This product is not in Shopify{p.inShopify === null ? "" : " any more"}. There is nothing to review.</s-banner>}

      <s-section heading="Decision">
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", margin: "0 0 12px" }}>
          <ProductStatusBadge status={p.status} />
          <span style={muted}>
            {waiting ? "Waiting for your decision." : p.status === "active" ? `On sale${p.approvedAt ? `, approved ${day(p.approvedAt)}` : ""}.` : p.status === "disapproved" ? "Not on sale. The vendor can change it and send it again." : "Not waiting for a decision."}
          </span>
        </div>

        {p.deleted ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <s-button {...off} onClick={() => send("restore_deleted")}>Restore as a Draft</s-button>
            {sure ? (
              <>
                <span style={{ fontSize: 13 }}>This removes it from Shopify too, and can&apos;t be undone.</span>
                <s-button tone="critical" variant="primary" {...off} onClick={() => send("delete_for_good")}>Yes, delete for good</s-button>
                <s-button variant="tertiary" onClick={() => setSure(false)}>Cancel</s-button>
              </>
            ) : <s-button tone="critical" {...off} onClick={() => setSure(true)}>Delete for good…</s-button>}
          </div>
        ) : (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", margin: "0 0 14px" }}>
              {p.status !== "active" && c && <s-button variant="primary" {...off} {...(busy && fetcher.formData?.get("intent") === "approve" ? { loading: true } : {})} onClick={() => send("approve")}>Approve and put on sale</s-button>}
              {p.canRestore && <s-button {...off} onClick={() => send("restore_approved")}>Restore last approved version</s-button>}
              {p.problem && <s-button {...off} onClick={() => send("problem_retry")}>Read from Shopify again</s-button>}
              {p.problem?.kind === "out_of_step" && <s-button {...off} onClick={() => send("problem_draft")}>Put back to Draft in Shopify</s-button>}
            </div>

            {p.status !== "disapproved" && (
              <div style={{ display: "grid", gap: 6, maxWidth: 640, margin: "0 0 14px" }}>
                <label htmlFor="reason" style={{ fontSize: 13, fontWeight: 600 }}>Disapprove</label>
                <select aria-label="Common reasons" value="" onChange={(e) => { if (e.target.value) setReason(e.target.value); }} style={input}>
                  <option value="">Pick a common reason, or write your own below</option>
                  {reasons.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <textarea id="reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={reasonMax} rows={3} placeholder="Reason (optional). The vendor sees this beside the product." style={{ ...input, resize: "vertical" }} />
                <div><s-button tone="critical" {...off} onClick={() => { send("disapprove", { reason }); setReason(""); }}>{reason.trim() ? "Disapprove with this reason" : "Disapprove without a reason"}</s-button></div>
              </div>
            )}

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" }}>
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                Or set the status
                <select value={to} onChange={(e) => setTo(e.target.value)} style={input}>
                  {statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </select>
              </label>
              <s-button {...off} onClick={() => send("status", { to, reason })}>Set status</s-button>
              <span style={{ ...muted, fontSize: 12, maxWidth: 420 }}>Active and Unlisted approve the product as it is now. Draft, Archived and Requires approval take it off sale.</span>
            </div>
          </>
        )}
      </s-section>

      {p.changes.length > 0 && (
        <s-section heading={p.status === "active" || p.status === "unlisted" ? "Changed since it was approved" : "What changed since the approved version"}>
          <div style={{ overflowX: "auto" }}>
            <table style={table}>
              <thead><tr style={headRow}><th style={cell}>Field</th><th style={cell}>Approved</th><th style={cell}>Now</th></tr></thead>
              <tbody>
                {p.changes.map((ch) => (
                  <tr key={ch.field}>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}><b>{ch.field}</b>{ch.reviewFree && <div style={muted}>applies without review</div>}</td>
                    <td style={{ ...cell, color: "#616161", overflowWrap: "anywhere", maxWidth: 380 }}>{ch.from || "–"}</td>
                    <td style={{ ...cell, overflowWrap: "anywhere", maxWidth: 380 }}>{ch.to || "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </s-section>
      )}

      {c && (
        <>
          <s-section heading="Description">
            {c.descriptionHtml
              ? <div style={{ fontSize: 14, lineHeight: 1.55, maxWidth: 720, overflowWrap: "anywhere" }} dangerouslySetInnerHTML={{ __html: c.descriptionHtml }} />
              : <s-paragraph>No description.</s-paragraph>}
          </s-section>

          <s-section heading={`Pictures and video (${c.media.length})`}>
            {c.media.length === 0 ? <s-paragraph>None.</s-paragraph> : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {c.media.map((m, i) => (
                  <figure key={m.id ?? i} style={{ margin: 0, width: 132 }}>
                    {m.url && (m.kind ?? "IMAGE") === "IMAGE"
                      ? <a href={m.url} target="_blank" rel="noreferrer"><img src={m.url} alt={m.alt ?? ""} width={132} height={132} loading="lazy" style={{ objectFit: "cover", borderRadius: 8, border: "1px solid #e3e3e3", display: "block" }} /></a>
                      : <div style={{ width: 132, height: 132, display: "grid", placeItems: "center", borderRadius: 8, border: "1px solid #e3e3e3", background: "#f6f6f6", fontSize: 12 }}>Video</div>}
                    <figcaption style={{ ...muted, fontSize: 12, marginTop: 4 }}>{i === 0 ? "First · " : ""}{m.alt || "No description"}</figcaption>
                  </figure>
                ))}
              </div>
            )}
          </s-section>

          <s-section heading={`Prices and variants (${c.variants.length})`}>
            {c.options.length > 0 && <s-paragraph>{c.options.map((o) => `${o.name}: ${o.values.join(", ")}`).join(" · ")}</s-paragraph>}
            <div style={{ overflowX: "auto" }}>
              <table style={table}>
                <thead>
                  <tr style={headRow}>
                    {c.options.length > 0 && <th style={cell}>Variant</th>}
                    <th style={cell}>Price</th><th style={cell}>MSRP</th><th style={cell}>SKU</th><th style={cell}>Barcode</th><th style={cell}>Stock</th><th style={cell}>Weight</th><th style={cell}>HS code</th><th style={cell}>Origin</th>
                  </tr>
                </thead>
                <tbody>
                  {c.variants.slice(0, 250).map((v, i) => (
                    <tr key={v.id ?? i}>
                      {c.options.length > 0 && <td style={cell}><b>{v.options.join(" / ")}</b></td>}
                      <td style={cell}>{inr(v.price)}</td>
                      <td style={cell}>{v.compareAtPrice ? inr(v.compareAtPrice) : <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.sku || <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.barcode || <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.tracked === false ? <span style={muted}>not tracked</span> : v.quantity ?? <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.weight != null ? `${v.weight} ${UNIT[v.weightUnit ?? "GRAMS"]}` : <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.hsCode || <span style={muted}>–</span>}</td>
                      <td style={cell}>{v.countryOfOrigin || <span style={muted}>–</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {c.variants.length > 250 && <s-paragraph>Showing the first 250 of {c.variants.length} variants.</s-paragraph>}
          </s-section>

          <s-section heading="Details">
            <dl style={dl}>
              <dt style={muted}>Category</dt><dd style={{ margin: 0 }}>{c.categoryName || <span style={muted}>Not set</span>}</dd>
              <dt style={muted}>Product type</dt><dd style={{ margin: 0 }}>{c.productType || <span style={muted}>Not set</span>}</dd>
              <dt style={muted}>Tags</dt><dd style={{ margin: 0 }}>{c.tags.join(", ") || <span style={muted}>None</span>}</dd>
              <dt style={muted}>Stock and shipping</dt>
              <dd style={{ margin: 0 }}>{[shared?.tracked === false ? "Stock not tracked" : "Stock tracked", shared?.inventoryPolicy === "CONTINUE" ? "keeps selling when out of stock" : "stops selling at zero", shared?.requiresShipping === false ? "not a physical product" : "physical product", shared?.taxable === false ? "no tax charged" : "tax charged"].join(", ")}</dd>
              <dt style={muted}>Page title</dt><dd style={{ margin: 0 }}>{c.seoTitle || <span style={muted}>Uses the product title</span>}</dd>
              <dt style={muted}>Search description</dt><dd style={{ margin: 0 }}>{c.seoDescription || <span style={muted}>Uses the start of the description</span>}</dd>
              <dt style={muted}>Page address</dt><dd style={{ margin: 0 }}>/products/{c.handle}</dd>
            </dl>
          </s-section>
        </>
      )}

      <s-section slot="aside" heading="About">
        <p style={label}>Vendor</p>
        <s-paragraph><s-link href={vendorHref(p.vendor.vendorName)}>{p.vendor.name}</s-link></s-paragraph>
        <p style={label}>In Shopify</p>
        {p.inShopify ? (
          <s-paragraph>
            {p.inShopify.status.charAt(0) + p.inShopify.status.slice(1).toLowerCase()}, {p.inShopify.published ? "published to the Online Store" : "not published to the Online Store"}.{" "}
            <s-link href={p.inShopify.adminUrl} target="_blank">Open in Shopify admin</s-link>
          </s-paragraph>
        ) : <s-paragraph>Not in Shopify.</s-paragraph>}
        {p.approvedAt && <><p style={label}>Last approved</p><s-paragraph>{when(p.approvedAt)}{p.approvedBy ? ` by ${p.approvedBy.replace(/^admin:/, "")}` : ""}</s-paragraph></>}
        <s-paragraph><s-link href={`/app/products?view=all&vendor=${p.vendor.id}`}>All products of {p.vendor.name}</s-link></s-paragraph>
      </s-section>

      <s-section slot="aside" heading="Review history">
        {p.history.length === 0 ? <s-paragraph>Nothing has been sent for review yet.</s-paragraph> : (
          <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 12, fontSize: 13 }}>
            {p.history.map((h) => (
              <li key={h.number} style={{ borderLeft: "2px solid #dcdcdc", paddingLeft: 10 }}>
                <b>{h.number}. {h.note}</b>
                <div style={muted}>Sent {day(h.submittedAt)} by {h.submittedBy.replace(/^admin:/, "")}</div>
                <div>{DECISION[h.decision] ?? h.decision}{h.decidedAt ? ` ${day(h.decidedAt)}` : ""}{h.decidedBy ? ` by ${h.decidedBy.replace(/^(admin|portal):/, "")}` : ""}</div>
                {h.reason && <div style={{ overflowWrap: "anywhere" }}>Reason: {h.reason}</div>}
                {h.changed.length > 0 && <div style={muted}>Changed: {h.changed.join(", ")}</div>}
              </li>
            ))}
          </ol>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
