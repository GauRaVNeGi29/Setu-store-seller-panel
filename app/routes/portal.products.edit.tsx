import { useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { BULK_MAX, cleanIds, loadGrid, saveGrid } from "../lib/products/bulk.server";
import { GRID_COLUMNS, GRID_COOKIE, filled, gridColumns } from "../lib/products/grid";
import { productAdmin } from "../lib/products/portal.server";
import { productTypesOf } from "../lib/products/vendor.server";
import { canEdit } from "../lib/vendors/team.server";

/**
 * /portal/products/edit?id=…&id=… – the ticked products in one grid, variant
 * by variant. It starts with name, price, MSRP and stock, the four things a
 * seller may change without approval. The seller can add more columns (SKU,
 * barcode, product type, tags, HS code, country of origin) and can set one
 * value for a whole column at once. A change in an added column goes through
 * the usual rule: a product that is on sale is sent for approval.
 */
const unreachable = () => new Response("Setu Store could not read these products just now. Try again in a few minutes.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const ids = cleanIds(new URL(request.url).searchParams.getAll("id"));
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { throw unreachable(); }
  const products = ids.length ? await loadGrid(db, graphql, me, ids) : [];
  // The columns this person last chose, remembered in a cookie so the page arrives with them.
  const cookie = new RegExp(`(?:^|;\\s*)${GRID_COOKIE}=([a-z.]*)`).exec(request.headers.get("Cookie") ?? "")?.[1];
  return { products, asked: ids.length, max: BULK_MAX, canSave: canEdit(me), columns: gridColumns(cookie), productTypes: await productTypesOf(db, me.shop) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const form = await request.formData();
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { return { saved: [{ id: "", title: "", ok: false, message: "Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes." }] }; }
  return { saved: await saveGrid(db, graphql, me, form) };
};

type Field = HTMLInputElement | HTMLSelectElement;
/** The chosen columns are remembered for a year, for the seller panel only. */
const rememberColumns = (keys: string[]) => { document.cookie = `${GRID_COOKIE}=${keys.join(".")}; path=/portal; max-age=31536000; samesite=lax`; };
/** One value into every line of a column. The cells are plain inputs, so they are set directly and go out with "Save all". */
function fillColumnCells(form: HTMLFormElement, column: string, value: string): number {
  const cells = [...form.querySelectorAll<Field>(`[data-col="${column}"]:not(:disabled)`)];
  for (const cell of cells) cell.value = filled(column, cell.value, value);
  return cells.length;
}

export default function EditSelected() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const grid = useRef<HTMLFormElement>(null);
  const [shown, setShown] = useState<string[]>(d.columns);
  const [fillColumn, setFillColumn] = useState(d.columns[0] ?? "");
  const [fillNote, setFillNote] = useState("");
  const by = new Map((a?.saved ?? []).map((s) => [s.id, s]));
  const changed = (a?.saved ?? []).filter((s) => s.ok && !s.unchanged).length;
  const same = (a?.saved ?? []).filter((s) => s.ok && s.unchanged).length;
  const failed = (a?.saved ?? []).filter((s) => !s.ok);

  const cols = GRID_COLUMNS.filter((c) => shown.includes(c.key));
  const productCols = cols.filter((c) => c.level === "product"), variantCols = cols.filter((c) => c.level === "variant");
  const needsApproval = cols.some((c) => !c.free);
  const fillable = cols.find((c) => c.key === fillColumn) ?? cols[0];
  const toggle = (key: string) => {
    const next = GRID_COLUMNS.map((c) => c.key).filter((k) => (k === key ? !shown.includes(k) : shown.includes(k)));
    setShown(next);
    setFillNote("");
    rememberColumns(next);
  };
  const fill = () => {
    if (!fillable || !grid.current) return;
    const value = (grid.current.querySelector<Field>("[data-fill]")?.value ?? "").trim();
    if (value === "") { setFillNote("Type a value first."); return; }
    const n = fillColumnCells(grid.current, fillable.key, value);
    setFillNote(`${fillable.label} filled in on ${plural(n, "line", "lines")}. Press “Save all” to keep it.`);
  };
  const off = (p: { locked: string | null }) => !!p.locked || !d.canSave;

  /** One cell of an added or standard column. */
  const cell = (key: string, name: string, value: string, label: string, p: (typeof d.products)[number]) => {
    if (key === "qty" && !p.tracked) return <span className="vp-small">Not tracked</span>;
    if (key === "type") {
      const types = d.productTypes.includes(value) || !value ? d.productTypes : [value, ...d.productTypes];
      return (
        <select className="vp-input vp-grid-text" name={name} defaultValue={value} data-col={key} aria-label={label} disabled={off(p)}>
          <option value="">Choose…</option>
          {types.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      );
    }
    const number = key === "price" || key === "mrp" || key === "qty";
    return <input className={`vp-input ${key === "qty" ? "vp-grid-qty" : number ? "vp-grid-num" : "vp-grid-text"}`} name={name} defaultValue={value} data-col={key} inputMode={key === "qty" ? "numeric" : number ? "decimal" : undefined} maxLength={key === "country" ? 2 : undefined} aria-label={label} disabled={off(p)} />;
  };
  const productValue = (p: (typeof d.products)[number], key: string) => (key === "type" ? p.productType : key === "tags" ? p.tags : key === "hs" ? p.hsCode : p.countryOfOrigin);
  const variantValue = (v: (typeof d.products)[number]["variants"][number], key: string) => (key === "sku" ? v.sku : key === "barcode" ? v.barcode : key === "price" ? v.price : key === "mrp" ? v.compareAtPrice : v.quantity);

  return (
    <>
      <Link className="vp-back" to="/portal/products"><IconBack />Products</Link>
      <section className="vp-panel" aria-labelledby="grid-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="grid-title">Edit {plural(d.products.length, "product", "products")}</h1></div>
        {d.products.length === 0 ? (
          <div className="vp-empty"><p className="vp-h3">No products to edit</p><p>Tick products in <Link to="/portal/products">your list</Link> and choose “Edit selected”.</p></div>
        ) : (
          <Form method="post" ref={grid}>
            <p className="vp-grid-lead">
              Change the ticked products here and save them together. Name, price, MSRP and stock need no approval: a product that is on sale stays on sale.
              For pictures, descriptions and options, open the product.
              {d.asked > d.products.length ? ` ${plural(d.asked - d.products.length, "product", "products")} could not be opened and ${d.asked - d.products.length === 1 ? "is" : "are"} not shown.` : ""}
            </p>
            <div className="vp-grid-tools">
              <fieldset className="vp-grid-cols">
                <legend>Columns to edit</legend>
                {GRID_COLUMNS.map((c) => (
                  <label key={c.key}><input type="checkbox" checked={shown.includes(c.key)} onChange={() => toggle(c.key)} />{c.label.replace(" (₹)", "")}{!c.free && <span className="vp-small" title="A change here needs approval">*</span>}</label>
                ))}
                <span className="vp-small">* a change needs approval</span>
              </fieldset>
              {needsApproval && (
                <p className="vp-msg vp-msg--todo">
                  You added a column marked *. If you change it on a product that is on sale, the product is sent to Setu Store for approval and is off sale until it is approved. Lines you leave as they are stay untouched.
                </p>
              )}
              {fillable && d.canSave && (
                <div className="vp-grid-fillbar">
                  <b>Same value for every line</b>
                  <label className="vp-sr" htmlFor="grid-fill-column">Column to fill</label>
                  <select className="vp-input" id="grid-fill-column" value={fillable.key} onChange={(e) => { setFillColumn(e.target.value); setFillNote(""); }}>
                    {cols.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </select>
                  <label className="vp-sr" htmlFor="grid-fill-value">Value for every line</label>
                  {fillable.key === "type" ? (
                    <select className="vp-input" id="grid-fill-value" data-fill key="type" defaultValue="">
                      <option value="">Choose…</option>
                      {d.productTypes.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  ) : (
                    <input className="vp-input" id="grid-fill-value" data-fill key={fillable.key} placeholder={fillable.hint ?? "value"} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); fill(); } }} />
                  )}
                  <button className="vp-btn vp-btn--quiet" type="button" onClick={fill}>Fill every line</button>
                  <span className="vp-small" role="status">{fillNote}</span>
                </div>
              )}
            </div>
            {a && (
              <div className={failed.length ? "vp-prodnote" : "vp-prodnote vp-prodnote--ok"} role="status">
                <p>{changed ? `${plural(changed, "product", "products")} saved. ` : ""}{same ? `${plural(same, "product", "products")} had nothing to change. ` : ""}{failed.length ? `${plural(failed.length, "product was", "products were")} not saved; the reason is beside each.` : ""}</p>
                {failed.filter((f) => !f.id).map((f, i) => <p key={i}>{f.message}</p>)}
              </div>
            )}
            <div className="vp-grid-scroll">
              <table className="vp-table vp-gridtable">
                <caption className="vp-sr">The ticked products, one line for each variant</caption>
                <thead>
                  <tr>
                    <th scope="col">Product name</th>
                    {productCols.map((c) => <th key={c.key} scope="col">{c.label}{!c.free && " *"}</th>)}
                    <th scope="col">Variant</th>
                    {variantCols.map((c) => <th key={c.key} scope="col">{c.label}{!c.free && " *"}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {d.products.map((p) => p.variants.map((v, i) => {
                    const out = by.get(p.id);
                    return (
                      <tr key={v.id} className={i === 0 ? "vp-grid-first" : undefined}>
                        {i === 0 && (
                          <th scope="rowgroup" rowSpan={p.variants.length}>
                            <input type="hidden" name="id" value={p.id} />
                            <input type="hidden" name={`version.${p.id}`} value={p.version} />
                            <input className="vp-input" name={`title.${p.id}`} defaultValue={p.title} maxLength={255} aria-label={`Name of ${p.title}`} disabled={off(p)} />
                            <span className="vp-grid-msg"><Status value={p.status} /> <Link to={`/portal/products/${p.id}`}>Open</Link></span>
                            {p.locked && <span className="vp-grid-msg vp-grid-msg--bad">{p.locked}</span>}
                            {out && <span className={out.ok ? "vp-grid-msg vp-grid-msg--ok" : "vp-grid-msg vp-grid-msg--bad"}>{out.ok ? out.message : `Not saved. ${out.message}`}</span>}
                          </th>
                        )}
                        {i === 0 && productCols.map((c) => <td key={c.key} rowSpan={p.variants.length} data-label={c.label}>{cell(c.key, `${c.key}.${p.id}`, productValue(p, c.key), `${c.label} of ${p.title}`, p)}</td>)}
                        <td className="vp-grid-variant" data-label="Variant">
                          <input type="hidden" name={`v.${p.id}`} value={v.id} />
                          {v.name || "–"}{v.sku && !shown.includes("sku") && <span className="vp-small"> · {v.sku}</span>}
                        </td>
                        {variantCols.map((c) => <td key={c.key} data-label={c.label}>{cell(c.key, `${c.key}.${v.id}`, variantValue(v, c.key), `${c.label} of ${p.title} ${v.name}`, p)}</td>)}
                      </tr>
                    );
                  }))}
                </tbody>
              </table>
            </div>
            <div className="vp-grid-foot">
              {d.canSave
                ? <button className="vp-btn" type="submit" disabled={busy}>{busy ? "Saving…" : "Save all"}</button>
                : <span className="vp-small">You have view access, so you can look but not save.</span>}
              <Link className="vp-btn vp-btn--quiet" to="/portal/products">Back to the list</Link>
              <span className="vp-small">Only the columns shown are saved. Up to {d.max} products at a time.</span>
            </div>
          </Form>
        )}
      </section>
    </>
  );
}
