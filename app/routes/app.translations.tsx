import { useMemo, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { input, muted, when } from "../lib/admin/ui";
import { clearLeftovers, resetTexts, saveTexts, TEXT_MAX, translationsPage, type SaveResult, type TextRow } from "../lib/i18n/texts.server";

/**
 * Language / Translations: the written text of the Vendor Panel.
 *
 * Every label, heading, button, hint and message of the panel is listed here
 * by section. The team writes its own wording beside any of them; the panel
 * shows it within a few seconds. A text left as it is, or emptied, shows the
 * built-in wording.
 */
type ActionResult = { intent: string } & SaveResult;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  // eslint-disable-next-line no-undef
  const portalShop = (process.env.PORTAL_SHOP ?? "").trim().toLowerCase();
  // ?open=<section> opens that section straight away (a link from elsewhere, or after a reload)
  const open = new URL(request.url).searchParams.get("open");
  return { ...(await translationsPage(db, session.shop)), max: TEXT_MAX, servesPortal: portalShop === session.shop, open };
};

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "save") {
    let texts: unknown;
    try { texts = JSON.parse(String(form.get("texts") ?? "{}")); } catch { texts = null; }
    if (!texts || typeof texts !== "object" || Array.isArray(texts)) return { intent, ok: false, error: "The changes did not arrive whole. Nothing was saved. Try again.", errors: {} };
    return { intent, ...(await saveTexts(db, session.shop, texts as Record<string, unknown>, actor)) };
  }
  if (intent === "reset") {
    const section = String(form.get("section") ?? "");
    return { intent, ...(await resetTexts(db, session.shop, section === "all" ? null : section, actor)) };
  }
  if (intent === "leftovers") return { intent, ...(await clearLeftovers(db, session.shop, actor)) };
  return { intent, ok: false, error: "Unknown action", errors: {} };
};

const VALUE = /\{[A-Za-z][A-Za-z0-9]*\}/g;
const mono = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 } as const;
const fieldStyle = { ...input, width: "100%", boxSizing: "border-box", fontSize: 13, lineHeight: 1.4 } as const;

export default function Translations() {
  const d = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const result = fetcher.data ?? null;

  // What the team has typed and not yet saved, by key.
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<string[]>(d.open && d.sections.some((s) => s.id === d.open) ? [d.open] : []);
  const [q, setQ] = useState("");
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  // A save that worked leaves nothing waiting; one that did not keeps what was typed.
  const [handled, setHandled] = useState<ActionResult | null>(null);
  if (result && result !== handled && fetcher.state === "idle") {
    setHandled(result);
    if (result.ok && result.intent === "save") setEdits({});
    setAsking(null);
  }

  const shown = (t: TextRow) => edits[t.key] ?? t.own ?? t.text;
  const waiting = useMemo(() => d.texts.filter((t) => edits[t.key] !== undefined && edits[t.key].replace(/\s+/g, " ").trim() !== (t.own ?? t.text)), [d.texts, edits]);
  const errors = result && !result.ok ? result.errors : {};

  const needle = q.trim().toLowerCase();
  const filtering = needle.length > 0 || onlyChanged;
  const matches = (t: TextRow) =>
    (!onlyChanged || t.own !== null || edits[t.key] !== undefined) &&
    (!needle || t.text.toLowerCase().includes(needle) || t.key.includes(needle) || (t.own ?? "").toLowerCase().includes(needle) || (edits[t.key] ?? "").toLowerCase().includes(needle));
  const found = filtering ? d.texts.filter(matches) : d.texts;

  const save = () => {
    if (!waiting.length || busy) return;
    fetcher.submit({ intent: "save", texts: JSON.stringify(Object.fromEntries(waiting.map((t) => [t.key, edits[t.key]]))) }, { method: "post" });
  };
  const reset = (section: string) => fetcher.submit({ intent: "reset", section }, { method: "post" });

  return (
    <s-page heading="Language / Translations">
      <s-section heading="The Vendor Panel's written text">
        <s-paragraph>
          Every label, heading, button, hint and message of the Vendor Panel is listed below, by the part of the panel it
          belongs to. Change the wording in a box and save: sellers see it within a few seconds. A box you leave as it is,
          or empty, shows the built-in wording.
        </s-paragraph>
        <s-paragraph>
          <span style={muted}>
            Words in curly brackets, like <span style={mono}>{"{count}"}</span>, are filled in by the panel (a number, a name, a date).
            Keep them in your wording, spelled the same. Some sentences come in pieces because part of them is a link, a number
            or bold text; the pieces are listed one after the other. Product names, seller names, order details and the sign-in
            page texts under Settings are not part of this list.
          </span>
        </s-paragraph>
        <s-paragraph>
          {d.texts.length.toLocaleString("en-IN")} texts, {d.changed === 0 ? "none changed yet" : `${d.changed.toLocaleString("en-IN")} with your own wording`}
          {d.updatedAt ? `. Last change ${when(d.updatedAt)}${d.updatedBy ? ` by ${d.updatedBy}` : ""}.` : "."}
        </s-paragraph>
        {!d.servesPortal && (
          <s-banner tone="warning">The Vendor Panel on this server shows another store, so wording saved here is kept for this store but not shown by that panel.</s-banner>
        )}
        {result && !result.ok && <s-banner tone="critical">{result.error}</s-banner>}
        {result?.ok && <s-banner tone="success">{result.message}</s-banner>}

        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
          <label htmlFor="text-search" style={{ fontSize: 13 }}>Find a text</label>
          <input id="text-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="A word from the panel, or a key" style={{ ...input, flex: "1 1 260px", maxWidth: 420, fontSize: 13 }} />
          <label style={{ fontSize: 13, display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> Only texts with my own wording
          </label>
          {filtering && <span style={{ ...muted, fontSize: 13 }} role="status">{found.length === 0 ? "No text matches." : `${found.length.toLocaleString("en-IN")} ${found.length === 1 ? "text" : "texts"} found.`}</span>}
        </div>
      </s-section>

      <div style={{ position: "sticky", top: 0, zIndex: 5, background: "#f1f1f1", padding: "10px 0", display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <s-button variant="primary" onClick={save} {...(busy ? { loading: true } : {})} {...(waiting.length === 0 ? { disabled: true } : {})}>
          {waiting.length === 0 ? "Save" : `Save ${waiting.length} ${waiting.length === 1 ? "change" : "changes"}`}
        </s-button>
        {waiting.length > 0 && <s-button onClick={() => setEdits({})} {...(busy ? { disabled: true } : {})}>Discard</s-button>}
        <span style={{ ...muted, fontSize: 13 }} role="status">
          {waiting.length === 0 ? "No unsaved changes." : `${waiting.length} unsaved ${waiting.length === 1 ? "change" : "changes"}.`}
        </span>
      </div>

      {d.sections.map((s) => {
        const mine = found.filter((t) => t.section === s.id);
        if (filtering && mine.length === 0) return null;
        const isOpen = filtering || open.includes(s.id);
        const unsaved = waiting.filter((t) => t.section === s.id).length;
        const wrong = mine.filter((t) => errors[t.key]).length;
        return (
          <s-section key={s.id}>
            <details open={isOpen} onToggle={(e) => { const now = (e.currentTarget as HTMLDetailsElement).open; if (!filtering) setOpen((o) => (now ? [...new Set([...o, s.id])] : o.filter((x) => x !== s.id))); }}>
              <summary style={{ cursor: "pointer", display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
                <span aria-hidden="true" style={{ ...muted, width: 12, display: "inline-block" }}>{isOpen ? "▾" : "▸"}</span>
                <span style={{ fontWeight: 650, fontSize: 14 }}>{s.title}</span>
                <span style={{ ...muted, fontSize: 13 }}>
                  {filtering ? `${mine.length} of ${s.total}` : s.total} {s.total === 1 ? "text" : "texts"}
                  {s.changed ? ` · ${s.changed} with your own wording` : ""}
                  {unsaved ? ` · ${unsaved} unsaved` : ""}
                  {wrong ? ` · ${wrong} to check` : ""}
                </span>
              </summary>
              {isOpen && (
                <div style={{ marginTop: 10 }}>
                  <p style={{ ...muted, fontSize: 13, margin: "0 0 10px" }}>{s.about}</p>
                  <SectionRows rows={mine} shown={shown} edits={edits} errors={errors} max={d.max}
                    onChange={(key, value) => setEdits((e) => ({ ...e, [key]: value }))}
                    onBuiltIn={(t) => setEdits((e) => ({ ...e, [t.key]: t.text }))} />
                  {s.changed > 0 && !filtering && (
                    <div style={{ marginTop: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                      {asking === s.id ? (
                        <>
                          <span style={{ fontSize: 13 }}>Put all {s.changed} changed {s.changed === 1 ? "text" : "texts"} of {s.title} back to the built-in wording?</span>
                          <s-button tone="critical" onClick={() => reset(s.id)} {...(busy ? { loading: true } : {})}>Yes, use the built-in wording</s-button>
                          <s-button onClick={() => setAsking(null)}>Keep my wording</s-button>
                        </>
                      ) : (
                        <s-button onClick={() => setAsking(s.id)}>Use the built-in wording for this section</s-button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </details>
          </s-section>
        );
      })}

      {d.leftovers.length > 0 && (
        <s-section heading="Wording that is no longer used">
          <s-paragraph>
            These were written for texts the Vendor Panel no longer has, usually because the built-in text was reworded in an
            update. They are not shown anywhere. Copy what you still need into the new text above, then remove them.
          </s-paragraph>
          <ul style={{ fontSize: 13, paddingLeft: 18 }}>
            {d.leftovers.map((l) => (
              <li key={l.id} style={{ marginBottom: 6 }}><span style={muted}>Was for:</span> {l.source}<br /><span style={muted}>Your wording:</span> {l.value}</li>
            ))}
          </ul>
          <s-button onClick={() => fetcher.submit({ intent: "leftovers" }, { method: "post" })} {...(busy ? { loading: true } : {})}>Remove them</s-button>
        </s-section>
      )}
    </s-page>
  );
}

function SectionRows({ rows, shown, edits, errors, max, onChange, onBuiltIn }: {
  rows: TextRow[]; shown: (t: TextRow) => string; edits: Record<string, string>; errors: Record<string, string>; max: number;
  onChange: (key: string, value: string) => void; onBuiltIn: (t: TextRow) => void;
}) {
  return (
    <div>
      {rows.map((t, i) => {
        const heading = i === 0 || rows[i - 1].group !== t.group ? t.group : null;
        const value = shown(t);
        const differs = value.replace(/\s+/g, " ").trim() !== t.text && value.trim() !== "";
        const unsaved = edits[t.key] !== undefined && edits[t.key].replace(/\s+/g, " ").trim() !== (t.own ?? t.text);
        const values = t.text.match(VALUE);
        const long = Math.max(t.text.length, value.length) > 70;
        const id = `text-${t.key}`;
        return (
          <div key={t.key}>
            {heading && <h3 style={{ fontSize: 13, fontWeight: 650, margin: "16px 0 6px", paddingBottom: 4, borderBottom: "1px solid #e3e3e3" }}>{heading}</h3>}
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1.6fr)", gap: 12, padding: "8px 0", borderBottom: "1px solid #f1f1f1", alignItems: "start" }}>
              <label htmlFor={id} style={{ minWidth: 0 }}>
                <span style={{ ...mono, color: "#616161", overflowWrap: "anywhere", display: "block" }}>{t.key}</span>
                {values && <span style={{ ...muted, fontSize: 12, display: "block", marginTop: 2 }}>Keep {[...new Set(values)].join(", ")}</span>}
                {unsaved && <span style={{ fontSize: 12, color: "#8a6116", display: "block", marginTop: 2 }}>Not saved yet</span>}
              </label>
              <div style={{ minWidth: 0 }}>
                {long ? (
                  <textarea id={id} value={value} maxLength={max} rows={Math.min(8, Math.max(2, Math.ceil(Math.max(t.text.length, value.length) / 70)))}
                    onChange={(e) => onChange(t.key, e.target.value)} aria-invalid={errors[t.key] ? true : undefined} aria-describedby={errors[t.key] ? `${id}-error` : undefined}
                    style={{ ...fieldStyle, resize: "vertical", borderColor: errors[t.key] ? "#c5280c" : "#ccc" }} />
                ) : (
                  <input id={id} type="text" value={value} maxLength={max} onChange={(e) => onChange(t.key, e.target.value)}
                    aria-invalid={errors[t.key] ? true : undefined} aria-describedby={errors[t.key] ? `${id}-error` : undefined}
                    style={{ ...fieldStyle, borderColor: errors[t.key] ? "#c5280c" : "#ccc" }} />
                )}
                {errors[t.key] && <p id={`${id}-error`} style={{ color: "#c5280c", fontSize: 12, margin: "4px 0 0" }}>{errors[t.key]}</p>}
                {differs && (
                  <p style={{ ...muted, fontSize: 12, margin: "4px 0 0", overflowWrap: "anywhere" }}>
                    Built-in: {t.text}{" "}
                    <button type="button" onClick={() => onBuiltIn(t)} style={{ border: 0, background: "none", padding: 0, color: "#005bd3", cursor: "pointer", font: "inherit", textDecoration: "underline" }}>Use the built-in wording</button>
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
