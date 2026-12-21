import { useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack, IconChevron, IconColumns } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { BULK_MAX, cleanIds, loadGrid, saveGrid } from "../lib/products/bulk.server";
import { GRID_COLUMNS, GRID_COOKIE, filled, gridColumns, type GridColumn } from "../lib/products/grid";
import { productAdmin } from "../lib/products/portal.server";
import { productTypesOf } from "../lib/products/vendor.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/edit?id=…&id=… – the bulk editor: the ticked products as
 * a sheet, a line per product and a line per variant under it, laid out
 * like Shopify's own bulk editor. "Columns" (top right) chooses the fields;
 * "Same value for every line" fills one column in one go. Saving goes,
 * product by product, through the product page's own save, so its rules
 * hold: name, price, MSRP and stock are saved at once; a change in any
 * other column sends a product that is on sale for approval.
 */
const unreachable = () => new Response(tr("Setu Store could not read these products just now. Try again in a few minutes."), { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const ids = cleanIds(new URL(request.url).searchParams.getAll("id"));
  // Nothing ticked: nothing to read from the store.
  let products: Awaited<ReturnType<typeof loadGrid>> = [];
  if (ids.length) {
    let graphql;
    try { graphql = await productAdmin(me.shop); } catch { throw unreachable(); }
    products = await loadGrid(db, graphql, me, ids);
  }
  // The columns this person last chose, remembered in a cookie so the page arrives with them.
  const cookie = new RegExp(`(?:^|;\\s*)${GRID_COOKIE}=([a-z.]*)`).exec(request.headers.get("Cookie") ?? "")?.[1];
  return { products, asked: ids.length, max: BULK_MAX, canSave: canEdit(me), columns: gridColumns(cookie), productTypes: await productTypesOf(db, me.shop) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const form = await request.formData();
  let graphql;
  try { graphql = await productAdmin(me.shop); } catch { return { saved: [{ id: "", title: "", ok: false, message: tr("Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes.") }] }; }
  return { saved: await saveGrid(db, graphql, me, form) };
};

type Field = HTMLInputElement | HTMLSelectElement;
/** The chosen columns are remembered for a year, for the seller panel only. */
const rememberColumns = (keys: string[]) => { document.cookie = `${GRID_COOKIE}=${keys.join(".")}; path=/portal; max-age=31536000; samesite=lax`; };
/** One value into every line of a column. The cells are plain inputs, so they are set directly and go out with "Save". */
function fillColumnCells(form: HTMLFormElement, column: string, value: string): number {
  const cells = [...form.querySelectorAll<Field>(`[data-col="${column}"]:not(:disabled)`)];
  for (const cell of cells) {
    if (cell instanceof HTMLInputElement && cell.type === "checkbox") cell.checked = value === "yes";
    else cell.value = filled(column, cell.value, value);
  }
  return cells.length;
}

type Product = ReturnType<typeof useLoaderData<typeof loader>>["products"][number];
type Variant = Product["variants"][number];
const productValue = (p: Product, key: string): string | boolean =>
  key === "type" ? p.productType : key === "tags" ? p.tags : key === "seot" ? p.seoTitle : key === "seod" ? p.seoDescription : key === "hs" ? p.hsCode : key === "country" ? p.countryOfOrigin
  : key === "track" ? p.tracked : key === "oversell" ? p.continueSelling : key === "tax" ? p.taxable : p.requiresShipping;
const variantValue = (v: Variant, key: string) => (key === "sku" ? v.sku : key === "barcode" ? v.barcode : key === "price" ? v.price : key === "mrp" ? v.compareAtPrice : v.quantity);
const NONE = <span className="vp-cell-none" aria-hidden="true">—</span>;

export default function EditSelected() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const sheet = useRef<HTMLFormElement>(null);
  const [shown, setShown] = useState<string[]>(d.columns);
  const [fillColumn, setFillColumn] = useState(d.columns[0] ?? "");
  const [fillNote, setFillNote] = useState("");
  const [closed, setClosed] = useState<string[]>([]);
  const by = new Map((a?.saved ?? []).map((s) => [s.id, s]));
  const changed = (a?.saved ?? []).filter((s) => s.ok && !s.unchanged).length;
  const failed = (a?.saved ?? []).filter((s) => !s.ok);
  const missing = d.asked - d.products.length;

  const cols = GRID_COLUMNS.filter((c) => shown.includes(c.key));
  const fillable = cols.find((c) => c.key === fillColumn) ?? cols[0];
  const toggle = (key: string) => {
    const next = GRID_COLUMNS.map((c) => c.key).filter((k) => (k === key ? !shown.includes(k) : shown.includes(k)));
    setShown(next);
    setFillNote("");
    rememberColumns(next);
  };
  const fill = () => {
    if (!fillable || !sheet.current) return;
    const value = (sheet.current.querySelector<Field>("[data-fill]")?.value ?? "").trim();
    if (value === "") { setFillNote(tr("Enter a value first.")); return; }
    const n = fillColumnCells(sheet.current, fillable.key, value);
    setFillNote(tr("Applied to {n}.", { n: plural(n, tr("line"), tr("lines")) }));
  };

  /** One editable cell. `off`: the product can't be edited (archived, or view access). */
  const cell = (c: GridColumn, name: string, value: string | boolean, label: string, p: Product) => {
    const off = !!p.locked || !d.canSave;
    if (c.key === "qty" && !p.tracked) return <span className="vp-cell-none">{tr("Not tracked")}</span>;
    if (c.kind === "check") {
      // "0" goes first, so an unticked box still says something and a column that is not on the sheet says nothing.
      return <label className="vp-cell-check"><input type="hidden" name={name} value="0" disabled={off} /><input type="checkbox" name={name} value="1" defaultChecked={value === true} data-col={c.key} aria-label={label} disabled={off} /></label>;
    }
    if (c.kind === "type") {
      const now = String(value);
      const types = d.productTypes.includes(now) || !now ? d.productTypes : [now, ...d.productTypes];
      return (
        <select className="vp-cell" name={name} defaultValue={now} data-col={c.key} aria-label={label} disabled={off}>
          <option value="">–</option>
          {types.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      );
    }
    return <input className={c.kind === "text" ? "vp-cell" : "vp-cell vp-cell--num"} name={name} defaultValue={String(value)} data-col={c.key} inputMode={c.kind === "int" ? "numeric" : c.kind === "money" ? "decimal" : undefined} maxLength={c.key === "country" ? 2 : undefined} aria-label={label} disabled={off} />;
  };

  if (d.products.length === 0) {
    return (
      <section className="vp-panel">
        <div className="vp-empty"><p className="vp-h3">{tr("No products to edit")}</p><p>{tr("Tick products in")}{" "}<Link to="/portal/products">{tr("your list")}</Link>{" "}{tr("and choose “Edit selected”.")}</p></div>
      </section>
    );
  }
  return (
    <Form method="post" ref={sheet} className="vp-sheet-page">
      <header className="vp-sheet-bar">
        <Link className="vp-sheet-back" to="/portal/products" aria-label={tr("Back to Products")} title={tr("Back to Products")}><IconBack /></Link>
        <h1 className="vp-sheet-title">{tr("Editing {products}", { products: plural(d.products.length, tr("product"), tr("products")) })}</h1>
        <span className="vp-sheet-status" role="status">
          {a
            ? [changed ? tr("{changed} saved", { changed }) : "", failed.length ? tr("{count} not saved", { count: failed.length }) : "", !changed && !failed.length ? tr("Nothing to change") : ""].filter(Boolean).join(" · ")
            : missing > 0 ? tr("{missing} could not be opened", { missing: plural(missing, tr("product"), tr("products")) }) : ""}
        </span>
        <details className="vp-sheet-cols">
          <summary className="vp-btn vp-btn--quiet"><IconColumns />{tr("Columns")}</summary>
          <div>
            {[{ title: tr("Saved at once"), free: true }, { title: tr("Needs approval"), free: false }].map((g) => (
              <fieldset key={g.title}>
                <legend>{g.title}</legend>
                {GRID_COLUMNS.filter((c) => c.free === g.free).map((c) => (
                  <label key={c.key}><input type="checkbox" checked={shown.includes(c.key)} onChange={() => toggle(c.key)} />{c.label}</label>
                ))}
              </fieldset>
            ))}
          </div>
        </details>
        {d.canSave && <button className="vp-btn" type="submit" disabled={busy}>{busy ? tr("Saving…") : tr("Save")}</button>}
      </header>
      {failed.filter((f) => !f.id).map((f, i) => <p key={i} className="vp-prodnote" role="alert">{f.message}</p>)}

      {fillable && d.canSave && (
        <div className="vp-sheet-fill">
          <b>{tr("Same value for every line")}</b>
          <label className="vp-sr" htmlFor="grid-fill-column">{tr("Column")}</label>
          <select className="vp-input" id="grid-fill-column" value={fillable.key} onChange={(e) => { setFillColumn(e.target.value); setFillNote(""); }}>
            {cols.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
          <label className="vp-sr" htmlFor="grid-fill-value">{tr("Value")}</label>
          {fillable.kind === "type" ? (
            <select className="vp-input" id="grid-fill-value" data-fill key="type" defaultValue="">
              <option value="">{tr("Choose…")}</option>
              {d.productTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          ) : fillable.kind === "check" ? (
            <select className="vp-input" id="grid-fill-value" data-fill key={fillable.key} defaultValue="yes"><option value="yes">{tr("Yes")}</option><option value="no">{tr("No")}</option></select>
          ) : (
            <input className="vp-input" id="grid-fill-value" data-fill key={fillable.key} placeholder={fillable.hint ?? tr("Value")} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); fill(); } }} />
          )}
          <button className="vp-btn vp-btn--quiet" type="button" onClick={fill}>{tr("Apply to all")}</button>
          <span className="vp-small" role="status">{fillNote}</span>
        </div>
      )}

      <div className="vp-sheet-scroll">
        <table className="vp-sheet">
          <caption className="vp-sr">{tr("The ticked products, a line for each product and for each of its variants")}</caption>
          <thead>
            <tr>
              <th scope="col" className="vp-sheet-first">{tr("Product title")}</th>
              <th scope="col" className="vp-sheet-statuscol">{tr("Status")}</th>
              {cols.map((c) => <th key={c.key} scope="col" className={c.kind === "money" || c.kind === "int" ? "vp-sheet-numcol" : c.kind === "check" ? "vp-sheet-checkcol" : undefined}>{c.label}{c.kind === "money" && <span className="vp-sheet-unit">{tr("INR")}</span>}</th>)}
            </tr>
          </thead>
          <tbody>
            {d.products.map((p) => {
              const many = p.variants.length > 1, open = !closed.includes(p.id), out = by.get(p.id), only = p.variants[0];
              return [
                <tr key={p.id} className="vp-sheet-product">
                  <th scope="row" className="vp-sheet-first">
                    <input type="hidden" name="id" value={p.id} />
                    <input type="hidden" name={`version.${p.id}`} value={p.version} />
                    {p.variants.map((v) => <input key={v.id} type="hidden" name={`v.${p.id}`} value={v.id} />)}
                    <div className="vp-sheet-name">
                      {p.imageUrl ? <img src={p.imageUrl} alt="" width={32} height={32} loading="lazy" /> : <span className="vp-prod-noimg" aria-hidden="true" />}
                      <input className="vp-cell" name={`title.${p.id}`} defaultValue={p.title} maxLength={255} aria-label={tr("Title of {title}", { title: p.title })} disabled={!!p.locked || !d.canSave} />
                      {many && (
                        <button className={open ? "vp-sheet-toggle" : "vp-sheet-toggle vp-sheet-toggle--closed"} type="button" aria-expanded={open} aria-label={open ? tr("Hide the variants of {title}", { title: p.title }) : tr("Show the variants of {title}", { title: p.title })} onClick={() => setClosed(open ? [...closed, p.id] : closed.filter((x) => x !== p.id))}><IconChevron /></button>
                      )}
                    </div>
                    {(p.locked || out) && <span className={out?.ok ? "vp-sheet-msg vp-sheet-msg--ok" : "vp-sheet-msg"}>{out ? (out.ok ? out.message : tr("Not saved. {message}", { message: out.message })) : p.locked}</span>}
                  </th>
                  <td className="vp-sheet-statuscol"><Link to={`/portal/products/${p.id}`} title={tr("Open the product")}><Status value={p.status} /></Link></td>
                  {cols.map((c) => (
                    <td key={c.key}>
                      {c.level === "product" ? cell(c, `${c.key}.${p.id}`, productValue(p, c.key), tr("{column} of {product}", { column: c.label, product: p.title }), p)
                        : many || !only ? NONE : cell(c, `${c.key}.${only.id}`, variantValue(only, c.key), tr("{column} of {product}", { column: c.label, product: p.title }), p)}
                    </td>
                  ))}
                </tr>,
                ...(many ? p.variants.map((v) => (
                  <tr key={v.id} className="vp-sheet-variant" hidden={!open}>
                    <th scope="row" className="vp-sheet-first"><span className="vp-sheet-vname">{v.name || tr("Default")}</span></th>
                    <td className="vp-sheet-statuscol">{NONE}</td>
                    {cols.map((c) => <td key={c.key}>{c.level === "variant" ? cell(c, `${c.key}.${v.id}`, variantValue(v, c.key), tr("{column} of {product}", { column: c.label, product: `${p.title} ${v.name}` }), p) : NONE}</td>)}
                  </tr>
                )) : []),
              ];
            })}
          </tbody>
        </table>
      </div>
    </Form>
  );
}
