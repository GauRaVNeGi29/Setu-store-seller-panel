import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, isRouteErrorResponse, redirect, useActionData, useLoaderData, useNavigation, useRouteError } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { day } from "../lib/portal/format";
import { IconBack } from "../lib/portal/icons";
import { countryOptions } from "../lib/products/countries";
import { ProductFormUi, ReasonNote } from "../lib/products/form-ui";
import { productAdmin } from "../lib/products/portal.server";
import { ProductError } from "../lib/products/shopify.server";
import { NotFound, deleteMyProduct, isMoveTo, loadMyProduct, moveMyProduct, movesFor, saveMyProduct } from "../lib/products/vendor.server";
import { canEdit } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/products/<id> – one of the signed-in vendor's products: the form,
 * its status and the moves the vendor may make, the review history, delete.
 * Another vendor's product answers "not found", like one that doesn't exist.
 */
const notFound = () => new Response(tr("This product was not found."), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const unreachable = () => new Response(tr("Setu Store could not read this product just now. Try again in a few minutes."), { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });

async function admin(shop: string) {
  try {
    return await productAdmin(shop);
  } catch (e) {
    console.error("[vendor-portal] product page could not reach the store", e);
    return null;
  }
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const graphql = await admin(me.shop);
  if (!graphql) throw unreachable();
  let p;
  try {
    p = await loadMyProduct(db, graphql, me, params.productId ?? "");
  } catch (e) {
    if (e instanceof NotFound) throw notFound();
    if (e instanceof ProductError) throw unreachable();
    throw e;
  }
  const readOnly = me.teamViewer ? tr("This is a read-only team view. Nothing can be changed from it.")
    : p.status === "archived" ? tr("This product was archived by Setu Store. Write to the team to bring it back.")
    : !canEdit(me) ? tr("You have view access, so you can look at this product but not change it.") : null;
  return {
    p, readOnly, countries: countryOptions(), vendorName: me.vendor.displayName || me.vendor.vendorName,
    moves: readOnly ? [] : movesFor({ status: p.status, contentApproved: p.contentApproved, saved: p.saved }),
    created: new URL(request.url).searchParams.get("done") === "created",
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const id = params.productId ?? "";
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const graphql = await admin(me.shop);
  if (!graphql) return { ok: false as const, error: tr("Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes."), errors: undefined, message: undefined };

  let r;
  if (intent === "move") {
    const to = fd.get("to");
    if (!isMoveTo(to)) throw new Response("Unknown status.", { status: 400 });
    r = await moveMyProduct(db, graphql, me, id, to);
  } else if (intent === "delete") {
    r = await deleteMyProduct(db, graphql, me, id);
    if (r.ok) throw redirect("/portal/products?done=deleted");
  } else if (intent === "draft" || intent === "submit") {
    let form: unknown = null;
    try { form = JSON.parse(String(fd.get("form") ?? "").slice(0, 3_000_000)); } catch { /* answered by the save */ }
    r = await saveMyProduct(db, graphql, me, { id, version: Number(fd.get("version")), form, intent });
  } else throw new Response("Unknown action.", { status: 400 });

  if (!r.ok && r.notFound) throw notFound();
  return r.ok ? { ok: true as const, message: r.message, error: undefined, errors: undefined } : { ok: false as const, error: r.error, errors: r.errors, message: undefined };
};

const KIND: Record<string, string> = { get new() { return tr("New product"); }, get edit() { return tr("Edit"); }, get resubmission() { return tr("Sent again"); }, get status_request() { return tr("Asked to make Active"); } };
const DECISION: Record<string, string> = { get waiting() { return tr("Waiting for Setu Store"); }, get approved() { return tr("Approved"); }, get disapproved() { return tr("Not approved"); }, get withdrawn() { return tr("Withdrawn"); } };

export default function EditProduct() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  const p = d.p;
  const okMessage = a?.ok ? a.message : d.created && !a ? (p.status === "requires_approval" ? tr("Saved and sent to Setu Store for approval.") : tr("Saved as a draft.")) : null;

  const notice = (
    <>
      {okMessage && <p className="vp-msg vp-msg--ok" role="status">{okMessage}</p>}
      {p.notSaved && <p className="vp-msg vp-msg--todo" role="status">{tr("{notSaved} What you entered is still here: check it and save again.", { notSaved: p.notSaved })}</p>}
      {p.status === "disapproved" && <ReasonNote reason={p.reason} />}
      {d.moves.length > 0 && (
        <Form method="post" className="vp-moves">
          <input type="hidden" name="intent" value="move" />
          <span className="vp-small">{tr("Without changing the product:")}</span>
          {d.moves.map((m) => <button key={m.to} className="vp-btn vp-btn--quiet" type="submit" name="to" value={m.to} disabled={busy}>{m.label}</button>)}
        </Form>
      )}
    </>
  );

  return (
    <>
      {/* A save that worked brings a new version: the form starts again from what the store now holds. */}
      <ProductFormUi key={p.version} mode="edit" initial={p.form} version={p.version} status={p.status} vendorName={d.vendorName} productTypes={p.productTypes} countries={d.countries}
        managed={p.managed} readOnly={d.readOnly} error={a && !a.ok ? a.error : null} errors={a && !a.ok ? a.errors : undefined} notice={notice} />

      {p.history.length > 0 && (
        <section className="vp-panel vp-psec vp-pform-extra" aria-labelledby="sec-history">
          <h2 className="vp-h2" id="sec-history">{tr("Review history")}</h2>
          <ol className="vp-phistory">
            {p.history.map((h) => (
              <li key={h.number}>
                <b>{KIND[h.kind] ?? h.kind}{tr(", sent")}{" "}{day(h.submittedAt)}</b>
                <span className={`vp-phistory-${h.decision}`}>{DECISION[h.decision] ?? h.decision}{h.decidedAt ? " " + tr("on {date}", { date: day(h.decidedAt) }) : ""}</span>
                {h.reason && <p>{h.reason}</p>}
                {h.changed.length > 0 && <p className="vp-small">{tr("Changed:")}{" "}{h.changed.join(", ")}</p>}
              </li>
            ))}
          </ol>
        </section>
      )}

      {!d.readOnly && (
        <section className="vp-panel vp-psec vp-pform-extra" aria-labelledby="sec-delete">
          <h2 className="vp-h2" id="sec-delete">{tr("Delete this product")}</h2>
          <details className="vp-pdelete">
            <summary className="vp-btn vp-btn--quiet vp-btn--danger">{tr("Delete “{title}”", { title: p.title })}</summary>
            <Form method="post">
              <input type="hidden" name="intent" value="delete" />
              <p>
                {p.everApproved
                  ? tr("This product has been on sale, so it is taken off sale and removed from your list. Past orders and reviews keep their links to it. Setu Store can bring it back.")
                  : tr("This product has never been on sale, so it is deleted for good. This cannot be undone.")}
              </p>
              <button className="vp-btn vp-btn--danger vp-btn--quiet" type="submit" disabled={busy}>{tr("Yes, delete it")}</button>
            </Form>
          </details>
        </section>
      )}
    </>
  );
}

export function ErrorBoundary() {
  const e = useRouteError();
  const missing = isRouteErrorResponse(e) && e.status === 404;
  return (
    <>
      <Link className="vp-back" to="/portal/products"><IconBack />{tr("Products")}</Link>
      <section className="vp-panel">
        <div className="vp-empty">
          <p className="vp-h3">{missing ? tr("This product was not found") : tr("This product could not be opened just now")}</p>
          <p>{missing ? tr("It may have been deleted, or the link is not one of your products.") : tr("Setu Store could not read it from the store. Try again in a few minutes.")}</p>
        </div>
      </section>
    </>
  );
}
