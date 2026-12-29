import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack } from "../lib/portal/icons";
import { stopImport } from "../lib/products/import.server";
import { MOD_TEXT_MAX, TARGETS, TARGET_GROUPS, checkMapping, modify, modsFor, targetOf, valueProblem, type ColumnMap, type Modifier } from "../lib/products/mapping";
import { deletePreset, loadMapping, saveMapping } from "../lib/products/mapping.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/import/<id>/map – match the columns of an uploaded file
 * to product fields, see what each column will import, and change values on
 * the way in. Saving starts the import's usual check; nothing is changed in
 * the store from this page.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const id = params.jobId ?? "";
  const map = await loadMapping(db, { shop: me.shop, vendorId: me.vendor.id }, id);
  // Not waiting for its columns (or not this vendor's): the upload's own page says what it is, or that it was not found.
  if (!map) throw redirect(`/portal/products/import/${encodeURIComponent(id)}`);
  return { map, canImport: canEdit(me) };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const id = params.jobId ?? "";
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "cancel") {
    const r = await stopImport(db, me, id);
    if (!r.ok) return { errors: [r.error ?? tr("That did not work.")] };
    throw redirect("/portal/products/import");
  }
  if (intent === "delete-preset") {
    const r = await deletePreset(db, me, String(form.get("preset") ?? ""));
    return { errors: r.ok ? [] : [r.error ?? tr("That did not work.")] };
  }
  const r = await saveMapping(db, me, id, form);
  if (!r.ok) return { errors: r.errors };
  throw redirect(`/portal/products/import/${encodeURIComponent(id)}`);
};

const key = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** A column as the page holds it: the figures stay as typed, so a half-typed "-" or "1." is not thrown away. */
type Row = { source: string; field: string; before: string; after: string; percent: string; yes: string };
const rowOf = (c: ColumnMap): Row => ({ source: c.source, field: c.field, before: c.mod?.before ?? "", after: c.mod?.after ?? "", percent: c.mod?.percent === undefined ? "" : String(c.mod.percent), yes: c.mod?.yesQty === undefined ? "" : String(c.mod.yesQty) });
const modOf = (r: Row): Modifier => ({
  ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}),
  ...(r.percent.trim() !== "" && Number.isFinite(Number(r.percent)) ? { percent: Number(r.percent) } : {}),
  ...(/^\d+$/.test(r.yes.trim()) ? { yesQty: Number(r.yes.trim()) } : {}),
});

export default function MapColumns() {
  const { map, canImport } = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [cols, setCols] = useState<Row[]>(() => map.columns.map(rowOf));
  const [preset, setPreset] = useState(map.presets[0]?.id ?? "");
  const set = (i: number, change: Partial<Row>) => setCols((all) => all.map((c, k) => (k === i ? { ...c, ...change } : c)));
  const usePreset = () => {
    const saved = map.presets.find((p) => p.id === preset);
    if (!saved) return;
    const by = new Map(saved.columns.map((c) => [key(c.source), c]));
    setCols((all) => all.map((c) => { const s = by.get(key(c.source)); return rowOf(s && targetOf(s.field) ? { source: c.source, field: s.field, mod: s.mod } : { source: c.source, field: "" }); }));
  };
  const check = checkMapping(cols);
  const matched = cols.filter((c) => c.field).length;
  // The first rows of the file that have something in this column.
  const samples = (i: number) => map.sample.map((r) => (r[i] ?? "").trim()).filter(Boolean).slice(0, 3);

  return (
    <>
      <Link className="vp-back" to="/portal/products/import"><IconBack />{tr("Import")}</Link>
      <section className="vp-panel" aria-labelledby="map-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="map-title">{tr("Match the columns of {fileName}", { fileName: map.fileName })}</h1></div>
        <div className="vp-panel-body vp-map">
          <p className="vp-map-lead">
            {tr("Your file has {rows} and {columns} columns.", { rows: `${map.rows.toLocaleString("en-IN")} ${map.rows === 1 ? tr("row") : tr("rows")}`, columns: map.headers.length })}{" "}{tr("For each column, choose the product field it holds, or leave it at “Don't import”. The last column shows what will be imported from your first rows. Nothing is changed in the store here: after this the file is checked and you see every product before you import.")}
          </p>
          {map.filledFrom && <p className="vp-msg vp-msg--ok">{tr("Filled in from your saved matching “{filledFrom}”. Check it against the examples.", { filledFrom: map.filledFrom })}</p>}
          {map.error && !a?.errors?.length && <p className="vp-msg vp-msg--error" role="alert">{map.error}</p>}
          {a?.errors && a.errors.length > 0 && <div className="vp-msg vp-msg--error" role="alert"><ul className="vp-map-list">{a.errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}

          {map.presets.length > 0 && (
            <div className="vp-map-presets">
              <label htmlFor="map-preset">{tr("Saved matchings")}</label>
              <select className="vp-input" id="map-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
                {map.presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <button className="vp-btn vp-btn--quiet" type="button" onClick={usePreset}>{tr("Use it")}</button>
              {canImport && (
                <Form method="post">
                  <input type="hidden" name="intent" value="delete-preset" />
                  <input type="hidden" name="preset" value={preset} />
                  <button className="vp-btn vp-btn--quiet" type="submit" disabled={busy}>{tr("Delete it")}</button>
                </Form>
              )}
            </div>
          )}

          <Form method="post" id="map-form">
            <input type="hidden" name="intent" value="save" />
            <table className="vp-table vp-map-table">
              <thead><tr><th scope="col">{tr("Column in your file")}</th><th scope="col">{tr("Product field")}</th><th scope="col">{tr("Change the value")}</th><th scope="col">{tr("What will be imported")}</th></tr></thead>
              <tbody>
                {cols.map((c, i) => {
                  const t = targetOf(c.field);
                  const mods = t ? modsFor(t.kind) : [];
                  const seen = samples(i);
                  const clash = !!t && t.kind !== "image" && cols.some((o, k) => k !== i && o.field === c.field);
                  return (
                    <tr key={i} className={t ? undefined : "vp-map-off"}>
                      <th scope="row" data-label={tr("Column in your file")}>
                        <span className="vp-map-source">{c.source || tr("(column {number}, no name)", { number: i + 1 })}</span>
                        <span className="vp-small">{seen.length ? seen.join(" · ") : tr("empty in the first rows")}</span>
                      </th>
                      <td data-label={tr("Product field")}>
                        <select className="vp-input" name={`f${i}`} aria-label={tr("Product field for the column {column}", { column: c.source || i + 1 })} value={c.field} onChange={(e) => set(i, { field: e.target.value, before: "", after: "", percent: "", yes: "" })} aria-invalid={clash || undefined} disabled={!canImport}>
                          <option value="">{tr("Don't import")}</option>
                          {TARGET_GROUPS.map((g) => <optgroup key={g} label={tr(g)}>{TARGETS.filter((x) => x.group === g).map((x) => <option key={x.field} value={x.field}>{x.label}</option>)}</optgroup>)}
                        </select>
                        {clash && <span className="vp-field-error">{tr("Another column is matched to this field too.")}</span>}
                      </td>
                      <td data-label={tr("Change the value")} className="vp-map-mods">
                        {mods.includes("before") && <label>{tr("Add before")}<input className="vp-input" name={`before${i}`} maxLength={MOD_TEXT_MAX} value={c.before} onChange={(e) => set(i, { before: e.target.value })} placeholder={tr("e.g. SUP1-")} /></label>}
                        {mods.includes("after") && <label>{tr("Add after")}<input className="vp-input" name={`after${i}`} maxLength={MOD_TEXT_MAX} value={c.after} onChange={(e) => set(i, { after: e.target.value })} /></label>}
                        {mods.includes("percent") && <label>{tr("Raise or lower by %")}<input className="vp-input" name={`percent${i}`} inputMode="decimal" value={c.percent} onChange={(e) => set(i, { percent: e.target.value })} placeholder={tr("e.g. 10 or -5")} /></label>}
                        {mods.includes("yesQty") && <label>{tr("“Yes” means this many in stock")}<input className="vp-input" name={`yes${i}`} inputMode="numeric" value={c.yes} onChange={(e) => set(i, { yes: e.target.value })} placeholder={tr("e.g. 25 (“No” becomes 0)")} /></label>}
                        {t?.kind === "option" && !cols.some((o) => o.field === c.field.replace("value", "name")) && <span className="vp-small">{tr("The option is named “{source}”.", { source: c.source })}</span>}
                        {t?.kind === "handle" && <span className="vp-small">{tr("Written as a web address: small letters and hyphens.")}</span>}
                        {t && mods.length === 0 && t.kind !== "option" && t.kind !== "handle" && <span className="vp-small">{tr("Imported as it is.")}</span>}
                      </td>
                      <td data-label={tr("What will be imported")} className="vp-map-result">
                        {t ? seen.length ? seen.map((v, k) => {
                          const out = modify(v, t.kind, modOf(c));
                          const wrong = valueProblem(out, t.kind);
                          return <span key={k} className={wrong ? "vp-map-bad" : undefined}>{out || tr("(empty)")}{wrong && <small>{wrong}</small>}</span>;
                        }) : <span className="vp-small">{tr("Nothing in the first rows.")}</span> : <span className="vp-small">{tr("Not imported")}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div className="vp-map-foot" aria-live="polite">
              {check.errors.length > 0 && <div className="vp-msg vp-msg--error"><b>{tr("Fix this before the file can be checked")}</b><ul className="vp-map-list">{check.errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
              {check.warnings.length > 0 && <div className="vp-msg vp-msg--todo"><b>{tr("Worth a look")}</b><ul className="vp-map-list">{check.warnings.map((e) => <li key={e}>{e}</li>)}</ul></div>}
              <p className="vp-hint">{tr("{matched} of {total} columns are matched. Products are always saved under your own brand, so a Vendor or Brand column is not needed.", { matched, total: cols.length })}</p>
              {canImport ? (
                <>
                  <div className="vp-field vp-map-save">
                    <label htmlFor="map-save-as">{tr("Save this matching for next time")}{" "}<span className="vp-small">{tr("(optional)")}</span></label>
                    <input className="vp-input" id="map-save-as" name="saveAs" maxLength={60} placeholder={tr("e.g. Supplier price list")} defaultValue={map.filledFrom ?? ""} aria-describedby="map-save-hint" />
                    <p className="vp-hint" id="map-save-hint">{tr("Give it a name and it is filled in by itself the next time you upload a file with the same columns. Using a name again saves over it.")}</p>
                  </div>
                  <div className="vp-import-acts">
                    <button className="vp-btn" type="submit" disabled={busy || check.errors.length > 0}>{busy ? tr("Working…") : tr("Check the file")}</button>
                    <button className="vp-btn vp-btn--quiet" type="submit" form="map-cancel" disabled={busy}>{tr("Cancel this upload")}</button>
                  </div>
                </>
              ) : <p className="vp-msg vp-msg--todo">{tr("You have view access, so you can look at this matching but not use it.")}</p>}
            </div>
          </Form>
          <Form method="post" id="map-cancel"><input type="hidden" name="intent" value="cancel" /></Form>
        </div>
      </section>
    </>
  );
}
