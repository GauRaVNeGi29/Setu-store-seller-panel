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
import { tr } from "../lib/i18n/t";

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
  try { graphql = await productAdmin(me.shop); } catch { return { rows: [{ n: -1, ok: false, title: "", message: tr("Setu Store could not be reached just now. Nothing was saved. Try again in a few minutes.") }] }; }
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
      <Link className="vp-back" to="/portal/products"><IconBack />{tr("Products")}</Link>
      <section className="vp-panel" aria-labelledby="several-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="several-title">{tr("Add several products")}</h1></div>
        <Form method="post">
          <p className="vp-grid-lead">
            {tr("One line makes one product. Fill in as many lines as you need and leave the rest empty. Each product is saved as a draft, or sent to Setu Store for approval, with the buttons below. Add pictures, the description and options such as sizes on each product's page afterwards. For many products at once,")}{" "}<Link to="/portal/products/import">{tr("import a file")}</Link>.
          </p>
          {a && (
            <div className={failed.length ? "vp-prodnote" : "vp-prodnote vp-prodnote--ok"} role="status">
              <p>{a.rows.length === 0 ? tr("Every line is empty, so nothing was saved.") : `${made ? tr("{products} saved.", { products: plural(made, tr("product"), tr("products")) }) + " " : ""}${failed.length ? tr("{lines} not saved; the reason is beside each.", { lines: plural(failed.length, tr("line was"), tr("lines were")) }) : ""}`}</p>
              {failed.filter((f) => f.n < 0).map((f, i) => <p key={i}>{f.message}</p>)}
            </div>
          )}
          <table className="vp-table vp-gridtable">
            <caption className="vp-sr">{tr("New products, one to a line")}</caption>
            <thead><tr><th scope="col" className="vp-grid-n"><span className="vp-sr">{tr("Line")}</span></th><th scope="col">{tr("Product name")}</th><th scope="col">{tr("Product type")}</th><th scope="col">{tr("SKU")}</th><th scope="col">{tr("Price (₹)")}</th><th scope="col">{tr("MSRP (₹)")}</th><th scope="col">{tr("Stock")}</th></tr></thead>
            <tbody>
              {Array.from({ length: Math.min(lines, d.max) }, (_, n) => {
                const out = by.get(n);
                if (out?.ok) {
                  // Saved: the line is done, and can't be sent a second time.
                  return (
                    <tr key={n} className="vp-grid-first">
                      <td className="vp-grid-n">{n + 1}</td>
                      <td colSpan={6}><span className="vp-grid-msg vp-grid-msg--ok">{out.title}: {out.message}</span> <Link to={`/portal/products/${out.id}`}>{tr("Open it to add pictures and details")}</Link></td>
                    </tr>
                  );
                }
                return (
                  <tr key={n} className="vp-grid-first">
                    <td className="vp-grid-n">{n + 1}<input type="hidden" name={`token.${n}`} value={d.tokens[n]} /></td>
                    <td data-label={tr("Product name")}>
                      <input className="vp-input" name={`title.${n}`} maxLength={255} aria-label={tr("Line {line}: product name", { line: n + 1 })} />
                      {out && <span className="vp-grid-msg vp-grid-msg--bad">{tr("Not saved. {message}", { message: out.message })}</span>}
                    </td>
                    <td data-label={tr("Product type")}>
                      <select className="vp-input" name={`type.${n}`} aria-label={tr("Line {line}: product type", { line: n + 1 })} defaultValue="">
                        <option value="">{tr("Choose…")}</option>
                        {d.productTypes.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </td>
                    <td data-label={tr("SKU")}><input className="vp-input" name={`sku.${n}`} maxLength={255} aria-label={tr("Line {line}: SKU", { line: n + 1 })} /></td>
                    <td data-label={tr("Price (₹)")}><input className="vp-input vp-grid-num" name={`price.${n}`} inputMode="decimal" aria-label={tr("Line {line}: price", { line: n + 1 })} /></td>
                    <td data-label={tr("MSRP (₹)")}><input className="vp-input vp-grid-num" name={`mrp.${n}`} inputMode="decimal" aria-label={tr("Line {line}: MSRP", { line: n + 1 })} /></td>
                    <td data-label={tr("Stock")}><input className="vp-input vp-grid-qty" name={`qty.${n}`} inputMode="numeric" aria-label={tr("Line {line}: stock", { line: n + 1 })} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="vp-grid-foot">
            <button className="vp-btn vp-btn--quiet" type="submit" name="intent" value="draft" disabled={busy}>{busy ? tr("Saving…") : tr("Save all as drafts")}</button>
            <button className="vp-btn" type="submit" name="intent" value="submit" disabled={busy}>{tr("Save & submit all for approval")}</button>
            {lines < d.max && <button className="vp-btn vp-btn--text" type="button" onClick={() => setShown(Math.min(d.max, lines + 5))}>{tr("Add 5 more lines")}</button>}
            <span className="vp-small">{tr("Up to {max} lines at a time.", { max: d.max })}</span>
          </div>
        </Form>
      </section>
    </>
  );
}
