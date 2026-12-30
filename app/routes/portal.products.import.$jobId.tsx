import { useEffect } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation, useRevalidator } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { IconBack, IconDownload } from "../lib/portal/icons";
import { remapImport } from "../lib/products/mapping.server";
import { ROW_FILTERS, confirmImport, loadImport, restartImport, resumeImports, stopImport, type RowFilter } from "../lib/products/import.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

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
  if (!job) throw new Response(tr("This import was not found."), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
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
    if (!back.ok) return { error: back.error ?? tr("That did not work.") };
    throw redirect(`/portal/products/import/${encodeURIComponent(id)}/map`);
  }
  const r = intent === "confirm" ? await confirmImport(db, me, id) : intent === "stop" ? await stopImport(db, me, id) : intent === "restart" ? await restartImport(db, me, id) : { ok: false, error: "Unknown action." };
  return { error: r.ok ? null : r.error ?? tr("That did not work.") };
};

const STATE: Record<string, string> = { get valid() { return tr("Ready to import"); }, get invalid() { return tr("Left out"); }, get waiting() { return tr("Waiting"); }, get created() { return tr("Added"); }, get updated() { return tr("Updated"); }, get unchanged() { return tr("No change"); }, get failed() { return tr("Not imported"); } };
const FILTER: Record<RowFilter, string> = { get all() { return tr("All"); }, get problems() { return tr("Problems"); }, get new() { return tr("New"); }, get updates() { return tr("Updates"); }, get unchanged() { return tr("No change"); } };

export default function ImportJob() {
  const { job, canImport, filters } = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const revalidator = useRevalidator();
  const working = job.state === "reading" || job.state === "checking" || job.state === "running";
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
      <Link className="vp-back" to="/portal/products/import"><IconBack />{tr("Import")}</Link>
      <section className="vp-panel" aria-labelledby="job-title">
        <div className="vp-panel-head"><h1 className="vp-h2" id="job-title">{job.fileName}</h1></div>
        <div className="vp-panel-body vp-import-state">
          {a?.error && <p className="vp-msg vp-msg--error" role="alert">{a.error}</p>}
          <p className="vp-hint vp-import-modeline">
            {job.mode === "add_new"
              ? tr("Uploaded with “Add everything as new products”: every product in this file is added as a new product, even where you already have one with the same URL handle or SKU.")
              : tr("Uploaded with “Overwrite my matching products”: a product with the same URL handle or SKU as one of yours updates that product; the rest are added as new.")}
          </p>

          {job.state === "reading" && (
            <div role="status">
              <p className="vp-h3">{job.beingRead ? tr("Reading the file") : tr("Waiting to be read")}</p>
              <progress className="vp-progress" aria-label={tr("Reading the file")} />
              <p className="vp-hint">{job.beingRead ? tr("A large file takes a minute or two. You can leave this page and come back.")
                : job.ahead === 1 ? tr("Files are read one at a time. One file is before yours; yours starts by itself. You can leave this page and come back.")
                : tr("Files are read one at a time. Yours starts by itself. You can leave this page and come back.")}</p>
              {canImport && <Act busy={busy} intent="stop" quiet>{tr("Stop")}</Act>}
            </div>
          )}

          {job.state === "checking" && (
            <div role="status">
              <p className="vp-h3">{tr("Checking the file: {checked} of {total} products", { checked: job.checked, total: job.total })}</p>
              <progress className="vp-progress" value={job.checked} max={Math.max(1, job.total)} aria-label={tr("Products checked")} />
              <p className="vp-hint">{tr("Nothing is changed while the file is checked. You can leave this page and come back.")}</p>
              {canImport && <Act busy={busy} intent="stop" quiet>{tr("Stop")}</Act>}
            </div>
          )}

          {job.state === "ready" && (
            <>
              <p className="vp-h3">{tr("The file is checked. Nothing has been changed yet.")}</p>
              <Figures items={[[tr("New products"), job.count.new], [tr("Updates"), job.count.updates], [tr("No change"), job.unchanged], [tr("Left out"), job.invalid]]} />
              {job.invalid > 0 && <p className="vp-msg vp-msg--todo">{job.invalid === 1 ? tr("1 product has a problem and is left out. You can import the rest now and fix it with the error report afterwards.") : tr("{count} products have problems and are left out. You can import the rest now and fix them with the error report afterwards.", { count: job.invalid })}</p>}
              {canImport && (
                <div className="vp-import-acts">
                  <Act busy={busy} intent="confirm">{job.toImport === 1 ? tr("Import 1 product") : tr("Import {count} products", { count: job.toImport })}</Act>
                  <Act busy={busy} intent="stop" quiet>{tr("Cancel")}</Act>
                  {job.canRemap && <Act busy={busy} intent="remap" quiet>{job.mapped ? tr("Change the column matching") : tr("Match the columns yourself")}</Act>}
                  {job.invalid > 0 && <a className="vp-btn vp-btn--quiet" href={`/portal/products/import/${job.id}/errors`} download><IconDownload />{tr("Error report")}</a>}
                </div>
              )}
            </>
          )}

          {job.state === "running" && (
            <div role="status">
              <p className="vp-h3">{tr("Importing: {imported} of {toImport} products", { imported: job.imported, toImport: job.toImport })}</p>
              <progress className="vp-progress" value={job.imported} max={Math.max(1, job.toImport)} aria-label={tr("Products imported")} />
              <p className="vp-hint">{tr("This carries on if you leave the page. Products already imported stay imported if you stop.")}</p>
              {canImport && <Act busy={busy} intent="stop" quiet>{tr("Stop")}</Act>}
            </div>
          )}

          {job.state === "done" && (
            <>
              <p className="vp-h3">{job.started ? tr("The import is finished.") : problems ? tr("Nothing could be imported from this file.") : tr("Nothing in this file differs from your products.")}</p>
              <Figures items={[[tr("Added"), job.created], [tr("Updated"), job.updated], [tr("No change"), job.unchanged], [tr("Not imported"), problems]]} />
              <div className="vp-import-acts">
                <Link className="vp-btn" to="/portal/products">{tr("See your products")}</Link>
                {problems > 0 && <a className="vp-btn vp-btn--quiet" href={`/portal/products/import/${job.id}/errors`} download><IconDownload />{tr("Error report (")}{problems})</a>}
              </div>
              {problems > 0 && <p className="vp-hint">{tr("The error report is the rows that were not imported, with an Error column. Fix them in that file and upload it.")}</p>}
            </>
          )}

          {job.state === "stopped" && (
            <>
              <p className="vp-msg vp-msg--todo" role="status">{job.error ?? tr("This import stopped.")}</p>
              {job.total > 0 && <Figures items={[[tr("Added"), job.created], [tr("Updated"), job.updated], [tr("No change"), job.unchanged], [tr("Not imported"), problems]]} />}
              {canImport && (job.canRestart
                ? <div className="vp-import-acts"><Act busy={busy} intent="restart">{job.started ? tr("Carry on importing") : tr("Check the file again")}</Act></div>
                : <div className="vp-import-acts"><Link className="vp-btn" to="/portal/products/import">{tr("Upload another file")}</Link></div>)}
            </>
          )}

          {/* Stopped, or finished with nothing to import: the columns can still be matched differently. */}
          {canImport && job.canRemap && job.state !== "ready" && <div className="vp-import-acts"><Act busy={busy} intent="remap" quiet>{job.mapped ? tr("Change the column matching") : tr("Match the columns yourself")}</Act></div>}
          {job.notes.length > 0 && <ul className="vp-import-notes">{job.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        </div>
      </section>

      {job.state !== "reading" && job.total > 0 && <section className="vp-panel" aria-labelledby="rows-title">
        <div className="vp-panel-head">
          <h2 className="vp-h2" id="rows-title">{tr("Products in the file")}</h2>
          <nav className="vp-seg" aria-label={tr("Show")}>
            {filters.map((f) => <Link key={f} to={link({ show: f })} aria-current={job.filter === f ? "true" : undefined} preventScrollReset>{FILTER[f]}<span className="vp-num">{counts[f]}</span></Link>)}
          </nav>
        </div>
        {job.rows.length === 0 ? <div className="vp-empty"><p>{job.state === "checking" && job.filter !== "all" ? tr("Still checking.") : tr("None.")}</p></div> : (
          <table className="vp-table vp-import-rows">
            <thead><tr><th scope="col" className="r">{tr("Row")}</th><th scope="col">{tr("Product")}</th><th scope="col">{tr("What happens")}</th></tr></thead>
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
                    {r.fields.length > 0 && <div className="vp-small">{tr("Changes:")}{" "}{r.fields.join(", ")}</div>}
                    {r.messages.length > 0 && <ul className="vp-import-msgs">{r.messages.map((m, i) => <li key={i}>{tr("Row")}{" "}{m.row}{m.column ? `, ${m.column}` : ""}: {m.message}</li>)}</ul>}
                    {r.notices.length > 0 && <ul className="vp-import-notices">{r.notices.map((n) => <li key={n}>{n}</li>)}</ul>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {job.pages > 1 && (
          <div className="vp-pager">
            {job.page > 1 ? <Link to={link({ page: job.page - 1 })}>{tr("Previous")}</Link> : <span />}
            <span className="vp-small">{tr("Page {page} of {pages}", { page: job.page, pages: job.pages })}</span>
            {job.page < job.pages ? <Link to={link({ page: job.page + 1 })}>{tr("Next")}</Link> : <span />}
          </div>
        )}
      </section>}
    </>
  );
}

function Act({ intent, children, quiet, busy }: { intent: string; children: string; quiet?: boolean; busy: boolean }) {
  return <Form method="post"><button className={`vp-btn${quiet ? " vp-btn--quiet" : ""}`} type="submit" name="intent" value={intent} disabled={busy}>{children}</button></Form>;
}

function Figures({ items }: { items: [string, number][] }) {
  return <dl className="vp-figures">{items.map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>;
}
