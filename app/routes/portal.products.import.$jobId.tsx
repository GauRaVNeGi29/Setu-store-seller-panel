import { useEffect } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation, useRevalidator } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack, IconDownload } from "../lib/portal/icons";
import { remapImport } from "../lib/products/mapping.server";
import { ROW_FILTERS, confirmImport, loadImport, restartImport, resumeImports, stopImport, type RowFilter } from "../lib/products/import.server";
import { canEdit } from "../lib/vendors/team.server";

/**
 * /portal/products/import/<id> – one upload: the check's progress, the
 * preview to confirm, the import's progress, and the summary with the error
 * report. Another vendor's upload is not found.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const scope = { shop: me.shop, vendorId: me.vendor.id };
  const q = new URL(request.url).searchParams;
  const show = q.get("show");
  await resumeImports(db, scope);
  const job = await loadImport(db, scope, params.jobId ?? "", { filter: (ROW_FILTERS as readonly string[]).includes(show ?? "") ? (show as RowFilter) : "all", page: Number(q.get("page")) || 1 });
  if (!job) throw new Response("This import was not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  // Its columns are still to be matched: that has its own page.
  if (job.state === "mapping") throw redirect(`/portal/products/import/${job.id}/map`);
  // The filter names travel with the data: the page itself takes nothing from the server-only code.
  return { job, canImport: canEdit(me), filters: [...ROW_FILTERS] };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const intent = String((await request.formData()).get("intent") ?? "");
  const id = params.jobId ?? "";
  if (intent === "remap") {
    const back = await remapImport(db, me, id);
    if (!back.ok) return { error: back.error ?? "That did not work." };
    throw redirect(`/portal/products/import/${encodeURIComponent(id)}/map`);
  }
  const r = intent === "confirm" ? await confirmImport(db, me, id) : intent === "stop" ? await stopImport(db, me, id) : intent === "restart" ? await restartImport(db, me, id) : { ok: false, error: "Unknown action." };
  return { error: r.ok ? null : r.error ?? "That did not work." };
};

const STATE: Record<string, string> = { valid: "Ready to import", invalid: "Left out", waiting: "Waiting", created: "Added", updated: "Updated", unchanged: "No change", failed: "Not imported" };
const FILTER: Record<RowFilter, string> = { all: "All", problems: "Problems", new: "New", updates: "Updates", unchanged: "No change" };

export default function ImportJob() {
  const { job, canImport, filters } = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const revalidator = useRevalidator();
  const working = job.state === "checking" || job.state === "running";
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => { if (revalidator.state === "idle") revalidator.revalidate(); }, 2000);
    return () => clearInterval(t);
  }, [working, revalidator]);

  const problems = job.invalid + job.failed;
  const counts: Record<RowFilter, number> = { all: job.total, problems, new: job.count.new, updates: job.count.updates, unchanged: job.unchanged };
  const link = (o: { show?: RowFilter; page?: number }) => {
    const p = new URLSearchParams();
    const show = o.show ?? job.filter;
    if (show !== "all") p.set("show", show);
    if ((o.page ?? 1) > 1) p.set("page", String(o.page));
    return `?${p}`;
  };
  return (
    <>
      <Link className="vp-back" to="/portal/products/import"><IconBack />Import</Link>
      <section className="vp-panel" aria-labelledby="job-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="job-title">{job.fileName}</h1></div>
        <div className="vp-panel-body vp-import-state">
          {a?.error && <p className="vp-msg vp-msg--error" role="alert">{a.error}</p>}
          <p className="vp-hint vp-import-modeline">
            {job.mode === "add_new"
              ? "Uploaded with “Add everything as new products”: every product in this file is added as a new product, even where you already have one with the same URL handle or SKU."
              : "Uploaded with “Overwrite my matching products”: a product with the same URL handle or SKU as one of yours updates that product; the rest are added as new."}
          </p>

          {job.state === "checking" && (
            <div role="status">
              <p className="vp-h3">Checking the file: {job.checked} of {job.total} products</p>
              <progress className="vp-progress" value={job.checked} max={Math.max(1, job.total)} aria-label="Products checked" />
              <p className="vp-hint">Nothing is changed while the file is checked. You can leave this page and come back.</p>
              {canImport && <Act busy={busy} intent="stop" quiet>Stop</Act>}
            </div>
          )}

          {job.state === "ready" && (
            <>
              <p className="vp-h3">The file is checked. Nothing has been changed yet.</p>
              <Figures items={[["New products", job.count.new], ["Updates", job.count.updates], ["No change", job.unchanged], ["Left out", job.invalid]]} />
              {job.invalid > 0 && <p className="vp-msg vp-msg--todo">{job.invalid === 1 ? "1 product has a problem and is" : `${job.invalid} products have problems and are`} left out. You can import the rest now and fix {job.invalid === 1 ? "it" : "them"} with the error report afterwards.</p>}
              {canImport && (
                <div className="vp-import-acts">
                  <Act busy={busy} intent="confirm">{`Import ${job.toImport} ${job.toImport === 1 ? "product" : "products"}`}</Act>
                  <Act busy={busy} intent="stop" quiet>Cancel</Act>
                  {job.canRemap && <Act busy={busy} intent="remap" quiet>{job.mapped ? "Change the column matching" : "Match the columns yourself"}</Act>}
                  {job.invalid > 0 && <a className="vp-btn vp-btn--quiet" href={`/portal/products/import/${job.id}/errors`} download><IconDownload />Error report</a>}
                </div>
              )}
            </>
          )}

          {job.state === "running" && (
            <div role="status">
              <p className="vp-h3">Importing: {job.imported} of {job.toImport} products</p>
              <progress className="vp-progress" value={job.imported} max={Math.max(1, job.toImport)} aria-label="Products imported" />
              <p className="vp-hint">This carries on if you leave the page. Products already imported stay imported if you stop.</p>
              {canImport && <Act busy={busy} intent="stop" quiet>Stop</Act>}
            </div>
          )}

          {job.state === "done" && (
            <>
              <p className="vp-h3">{job.started ? "The import is finished." : problems ? "Nothing could be imported from this file." : "Nothing in this file differs from your products."}</p>
              <Figures items={[["Added", job.created], ["Updated", job.updated], ["No change", job.unchanged], ["Not imported", problems]]} />
              <div className="vp-import-acts">
                <Link className="vp-btn" to="/portal/products">See your products</Link>
                {problems > 0 && <a className="vp-btn vp-btn--quiet" href={`/portal/products/import/${job.id}/errors`} download><IconDownload />Error report ({problems})</a>}
              </div>
              {problems > 0 && <p className="vp-hint">The error report is the rows that were not imported, with an Error column. Fix them in that file and upload it.</p>}
            </>
          )}

          {job.state === "stopped" && (
            <>
              <p className="vp-msg vp-msg--todo" role="status">{job.error ?? "This import stopped."}</p>
              <Figures items={[["Added", job.created], ["Updated", job.updated], ["No change", job.unchanged], ["Not imported", problems]]} />
              {canImport && <div className="vp-import-acts"><Act busy={busy} intent="restart">{job.started ? "Carry on importing" : "Check the file again"}</Act></div>}
            </>
          )}

          {/* Stopped, or finished with nothing to import: the columns can still be matched differently. */}
          {canImport && job.canRemap && job.state !== "ready" && <div className="vp-import-acts"><Act busy={busy} intent="remap" quiet>{job.mapped ? "Change the column matching" : "Match the columns yourself"}</Act></div>}
          {job.notes.length > 0 && <ul className="vp-import-notes">{job.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        </div>
      </section>

      <section className="vp-panel" aria-labelledby="rows-title">
        <div className="vp-panel-head">
          <h2 className="vp-h2" id="rows-title">Products in the file</h2>
          <nav className="vp-seg" aria-label="Show">
            {filters.map((f) => <Link key={f} to={link({ show: f })} aria-current={job.filter === f ? "true" : undefined} preventScrollReset>{FILTER[f]}<span className="vp-num">{counts[f]}</span></Link>)}
          </nav>
        </div>
        {job.rows.length === 0 ? <div className="vp-empty"><p>{job.state === "checking" && job.filter !== "all" ? "Still checking." : "None."}</p></div> : (
          <table className="vp-table vp-import-rows">
            <thead><tr><th scope="col" className="r">Row</th><th scope="col">Product</th><th scope="col">What happens</th></tr></thead>
            <tbody>
              {job.rows.map((r) => (
                <tr key={r.position} className={r.state === "invalid" || r.state === "failed" ? "is-problem" : undefined}>
                  <td className="r">{r.row}</td>
                  <td>
                    {r.productId ? <Link to={`/portal/products/${r.productId}`}><b>{r.title}</b></Link> : <b>{r.title}</b>}
                    {r.handle && <div className="vp-small">{r.handle}</div>}
                  </td>
                  <td>
                    <b className={`vp-import-${r.state}`}>{STATE[r.state] ?? r.state}</b>
                    {r.outcome && r.state !== "invalid" && r.state !== "failed" && r.state !== "unchanged" && <div>{r.outcome}</div>}
                    {r.fields.length > 0 && <div className="vp-small">Changes: {r.fields.join(", ")}</div>}
                    {r.messages.length > 0 && <ul className="vp-import-msgs">{r.messages.map((m, i) => <li key={i}>Row {m.row}{m.column ? `, ${m.column}` : ""}: {m.message}</li>)}</ul>}
                    {r.notices.length > 0 && <ul className="vp-import-notices">{r.notices.map((n) => <li key={n}>{n}</li>)}</ul>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {job.pages > 1 && (
          <div className="vp-pager">
            {job.page > 1 ? <Link to={link({ page: job.page - 1 })}>Previous</Link> : <span />}
            <span className="vp-small">Page {job.page} of {job.pages}</span>
            {job.page < job.pages ? <Link to={link({ page: job.page + 1 })}>Next</Link> : <span />}
          </div>
        )}
      </section>
    </>
  );
}

function Act({ intent, children, quiet, busy }: { intent: string; children: string; quiet?: boolean; busy: boolean }) {
  return <Form method="post"><button className={`vp-btn${quiet ? " vp-btn--quiet" : ""}`} type="submit" name="intent" value={intent} disabled={busy}>{children}</button></Form>;
}

function Figures({ items }: { items: [string, number][] }) {
  return <dl className="vp-figures">{items.map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>;
}
