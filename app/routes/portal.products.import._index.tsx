import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { isFilePicked } from "../lib/files/files.server";
import { requireVendor } from "../lib/portal/context.server";
import { day } from "../lib/portal/format";
import { IconBack, IconDownload } from "../lib/portal/icons";
import { IMPORT_MAX_BYTES, IMPORT_MAX_MB, IMPORT_MAX_PRODUCTS, IMPORT_MODES, listImports, resumeImports, startImport, type ImportMode } from "../lib/products/import.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/import – upload a product CSV, and the vendor's earlier
 * uploads. The file is checked first and nothing is changed until the vendor
 * has seen the preview and confirmed.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const scope = { shop: me.shop, vendorId: me.vendor.id };
  await resumeImports(db, scope);
  return { imports: await listImports(db, scope), canImport: canEdit(me), maxProducts: IMPORT_MAX_PRODUCTS, maxMb: IMPORT_MAX_MB };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  if (Number(request.headers.get("Content-Length") ?? 0) > IMPORT_MAX_BYTES + 64 * 1024) return { error: tr("The file is larger than {max} MB. Split it into smaller files.", { max: IMPORT_MAX_MB }) };
  let file: FormDataEntryValue | null, mode: string;
  try {
    const form = await request.formData();
    file = form.get("file");
    mode = String(form.get("mode") ?? "overwrite");
  } catch {
    return { error: tr("The file did not arrive whole. Try again.") };
  }
  if (!isFilePicked(file)) return { error: tr("Choose a CSV or Excel file first.") };
  // The choice is checked here, on the server: anything but the two known answers is refused.
  if (!IMPORT_MODES.includes(mode as ImportMode)) return { error: tr("Choose what to do with products you already have.") };
  const r = await startImport(db, me, { name: file.name, bytes: Buffer.from(await file.arrayBuffer()) }, mode as ImportMode);
  if (!r.ok) return { error: r.error };
  // A file with its own column names goes to the matching step first.
  throw redirect(`/portal/products/import/${r.jobId}${r.mapping ? "/map" : ""}`);
};

const STATE_TEXT: Record<string, string> = { get mapping() { return tr("Waiting for you to match the columns"); }, get checking() { return tr("Being checked"); }, get ready() { return tr("Checked, waiting for you"); }, get running() { return tr("Importing"); }, get done() { return tr("Finished"); }, get stopped() { return tr("Stopped"); } };

export default function ImportProducts() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state === "submitting";
  return (
    <>
      <Link className="vp-back" to="/portal/products"><IconBack />{tr("Products")}</Link>
      <section className="vp-panel" aria-labelledby="import-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="import-title">{tr("Import products from a CSV or Excel file")}</h1></div>
        <div className="vp-panel-body vp-import-intro">
          <ol className="vp-import-steps">
            <li><b>{tr("Start from a file.")}</b>{" "}{tr("Use your own products as exported from here, a template, or a file you already have, whatever its columns are called.")}</li>
            <li><b>{tr("Upload it.")}</b>{" "}{tr("If the columns are named your own way (a supplier's price list, say), you first match them to product fields; a matching can be saved and used again. Then the file is checked and you see what would be added, changed or left out, row by row. Nothing changes yet.")}</li>
            <li><b>{tr("Confirm.")}</b>{" "}{tr("The products are imported. New ones and changes that need it go to Setu Store for approval, as they do from the form.")}</li>
          </ol>
          <p className="vp-import-files">
            <a className="vp-btn vp-btn--quiet" href="/portal/products/export" download><IconDownload />{tr("Your products as CSV")}</a>
            <a className="vp-btn vp-btn--quiet" href="/portal/products/import/template?format=xlsx" download><IconDownload />{tr("Template for Excel")}</a>
            <a className="vp-btn vp-btn--quiet" href="/portal/products/import/template" download><IconDownload />{tr("Template as CSV")}</a>
          </p>
          {d.canImport ? (
            <Form method="post" encType="multipart/form-data" className="vp-import-form">
              <div className="vp-field">
                <label htmlFor="import-file">{tr("CSV or Excel file")}</label>
                <input className="vp-input vp-file" id="import-file" name="file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required aria-describedby="import-hint" aria-invalid={a?.error ? true : undefined} />
                <p className="vp-hint" id="import-hint">{tr("Up to")}{" "}{d.maxProducts.toLocaleString("en-IN")}{" "}{tr("products and")}{" "}{d.maxMb}{" "}{tr("MB in one file. A CSV file, or an Excel workbook (.xlsx), whose first sheet is read.")}</p>
                {a?.error && <p className="vp-field-error" role="alert">{a.error}</p>}
              </div>
              <fieldset className="vp-choice vp-import-mode">
                <legend>{tr("Products in the file that you already have")}</legend>
                <label htmlFor="mode-overwrite">
                  <input id="mode-overwrite" type="radio" name="mode" value="overwrite" defaultChecked />
                  <span>{tr("Overwrite my matching products")}<small>{tr("A product in the file with the same URL handle as one of yours, or the same SKU, replaces that product's details. No duplicate is made. The rest of the file is added as new products.")}</small></span>
                </label>
                <label htmlFor="mode-new">
                  <input id="mode-new" type="radio" name="mode" value="add_new" />
                  <span>{tr("Add everything as new products")}<small>{tr("Every product in the file becomes a new product, even where you already have one with the same URL handle or SKU. Choose this only for products you don't have yet.")}</small></span>
                </label>
              </fieldset>
              <button className="vp-btn" type="submit" disabled={busy}>{busy ? tr("Uploading…") : tr("Upload and check")}</button>
            </Form>
          ) : <p className="vp-msg vp-msg--todo">{tr("You have view access, so you can see imports but not start one.")}</p>}
          <details className="vp-import-rules">
            <summary>{tr("How the file is read")}</summary>
            <ul>
              <li>{tr("With “Overwrite my matching products”, a product is matched to one of yours by its")}{" "}<b>{tr("URL handle")}</b>{tr(". If no product of yours has that handle, it is matched by")}{" "}<b>{tr("SKU")}</b>{tr(". A match is updated and keeps its address; anything else is added as new. Only your own products are ever matched.")}</li>
              <li>{tr("A SKU that is on more than one of your products can't say which one to overwrite, so that row is left out with the reason. Two rows of one file can't overwrite the same product.")}</li>
              <li>{tr("With “Add everything as new products”, nothing of yours is changed and every row becomes a new product.")}</li>
              <li><b>{tr("Status")}</b>{tr(": draft saves a draft. Any other value sends the product for approval. Nothing is imported straight to Active.")}</li>
              <li>{tr("A new title, price, MSRP or stock on a product that is on sale goes live at once. Any other change takes it off sale until it is approved.")}</li>
              <li>{tr("A column that is not in the file leaves that data as it is. An empty cell in a column that is there clears the value.")}</li>
              <li>{tr("Pictures are given as web addresses starting with https://. Setu Store fetches them. A picture whose file name is already on the product counts as the same picture, so give a replacement a new file name.")}</li>
              <li>{tr("The Vendor, Published and Cost per item columns are not read.")}</li>
              <li>{tr("In an Excel workbook the first sheet is read. Format SKU and barcode columns as Text if they start with a zero.")}</li>
            </ul>
          </details>
        </div>
      </section>

      <section className="vp-panel" aria-labelledby="imports-title">
        <div className="vp-panel-head"><h2 className="vp-h2" id="imports-title">{tr("Your uploads")}</h2></div>
        {d.imports.length === 0 ? <div className="vp-empty"><p>{tr("No file has been uploaded yet.")}</p></div> : (
          <table className="vp-table">
            <thead><tr><th scope="col">{tr("File")}</th><th scope="col">{tr("Uploaded")}</th><th scope="col">{tr("State")}</th><th scope="col" className="r">{tr("Products")}</th><th scope="col">{tr("Result")}</th></tr></thead>
            <tbody>
              {d.imports.map((j) => (
                <tr key={j.id}>
                  <td><Link to={`/portal/products/import/${j.id}`}><b>{j.fileName}</b></Link>{j.mode === "add_new" && <div className="vp-small">{tr("Added as new products")}</div>}</td>
                  <td>{day(j.createdAt)}<div className="vp-small">{j.uploadedBy}</div></td>
                  <td>{STATE_TEXT[j.state] ?? j.state}</td>
                  <td className="r">{j.total}</td>
                  <td>{j.state === "done" || j.created + j.updated + j.failed > 0 ? tr("{created} added, {updated} updated, {unchanged} unchanged", { created: j.created, updated: j.updated, unchanged: j.unchanged }) + (j.failed + j.invalid ? tr(", {count} not imported", { count: j.failed + j.invalid }) : "") : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
