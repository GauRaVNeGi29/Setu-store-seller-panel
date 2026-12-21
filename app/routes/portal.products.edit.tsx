import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { BULK_MAX, cleanIds, loadGrid, saveGrid } from "../lib/products/bulk.server";
import { productAdmin } from "../lib/products/portal.server";
import { canEdit } from "../lib/vendors/team.server";

/**
 * /portal/products/edit?id=…&id=… – the ticked products in one grid: name,
 * price, MSRP and stock, variant by variant. These are the four things a
 * seller may change without approval, so saving here never takes a product
 * off sale. Everything else is edited on the product's own page.
 */
const unreachable = () => new Response("Setu Store could not read these products just now. Try again in a few minutes.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const ids = cleanIds(new URL(request.url).searchParams.getAll("id"));
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { throw unreachable(); }
  const products = ids.length ? await loadGrid(db, graphql, me, ids) : [];
  return { products, asked: ids.length, max: BULK_MAX, canSave: canEdit(me) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const form = await request.formData();
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { return { saved: [{ id: "", title: "", ok: false, message: "Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes." }] }; }
  return { saved: await saveGrid(db, graphql, me, form) };
};

export default function EditSelected() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const by = new Map((a?.saved ?? []).map((s) => [s.id, s]));
  const changed = (a?.saved ?? []).filter((s) => s.ok && !s.unchanged).length;
  const same = (a?.saved ?? []).filter((s) => s.ok && s.unchanged).length;
  const failed = (a?.saved ?? []).filter((s) => !s.ok);

  return (
    <>
      <Link className="vp-back" to="/portal/products"><IconBack />Products</Link>
      <section className="vp-panel" aria-labelledby="grid-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="grid-title">Edit {plural(d.products.length, "product", "products")}</h1></div>
        {d.products.length === 0 ? (
          <div className="vp-empty"><p className="vp-h3">No products to edit</p><p>Tick products in <Link to="/portal/products">your list</Link> and choose “Edit selected”.</p></div>
        ) : (
          <Form method="post">
            <p className="vp-grid-lead">
              Change names, prices, MSRP and stock here and save them together. These changes need no approval: a product that is on sale stays on sale.
              For pictures, descriptions, SKUs and everything else, open the product.
              {d.asked > d.products.length ? ` ${plural(d.asked - d.products.length, "product", "products")} could not be opened and ${d.asked - d.products.length === 1 ? "is" : "are"} not shown.` : ""}
            </p>
            {a && (
              <div className={failed.length ? "vp-prodnote" : "vp-prodnote vp-prodnote--ok"} role="status">
                <p>{changed ? `${plural(changed, "product", "products")} saved. ` : ""}{same ? `${plural(same, "product", "products")} had nothing to change. ` : ""}{failed.length ? `${plural(failed.length, "product was", "products were")} not saved; the reason is beside each.` : ""}</p>
                {failed.filter((f) => !f.id).map((f, i) => <p key={i}>{f.message}</p>)}
              </div>
            )}
            <table className="vp-table vp-gridtable">
              <caption className="vp-sr">The ticked products, one line for each variant</caption>
              <thead><tr><th scope="col">Product name</th><th scope="col">Variant</th><th scope="col">Price (₹)</th><th scope="col">MSRP (₹)</th><th scope="col">Stock</th></tr></thead>
              <tbody>
                {d.products.map((p) => p.variants.map((v, i) => {
                  const out = by.get(p.id);
                  return (
                    <tr key={v.id} className={i === 0 ? "vp-grid-first" : undefined}>
                      {i === 0 && (
                        <th scope="rowgroup" rowSpan={p.variants.length}>
                          <input type="hidden" name="id" value={p.id} />
                          <input type="hidden" name={`version.${p.id}`} value={p.version} />
                          <input className="vp-input" name={`title.${p.id}`} defaultValue={p.title} maxLength={255} aria-label={`Name of ${p.title}`} disabled={!!p.locked || !d.canSave} />
                          <span className="vp-grid-msg"><Status value={p.status} /> <Link to={`/portal/products/${p.id}`}>Open</Link></span>
                          {p.locked && <span className="vp-grid-msg vp-grid-msg--bad">{p.locked}</span>}
                          {out && <span className={out.ok ? "vp-grid-msg vp-grid-msg--ok" : "vp-grid-msg vp-grid-msg--bad"}>{out.ok ? out.message : `Not saved. ${out.message}`}</span>}
                        </th>
                      )}
                      <td className="vp-grid-variant" data-label="Variant">
                        <input type="hidden" name={`v.${p.id}`} value={v.id} />
                        {v.name || "–"}{v.sku && <span className="vp-small"> · {v.sku}</span>}
                      </td>
                      <td data-label="Price (₹)"><input className="vp-input vp-grid-num" name={`price.${v.id}`} defaultValue={v.price} inputMode="decimal" aria-label={`Price of ${p.title} ${v.name}`} disabled={!!p.locked || !d.canSave} /></td>
                      <td data-label="MSRP (₹)"><input className="vp-input vp-grid-num" name={`mrp.${v.id}`} defaultValue={v.compareAtPrice} inputMode="decimal" aria-label={`MSRP of ${p.title} ${v.name}`} disabled={!!p.locked || !d.canSave} /></td>
                      <td data-label="Stock">
                        {p.tracked
                          ? <input className="vp-input vp-grid-qty" name={`qty.${v.id}`} defaultValue={v.quantity} inputMode="numeric" aria-label={`Stock of ${p.title} ${v.name}`} disabled={!!p.locked || !d.canSave} />
                          : <span className="vp-small">Not tracked</span>}
                      </td>
                    </tr>
                  );
                }))}
              </tbody>
            </table>
            <div className="vp-grid-foot">
              {d.canSave
                ? <button className="vp-btn" type="submit" disabled={busy}>{busy ? "Saving…" : "Save all"}</button>
                : <span className="vp-small">You have view access, so you can look but not save.</span>}
              <Link className="vp-btn vp-btn--quiet" to="/portal/products">Back to the list</Link>
            </div>
          </Form>
        )}
      </section>
    </>
  );
}
