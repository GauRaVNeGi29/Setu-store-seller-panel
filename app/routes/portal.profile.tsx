import type { ReactNode } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import {
  canEdit, canManagePeople, changeRequestState, requestBusinessChange, updateBrand, updateSellerDetails, vendorDetails, withdrawBusinessChange,
} from "../lib/vendors/team.server";
import { MAX_REQUEST_BYTES } from "../lib/files/files.server";
import { updateStoreListing } from "../lib/storefront/update.server";
import { FILE_RULES } from "../lib/files/rules";
import { BUSINESS_FIELDS, BUSINESS_FILES, FIELD_LABEL, SHORT_DESCRIPTION_MAX, fileInputName, withPhone, type BusinessField } from "../lib/vendors/fields";
import { inr } from "../lib/portal/format";
import { BrandValuesField, DayRangeField, Field, FileField, FileLink, type PortalFile } from "../lib/portal/ui";
import { daysText, rangeOf } from "../lib/vendors/shipping";
import { BRAND_VALUES_MAX } from "../lib/vendors/values";
import { tr } from "../lib/i18n/t";

/**
 * My brand, in three parts:
 *  - Seller details: the signed-in person's own name and phone (saved at once); email fixed; password by email link.
 *  - Business details: company name, address, GST / IEC / AD code documents. Sent to the Setu Store team;
 *    the current details stay until they approve.
 *  - Brand details: short description, brand values, description, minimum order value, processing time, logo, banner. Saved at once.
 * Business and brand need an owner or "view and edit" staff. Editing opens with ?edit=…, so it works without JavaScript.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const [details, change, person] = await Promise.all([
    vendorDetails(db, me.shop, me.vendor.id),
    changeRequestState(db, me.shop, me.vendor.id),
    db.vendorUser.findUnique({ where: { id: me.user.id }, select: { name: true, email: true, phone: true } }),
  ]);
  if (!details || !person) throw new Response("Not found", { status: 404 });
  const url = new URL(request.url);
  const editable = canEdit(me);
  const want = url.searchParams.get("edit");
  const edit = (want === "seller" && !me.teamViewer) || (editable && (want === "business" || want === "brand")) ? want : null;
  return {
    details: { ...details, missing: withPhone(details.missing, me.teamViewer ? "-" : person.phone) }, change, editable, edit, saved: url.searchParams.get("saved"), teamView: !!me.teamViewer, manageTeam: canManagePeople(me),
    me: { ...person, role: me.user.role, access: me.user.access },
  };
};

type ActionResult = { ok: false; intent: string; error: string; errors?: Record<string, string>; values?: Record<string, string> };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const me = await requireVendor(request);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
    return { ok: false, intent: "", error: tr("Those files are too large together – keep the total under {max} MB.", { max: MAX_REQUEST_BYTES / 1024 / 1024 }) };
  }
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  // Only text goes back to the page (a file can't be put back into a file picker).
  const values = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string")) as Record<string, string>;
  const run = {
    seller: () => updateSellerDetails(db, me, form),
    brand: () => updateBrand(db, me, form),
    business: () => requestBusinessChange(db, me, form),
    withdraw: () => withdrawBusinessChange(db, me),
  }[intent];
  if (!run) return { ok: false, intent, error: "Unknown action" };
  const r = await run();
  // Brand details are public: copy them to the store listing. A failure here is recorded for the team; the save stands.
  if (r.ok && intent === "brand") await updateStoreListing(db, me.shop, me.vendor.id, { alert: true });
  if (r.ok) throw redirect(`/portal/profile?saved=${intent === "withdraw" ? "withdrawn" : intent}`);
  return { ok: false, intent, error: r.error, errors: r.errors, values };
};

export const meta: MetaFunction = () => [{ title: tr("My brand · Setu Store vendor portal") }];

const SAVED: Record<string, string> = {
  get seller() { return tr("Your details are saved."); },
  get brand() { return tr("Brand details saved."); },
  get business() { return tr("Sent to the Setu Store team. Your current details stay in place until they approve the change."); },
  get withdrawn() { return tr("Change request withdrawn. Your details are as before."); },
};

type Row = [string, ReactNode, boolean?];
function Rows({ rows }: { rows: Row[] }) {
  return (
    <dl className="vp-dl">
      {rows.map(([k, v, required]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v || <span className={required ? "vp-none vp-none--required" : "vp-none"}>{required ? tr("Required – not added yet") : tr("Not added yet")}</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

const when = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
const address = (d: { addressLine: string | null; city: string | null; state: string | null; postalCode: string | null }) =>
  d.addressLine || d.city ? [d.addressLine, [d.city, d.state].filter(Boolean).join(", "), d.postalCode].filter(Boolean).join("\n") : null;

function SectionHead({ id, title, note, action }: { id: string; title: string; note: string; action?: ReactNode }) {
  return (
    <div className="vp-panel-head">
      <div>
        <h2 className="vp-h2" id={id}>{title}</h2>
        <p className="vp-small vp-panel-note">{note}</p>
      </div>
      {action}
    </div>
  );
}

const DOCS = [
  { field: "gstFileId", kind: "gst", current: "gstFile" },
  { field: "iecFileId", kind: "iec", current: "iecFile" },
  { field: "adCodeFileId", kind: "ad_code", current: "adCodeFile" },
] as const;

export default function Profile() {
  const { details: d, change, editable, edit, saved, me, teamView, manageTeam } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  const failed = data && !data.ok ? data : null;
  const editing = edit ?? (failed?.intent || null);
  const err = failed?.errors ?? {};
  const back = failed?.values;
  const pending = change.pending;
  const files = change.files as Record<string, NonNullable<PortalFile>>;
  const val = (k: string, fallback: string | null | undefined) => back?.[k] ?? fallback ?? "";
  // When a business request is waiting, editing starts from the requested values.
  const requested = (f: BusinessField, now: string | null) => val(f, pending?.changes[f] ? pending.changes[f]!.to : now);
  const busyFor = (intent: string) => busy && nav.formData?.get("intent") === intent;
  const processing = rangeOf(d.processingDaysMin, d.processingDaysMax);
  const isFile = (f: BusinessField) => (BUSINESS_FILES as readonly string[]).includes(f);
  const cell = (f: BusinessField, v: string | null) =>
    isFile(f) ? (v && files[v] ? <FileLink file={files[v]} /> : "–") : v || "–";

  return (
    <>
      <div className="vp-pagehead">
        <div>
          <h1 className="vp-h1">{d.displayName}</h1>
          <p className="vp-lead">
            {teamView
              ? tr("The vendor's seller, business and brand details, as they see them.")
              : editable
              ? tr("Your seller, business and brand details. Business details are checked by the Setu Store team before they change.")
              : tr("You have view-only access to the business and brand details. Ask your account owner if something needs changing.")}
          </p>
        </div>
        {manageTeam && <Link className="vp-btn vp-btn--quiet vp-teamlink" to="/portal/team">{tr("Manage your team")}</Link>}
      </div>

      {saved && SAVED[saved] && <p className="vp-msg vp-msg--ok" role="status">{SAVED[saved]}</p>}
      {failed && !failed.errors && <p className="vp-msg vp-msg--error" role="alert">{failed.error}</p>}
      {d.missing.length > 0 && (
        <p className="vp-msg vp-msg--todo" role="status">
          {tr("To complete your profile, add your")}{" "}{d.missing.join(", ").replace(/, ([^,]*)$/, " and $1")}.
          {pending && (" " + tr("(Details waiting for approval count once they're approved.)"))}
        </p>
      )}

      {/* ---------------- 1. Seller details ---------------- */}
      <section className="vp-panel" aria-labelledby="s1">
        <SectionHead id="s1" title={tr("Seller details")} note={tr("Your own details. Everyone on your team has their own.")}
          action={editing !== "seller" && !teamView && <Link className="vp-btn vp-btn--quiet" to="?edit=seller">{tr("Edit")}</Link>} />
        {editing === "seller" ? (
          <Form method="post" className="vp-panel-body vp-form">
            <input type="hidden" name="intent" value="seller" />
            <Field name="name" label={tr("Seller name")} required autoComplete="name" defaultValue={val("name", me.name)} error={err.name}
              hint={tr("Your own name, as the person who runs this account.")} />
            <div className="vp-field">
              <span className="vp-label">{tr("Email")}</span>
              <p className="vp-readonly">{me.email}<span className="vp-small">{" "}{tr("· can't be changed")}</span></p>
            </div>
            <Field name="phone" label={tr("Phone")} type="tel" required inputMode="tel" autoComplete="tel" defaultValue={val("phone", me.phone)} error={err.phone}
              hint={tr("Add the country code if you're outside India, e.g. +91 98765 43210.")} />
            <div className="vp-form-actions">
              <button className="vp-btn" type="submit" disabled={busy}>{busyFor("seller") ? tr("Saving…") : tr("Save")}</button>
              <Link className="vp-btn vp-btn--quiet" to="/portal/profile">{tr("Cancel")}</Link>
            </div>
          </Form>
        ) : (
          <Rows rows={[
            [tr("Seller name"), me.name, true],
            [tr("Email"), me.email],
            [tr("Phone"), me.phone, true],
            [tr("Password"), <span key="pw" className="vp-pwrow">••••••••••{!teamView && <Link to="/portal/forgot">{tr("Change password")}</Link>}</span>],
            [tr("Role"), me.role === "owner" ? tr("Owner – full access") : me.access === "edit" ? tr("Staff – view and edit") : tr("Staff – view only")],
          ]} />
        )}
      </section>

      {/* ---------------- 2. Business details ---------------- */}
      <section className="vp-panel" aria-labelledby="s2">
        <SectionHead id="s2" title={tr("Business details")} note={tr("Changes need approval from the Setu Store team.")}
          action={editable && editing !== "business" && (
            <Link className="vp-btn vp-btn--quiet" to="?edit=business">{pending ? tr("Edit request") : d.companyName ? tr("Request a change") : tr("Add details")}</Link>
          )} />

        {pending && editing !== "business" && (
          <div className="vp-change" role="status">
            <p className="vp-change-title">
              <span className="vp-badge vp-badge--pending">{tr("Waiting for approval")}</span>
              {tr("Sent")}{" "}{when(pending.createdAt)}{pending.by ? " " + tr("by {person}", { person: pending.by }) : ""}
            </p>
            <table className="vp-change-table">
              <thead><tr><th>{tr("Detail")}</th><th>{tr("Now")}</th><th>{tr("Requested")}</th></tr></thead>
              <tbody>
                {BUSINESS_FIELDS.filter((f) => pending.changes[f]).map((f) => (
                  <tr key={f}>
                    <th scope="row">{FIELD_LABEL[f]}</th>
                    <td>{cell(f, pending.changes[f]!.from)}</td>
                    <td><b>{cell(f, pending.changes[f]!.to)}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {editable && (
              <Form method="post">
                <input type="hidden" name="intent" value="withdraw" />
                <button className="vp-btn vp-btn--text" type="submit" disabled={busy}>{tr("Withdraw request")}</button>
              </Form>
            )}
          </div>
        )}
        {!pending && change.last?.status === "rejected" && editing !== "business" && (
          <div className="vp-change vp-change--declined" role="status">
            <p className="vp-change-title">
              <span className="vp-badge vp-badge--declined">{tr("Not approved")}</span>
              {tr("Your change from")}{" "}{when(change.last.createdAt)}{" "}{tr("wasn't approved")}{change.last.note ? ":" : "."}
            </p>
            {change.last.note && <p className="vp-change-note">{change.last.note}</p>}
          </div>
        )}

        {editing === "business" ? (
          <Form method="post" encType="multipart/form-data" className="vp-panel-body vp-form">
            <input type="hidden" name="intent" value="business" />
            <p className="vp-small" style={{ marginTop: 0 }}>
              {tr("Your current details stay in place until the Setu Store team approves.")}
              {pending ? (" " + tr("Sending this replaces your earlier request; files you sent with it are kept unless you choose new ones.")) : ""}
            </p>
            <Field name="displayName" label={tr("Brand name")} required maxLength={120} defaultValue={requested("displayName", d.displayName)}
              error={err.displayName} hint={tr("The name customers see on Setu Store.")} />
            <Field name="companyName" label={tr("Company name")} required autoComplete="organization" defaultValue={requested("companyName", d.companyName)}
              error={err.companyName} hint={tr("Your registered company name, as on your GST certificate. It can be the same as your brand name.")} />
            <fieldset className="vp-group">
              <legend>{tr("Address")}</legend>
              <Field name="addressLine" label={tr("Street address")} required autoComplete="street-address" defaultValue={requested("addressLine", d.addressLine)} error={err.addressLine} />
              <div className="vp-row3">
                <Field name="city" label={tr("City")} required autoComplete="address-level2" defaultValue={requested("city", d.city)} error={err.city} />
                <Field name="state" label={tr("State")} required autoComplete="address-level1" defaultValue={requested("state", d.state)} error={err.state} />
                <Field name="postalCode" label={tr("PIN code")} required inputMode="numeric" autoComplete="postal-code" maxLength={6}
                  defaultValue={requested("postalCode", d.postalCode)} error={err.postalCode} />
              </div>
            </fieldset>
            {DOCS.map(({ field, kind, current }) => {
              const rule = FILE_RULES[kind];
              const waiting = pending?.changes[field]?.to;
              return (
                <FileField key={field} name={fileInputName(field)} label={rule.label} accept={rule.accept} hint={rule.hint}
                  current={(waiting && files[waiting]) || d[current]} error={err[fileInputName(field)]} />
              );
            })}
            <div className="vp-form-actions">
              <button className="vp-btn" type="submit" disabled={busy}>{busyFor("business") ? tr("Sending…") : tr("Send for approval")}</button>
              <Link className="vp-btn vp-btn--quiet" to="/portal/profile">{tr("Cancel")}</Link>
            </div>
          </Form>
        ) : (
          <Rows rows={[
            [tr("Brand name"), d.displayName, true],
            [tr("Company name"), d.companyName, true],
            [tr("Address"), address(d), true],
            [tr("GST certificate"), d.gstFile && <FileLink file={d.gstFile} />],
            [tr("IEC certificate"), d.iecFile && <FileLink file={d.iecFile} />],
            [tr("AD code letter"), d.adCodeFile && <FileLink file={d.adCodeFile} />],
          ]} />
        )}
      </section>

      {/* ---------------- 3. Brand details ---------------- */}
      <section className="vp-panel" aria-labelledby="s3">
        <SectionHead id="s3" title={tr("Brand details")} note={tr("How retailers see your brand on Setu Store. Changes show straight away.")}
          action={editable && editing !== "brand" && <Link className="vp-btn vp-btn--quiet" to="?edit=brand">{tr("Edit")}</Link>} />
        {editing === "brand" ? (
          <Form method="post" encType="multipart/form-data" className="vp-panel-body vp-form">
            <input type="hidden" name="intent" value="brand" />
            <Field name="shortDescription" label={tr("Short description")} maxLength={SHORT_DESCRIPTION_MAX} defaultValue={val("shortDescription", d.shortDescription)}
              error={err.shortDescription} hint={tr("One line about your brand. Product pages show it in the \"about the seller\" part when you have no full description. Up to {max} characters.", { max: SHORT_DESCRIPTION_MAX })} />
            <BrandValuesField name="brandValues" label={tr("Brand values")} value={val("brandValues", d.brandValues.join(", "))} error={err.brandValues}
              hint={tr("Up to {max} short tags that say what your brand stands for, shown under your name on your seller page. Tap to choose, or type your own, separated by commas.", { max: BRAND_VALUES_MAX })} />
            <Field name="description" label={tr("Description")} multiline defaultValue={val("description", d.description)} error={err.description}
              hint={tr("A few sentences: what you make, how, and what makes it yours. Shown under Brand details on your product pages.")} />
            <Field name="minimumOrderValue" label={tr("Minimum order value (₹)")} required inputMode="decimal" defaultValue={val("minimumOrderValue", d.minimumOrderValue)}
              error={err.minimumOrderValue} hint={tr("The smallest order a retailer can place with you, in rupees. Shown as “Min” beside your name and applied in the cart.")} />
            <DayRangeField name="processingDays" label={tr("Processing time")} required
              min={val("processingDaysMin", d.processingDaysMin?.toString())} max={val("processingDaysMax", d.processingDaysMax?.toString())}
              error={err.processingDays} hint={tr("How many days you need to make or ready an order before it ships, as a range, e.g. 10 to 15. Your seller page uses it, with the delivery time, to show buyers the dates their order will arrive.")} />
            <Field name="myshopifyDomain" label={tr("Your Shopify store (if you have one)")} defaultValue={val("myshopifyDomain", d.myshopifyDomain)}
              error={err.myshopifyDomain} placeholder="your-store.myshopify.com"
              hint={tr("Your own store's .myshopify.com address — it's in your Shopify admin under Settings → Domains. Setu Store uses it to keep your stock here in step with your store, so you never update quantities twice. Never shown to buyers.")} />
            <FileField name="logoFile" label={tr("Brand logo")} current={d.logoFile} accept={FILE_RULES.logo.accept} hint={FILE_RULES.logo.hint}
              error={err.logoFile} removable image />
            <FileField name="bannerFile" label={tr("Brand banner")} current={d.bannerFile} accept={FILE_RULES.banner.accept} hint={FILE_RULES.banner.hint}
              error={err.bannerFile} removable image />
            <div className="vp-form-actions">
              <button className="vp-btn" type="submit" disabled={busy}>{busyFor("brand") ? tr("Saving…") : tr("Save brand details")}</button>
              <Link className="vp-btn vp-btn--quiet" to="/portal/profile">{tr("Cancel")}</Link>
            </div>
          </Form>
        ) : (
          <>
            {(d.bannerFile || d.logoFile) && (
              <div className="vp-brandpreview">
                {d.bannerFile
                  ? <img className="vp-brandpreview-banner" src={`/portal/files/${d.bannerFile.id}`} alt={tr("{displayName} banner", { displayName: d.displayName })} />
                  : <div className="vp-brandpreview-banner vp-brandpreview-banner--empty" />}
                {d.logoFile && <img className="vp-brandpreview-logo" src={`/portal/files/${d.logoFile.id}`} alt={tr("{displayName} logo", { displayName: d.displayName })} />}
              </div>
            )}
            <Rows rows={[
              [tr("Short description"), d.shortDescription],
              [tr("Brand values"), d.brandValues.length > 0 && <ul className="vp-taglist">{d.brandValues.map((v) => <li key={v}>{v}</li>)}</ul>],
              [tr("Description"), d.description],
              [tr("Minimum order value"), d.minimumOrderValue ? inr(d.minimumOrderValue) : null, true],
              [tr("Processing time"), processing ? daysText(processing) : null, true],
              [tr("Your Shopify store"), d.myshopifyDomain],
              [tr("Brand logo"), d.logoFile && <FileLink file={d.logoFile} />],
              [tr("Brand banner"), d.bannerFile && <FileLink file={d.bannerFile} />],
            ]} />
          </>
        )}
      </section>
    </>
  );
}
