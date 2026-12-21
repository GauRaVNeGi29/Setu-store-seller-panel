import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack } from "../lib/portal/icons";
import { plural } from "../lib/portal/ui";
import { ADD_ROWS_MAX, addSeveral, addSeveralLists, addTokens } from "../lib/products/bulk.server";
import { productAdmin } from "../lib/products/portal.server";
import { canEdit } from "../lib/vendors/team.server";

/**
 * /portal/products/add-several – a few lines, one new product each: name,
 * type, SKU, price, MSRP and stock. Each line is saved through the product
 * page's own save, as a draft or sent for approval; pictures, description
 * and options are added on the product's page afterwards.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  if (!canEdit(me)) throw redirect("/portal/products");
  return { ...(await addSeveralLists(db, me.shop)), tokens: addTokens(), max: ADD_ROWS_MAX };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const form = await request.formData();
  const intent = form.get("intent") === "submit" ? "submit" : "draft";
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { return { rows: [{ n: -1, ok: false, title: "", message: "Setu Store could not be reached just now. Nothing was saved. Try again in a few minutes." }] }; }
  return { rows: await addSeveral(db, graphql, me, form, intent) };
};

const START_ROWS = 8;

export default function AddSeveral() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [shown, setShown] = useState(START_ROWS);
  const by = new Map((a?.rows ?? []).map((r) => [r.n, r]));
  const made = (a?.rows ?? []).filter((r) => r.ok).length;
  const failed = (a?.rows ?? []).filter((r) => !r.ok);
  // Lines the last save was asked about stay on the page, also beyond the lines shown at the start.
  const lines = Math.max(shown, ...[...by.keys()].map((n) => n + 1));

  return (
    <>
      <Link className="vp-back" to="/portal/products"><IconBack />Products</Link>
      <section className="vp-panel" aria-labelledby="several-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="several-title">Add several products</h1></div>
        <Form method="post">
          <p className="vp-grid-lead">
            One line makes one product. Fill in as many lines as you need and leave the rest empty. Each product is saved as a draft, or sent to Setu Store for approval, with the buttons below.
            Add pictures, the description and options such as sizes on each product&apos;s page afterwards. For many products at once, <Link to="/portal/products/import">import a file</Link>.
          </p>
          {a && (
            <div className={failed.length ? "vp-prodnote" : "vp-prodnote vp-prodnote--ok"} role="status">
              <p>{a.rows.length === 0 ? "Every line is empty, so nothing was saved." : `${made ? `${plural(made, "product", "products")} saved. ` : ""}${failed.length ? `${plural(failed.length, "line was", "lines were")} not saved; the reason is beside each.` : ""}`}</p>
              {failed.filter((f) => f.n < 0).map((f, i) => <p key={i}>{f.message}</p>)}
            </div>
          )}
          <table className="vp-table vp-gridtable">
            <caption className="vp-sr">New products, one to a line</caption>
            <thead><tr><th scope="col" className="vp-grid-n"><span className="vp-sr">Line</span></th><th scope="col">Product name</th><th scope="col">Product type</th><th scope="col">SKU</th><th scope="col">Price (₹)</th><th scope="col">MSRP (₹)</th><th scope="col">Stock</th></tr></thead>
            <tbody>
              {Array.from({ length: Math.min(lines, d.max) }, (_, n) => {
                const out = by.get(n);
                if (out?.ok) {
                  // Saved: the line is done, and can't be sent a second time.
                  return (
                    <tr key={n} className="vp-grid-first">
                      <td className="vp-grid-n">{n + 1}</td>
                      <td colSpan={6}><span className="vp-grid-msg vp-grid-msg--ok">{out.title}: {out.message}</span> <Link to={`/portal/products/${out.id}`}>Open it to add pictures and details</Link></td>
                    </tr>
                  );
                }
                return (
                  <tr key={n} className="vp-grid-first">
                    <td className="vp-grid-n">{n + 1}<input type="hidden" name={`token.${n}`} value={d.tokens[n]} /></td>
                    <td data-label="Product name">
                      <input className="vp-input" name={`title.${n}`} maxLength={255} aria-label={`Line ${n + 1}: product name`} />
                      {out && <span className="vp-grid-msg vp-grid-msg--bad">Not saved. {out.message}</span>}
                    </td>
                    <td data-label="Product type">
                      <select className="vp-input" name={`type.${n}`} aria-label={`Line ${n + 1}: product type`} defaultValue="">
                        <option value="">Choose…</option>
                        {d.productTypes.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </td>
                    <td data-label="SKU"><input className="vp-input" name={`sku.${n}`} maxLength={255} aria-label={`Line ${n + 1}: SKU`} /></td>
                    <td data-label="Price (₹)"><input className="vp-input vp-grid-num" name={`price.${n}`} inputMode="decimal" aria-label={`Line ${n + 1}: price`} /></td>
                    <td data-label="MSRP (₹)"><input className="vp-input vp-grid-num" name={`mrp.${n}`} inputMode="decimal" aria-label={`Line ${n + 1}: MSRP`} /></td>
                    <td data-label="Stock"><input className="vp-input vp-grid-qty" name={`qty.${n}`} inputMode="numeric" aria-label={`Line ${n + 1}: stock`} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="vp-grid-foot">
            <button className="vp-btn vp-btn--quiet" type="submit" name="intent" value="draft" disabled={busy}>{busy ? "Saving…" : "Save all as drafts"}</button>
            <button className="vp-btn" type="submit" name="intent" value="submit" disabled={busy}>Save &amp; submit all for approval</button>
            {lines < d.max && <button className="vp-btn vp-btn--text" type="button" onClick={() => setShown(Math.min(d.max, lines + 5))}>Add 5 more lines</button>}
            <span className="vp-small">Up to {d.max} lines at a time.</span>
          </div>
        </Form>
      </section>
    </>
  );
}
