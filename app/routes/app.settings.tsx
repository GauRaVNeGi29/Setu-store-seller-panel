import { useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { saveProductTypes } from "../lib/products/team.server";
import { productTypesOf } from "../lib/products/vendor.server";
import { cell, headRow, input, muted, plural, table, Tabs, when } from "../lib/admin/ui";
import { cleanColor, DEFAULT_LOOK, LOOK_LIMITS, shades, type Look } from "../lib/settings/look";
import { lookSettings, saveLook } from "../lib/settings/look.server";
import { parseTerms, TERMS_BODY_MAX, TERMS_DEFAULT_TITLE, TERMS_STARTER, TERMS_TITLE_MAX, termsDate, type TermsBlock } from "../lib/terms/format";
import { publishTerms, saveTermsDraft, termsOverview, termsVersionText } from "../lib/terms/terms.server";
import { captchaSettings, saveCaptcha, type CaptchaSettings } from "../lib/portal/captcha.server";

/**
 * Settings: the things the team sets once and changes now and then.
 *  - Sign-in pages: the colour and the words on the portal's sign-in,
 *    registration and password pages, with a preview.
 *  - Seller terms: write, publish and keep track of the Seller Terms and
 *    Conditions, and of who has accepted them.
 *  - Other settings: where the settings that live on other pages are.
 */
const VIEWS = ["pages", "terms", "products", "other"] as const;
type View = (typeof VIEWS)[number];
type ActionResult = { intent: string } & ({ ok: true; message: string } | { ok: false; error: string; errors?: Record<string, string> });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const q = new URL(request.url).searchParams;
  const view: View = (VIEWS as readonly string[]).includes(q.get("view") ?? "") ? (q.get("view") as View) : "pages";
  const [pages, terms, reading, captcha, productTypes] = await Promise.all([
    view === "pages" ? lookSettings(db, session.shop) : Promise.resolve(null),
    termsOverview(db, session.shop),
    view === "terms" && q.get("read") ? termsVersionText(db, session.shop, Number(q.get("read"))) : Promise.resolve(null),
    view === "pages" ? captchaSettings(db, session.shop) : Promise.resolve(null),
    view === "products" ? productTypesOf(db, session.shop) : Promise.resolve(null),
  ]);
  return { view, pages, terms, reading, captcha, productTypes };
};

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const { session } = await authenticate.admin(request);
  const actor = `admin:${session.onlineAccessInfo?.associated_user?.email ?? "staff"}`;
  const form = await request.formData();
  const f = (k: string) => String(form.get(k) ?? "");
  const intent = f("intent");
  if (intent === "pages_save") {
    return {
      intent,
      ...(await saveLook(db, session.shop, {
        brandColor: f("brandColor"), portalLabel: f("portalLabel"), panelHeading: f("panelHeading"), panelFoot: f("panelFoot"),
        panelPoints: form.getAll("panelPoint").map(String),
        signInTitle: f("signInTitle"), signInLead: f("signInLead"), signUpTitle: f("signUpTitle"), signUpLead: f("signUpLead"), helpText: f("helpText"),
      }, actor)),
    };
  }
  if (intent === "pages_reset") {
    const r = await saveLook(db, session.shop, {}, actor);
    return { intent, ...(r.ok ? { ok: true, message: "The sign-in pages are back to the built-in look." } : r) };
  }
  if (intent === "captcha_save") {
    return { intent, ...(await saveCaptcha(db, session.shop, { siteKey: f("siteKey"), secret: f("secret"), version: f("version"), remove: f("remove") === "on" }, actor)) };
  }
  if (intent === "product_types_save") return { intent, ...(await saveProductTypes(db, session.shop, f("types"), actor)) };
  if (intent === "terms_draft") return { intent, ...(await saveTermsDraft(db, session.shop, f("title"), f("body"), actor)) };
  if (intent === "terms_publish") {
    if (f("sure") !== "on") return { intent, ok: false, error: "Tick the box to confirm, then publish." };
    return { intent, ...(await publishTerms(db, session.shop, f("title"), f("body"), f("mustAccept") === "on", actor)) };
  }
  return { intent, ok: false, error: "Unknown action" };
};

export default function Settings() {
  const { view, pages, terms, reading, captcha, productTypes } = useLoaderData<typeof loader>();
  return (
    <s-page heading="Settings">
      <Tabs label="Settings" current={view} tabs={[
        { id: "pages", label: "Sign-in pages", to: "/app/settings" },
        { id: "terms", label: "Seller terms", to: "/app/settings?view=terms" },
        { id: "products", label: "Products", to: "/app/settings?view=products" },
        { id: "other", label: "Other settings", to: "/app/settings?view=other" },
      ]} />
      {view === "pages" && pages && <SignInPages key={pages.updatedAt ?? "new"} s={pages} />}
      {view === "pages" && captcha && <Captcha key={`${captcha.siteKey ?? ""}:${captcha.secretHint ?? ""}`} c={captcha} />}
      {view === "terms" && <SellerTerms key={`${terms.current?.version ?? 0}:${terms.draft.savedAt ?? ""}`} t={terms} reading={reading} />}
      {view === "products" && productTypes && <ProductTypes key={productTypes.join("|")} types={productTypes} />}
      {view === "other" && <Other />}
    </s-page>
  );
}

// ---------------------------------------------------------------------------
// Products: the list of product types vendors choose from
// ---------------------------------------------------------------------------

function ProductTypes({ types }: { types: string[] }) {
  const fetcher = useFetcher<typeof action>();
  const result = fetcher.data && fetcher.data.intent === "product_types_save" ? fetcher.data : null;
  return (
    <s-section heading="Product types">
      <s-paragraph>
        The product types a vendor can choose in the product form, one per line. With an empty list, vendors type the
        product type themselves. A product keeps the type it already has, even if that type is not in the list.
        {types.length ? ` The list has ${types.length} ${types.length === 1 ? "type" : "types"}.` : " The list is empty."}
      </s-paragraph>
      {result && !result.ok && <s-banner tone="critical">{result.error}</s-banner>}
      {result?.ok && <s-banner tone="success">{result.message}</s-banner>}
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="product_types_save" />
        <label htmlFor="product-types" style={{ display: "block", fontSize: 13, margin: "0 0 4px" }}>Product types</label>
        <textarea id="product-types" name="types" defaultValue={types.join("\n")} rows={Math.min(24, Math.max(8, types.length + 2))}
          placeholder={"Pillar Candle\nDiya\nCushion Cover"} style={{ width: "100%", maxWidth: 480, padding: 8, border: "1px solid #ccc", borderRadius: 6, font: "inherit", fontSize: 13 }} />
        <div style={{ marginTop: 10 }}><s-button type="submit" variant="primary" {...(fetcher.state !== "idle" ? { loading: true } : {})}>Save the list</s-button></div>
      </fetcher.Form>
    </s-section>
  );
}

// ---------------------------------------------------------------------------
// Sign-in pages
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// reCAPTCHA (v3) on the sign-in and registration pages
// ---------------------------------------------------------------------------

function Captcha({ c }: { c: CaptchaSettings }) {
  const fetcher = useFetcher<typeof action>();
  const result = fetcher.data && fetcher.data.intent === "captcha_save" ? fetcher.data : null;
  const busy = fetcher.state !== "idle";
  return (
    <s-section heading="reCAPTCHA">
      <s-paragraph>
        Protects the portal&apos;s sign-in and registration from bots. Create a key pair at google.com/recaptcha
        <b> for the version you choose here</b> &mdash; v2 is the visible &ldquo;I&apos;m not a robot&rdquo; box, v3 is
        invisible scoring; their keys are not interchangeable. Add the portal&apos;s domain to the key, save both keys,
        and it&apos;s on. Clear it any time &mdash; the pages work either way.{" "}
        {c.enabled ? `It is ON (${c.version}).` : "It is currently OFF."}
        {c.secretUnreadable && " The saved secret can't be read any more (the server's secret changed) — save the keys again."}
      </s-paragraph>
      {result && !result.ok && <s-banner tone="critical">{result.error}</s-banner>}
      {result?.ok && <s-banner tone="success">{result.message}</s-banner>}
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="captcha_save" />
        <div style={{ display: "flex", gap: 16, marginBottom: 10, fontSize: 13 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="radio" name="version" value="v2" defaultChecked={c.version === "v2"} /> v2 &mdash; &ldquo;I&apos;m not a robot&rdquo; box
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="radio" name="version" value="v3" defaultChecked={c.version === "v3"} /> v3 &mdash; invisible
          </label>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "end" }}>
          <label style={{ fontSize: 13 }}>Site key<br />
            <input name="siteKey" defaultValue={c.siteKey ?? ""} autoComplete="off" style={{ ...input, minWidth: 320 }} />
          </label>
          <label style={{ fontSize: 13 }}>Secret key{c.secretHint ? ` (saved, ends …${c.secretHint})` : ""}<br />
            <input name="secret" type="password" autoComplete="off" placeholder={c.secretHint ? "Leave empty to keep the saved one" : ""} style={{ ...input, minWidth: 320 }} />
          </label>
          <s-button type="submit" {...(busy ? { loading: true } : {})}>Save</s-button>
          {c.enabled && (
            <label style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6 }}>
              <input type="checkbox" name="remove" /> switch off and forget the keys
            </label>
          )}
        </div>
      </fetcher.Form>
      <s-paragraph>
        The secret is stored encrypted and never shown again. A refused attempt is asked to try again (with v3,
        Google scores below <b>0.5</b> are refused); if Google itself can&apos;t be reached, sellers are let through
        rather than locked out.
      </s-paragraph>
    </s-section>
  );
}

const label = { display: "grid", gap: 4, fontSize: 13 } as const;
const help = { fontSize: 12, color: "#616161" } as const;
const problem = { fontSize: 12, color: "#8e1f0b" } as const;
const group = { border: 0, padding: 0, margin: 0, display: "grid", gap: 12 } as const;
const legend = { fontWeight: 600, fontSize: 14, padding: 0, marginBottom: 8 } as const;

function SignInPages({ s }: { s: NonNullable<Awaited<ReturnType<typeof lookSettings>>> }) {
  const fetcher = useFetcher<typeof action>();
  const [look, setLook] = useState<Look>(s.look);
  const [show, setShow] = useState<"in" | "up">("in");
  const result = fetcher.data && (fetcher.data.intent === "pages_save" || fetcher.data.intent === "pages_reset") ? fetcher.data : null;
  const errors = (result && !result.ok && result.errors) || {};
  const busy = (intent: string) => fetcher.state !== "idle" && fetcher.formData?.get("intent") === intent;
  const set = <K extends keyof Look>(k: K, v: Look[K]) => setLook((l) => ({ ...l, [k]: v }));
  const text = (k: Exclude<keyof Look, "panelPoints" | "brandColor">, name: string, max: number, hint?: string, rows?: number) => (
    <label style={label}>
      {name}
      {rows
        ? <textarea name={k} rows={rows} maxLength={max} value={look[k]} onChange={(e) => set(k, e.target.value)} placeholder={DEFAULT_LOOK[k]} style={{ ...input, resize: "vertical" }} />
        : <input name={k} maxLength={max} value={look[k]} onChange={(e) => set(k, e.target.value)} placeholder={DEFAULT_LOOK[k] || undefined} style={input} />}
      {hint && <span style={help}>{hint}</span>}
      {errors[k] && <span style={problem}>{errors[k]}</span>}
    </label>
  );
  const points = [0, 1, 2].map((i) => look.panelPoints[i] ?? "");
  const colorCheck = cleanColor(look.brandColor);
  const shown = colorCheck.color ?? s.look.brandColor;

  return (
    <s-section heading="Sign-in pages">
      <s-paragraph>
        The colour and the words on the pages where sellers sign in, register, and set or reset a password. A field you leave empty uses the built-in wording.
        {s.updatedAt && s.own.length > 0 && <> Last changed {when(s.updatedAt)}{s.updatedBy ? ` by ${s.updatedBy}` : ""}.</>}
      </s-paragraph>
      {result && !result.ok && <s-banner tone="critical">{result.error}</s-banner>}
      {result?.ok && <s-banner tone="success">{result.message}</s-banner>}

      <div style={{ display: "grid", gridTemplateColumns: "minmax(280px, 420px) minmax(320px, 1fr)", gap: 28, alignItems: "start", marginTop: 12 }}>
        <fetcher.Form method="post" style={{ display: "grid", gap: 22 }}>
          <input type="hidden" name="intent" value="pages_save" />

          <fieldset style={group}>
            <legend style={legend}>Brand</legend>
            <div style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <label htmlFor="brandColor">Brand colour</label>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="color" aria-label="Pick the brand colour" value={shown} onChange={(e) => set("brandColor", e.target.value)} style={{ width: 44, height: 34, padding: 0, border: "1px solid #ccc", borderRadius: 6, background: "none" }} />
                <input id="brandColor" name="brandColor" value={look.brandColor} onChange={(e) => set("brandColor", e.target.value)} placeholder={DEFAULT_LOOK.brandColor} maxLength={7} style={{ ...input, width: 110 }} />
              </div>
              <span style={help}>The side panel and the buttons. It needs to be dark enough for white text.</span>
              {(errors.brandColor || colorCheck.error) && <span style={problem}>{errors.brandColor ?? colorCheck.error}</span>}
            </div>
            {text("portalLabel", "Small label under “Setu Store”", LOOK_LIMITS.portalLabel)}
          </fieldset>

          <fieldset style={group}>
            <legend style={legend}>Side panel</legend>
            {text("panelHeading", "Headline", LOOK_LIMITS.panelHeading)}
            <div style={{ display: "grid", gap: 6, fontSize: 13 }}>
              <span id="points-label">Up to three points under it</span>
              {points.map((p, i) => (
                <input key={i} name="panelPoint" aria-labelledby="points-label" maxLength={LOOK_LIMITS.panelPoint} value={p} style={input}
                  onChange={(e) => set("panelPoints", points.map((x, n) => (n === i ? e.target.value : x)).filter((x, n, all) => x || all.slice(n + 1).some(Boolean)))} />
              ))}
              {errors.panelPoints && <span style={problem}>{errors.panelPoints}</span>}
            </div>
            {text("panelFoot", "Line at the bottom", LOOK_LIMITS.panelFoot)}
          </fieldset>

          <fieldset style={group}>
            <legend style={legend}>Sign-in page</legend>
            {text("signInTitle", "Title", LOOK_LIMITS.title)}
            {text("signInLead", "Introduction", LOOK_LIMITS.lead, undefined, 2)}
          </fieldset>

          <fieldset style={group}>
            <legend style={legend}>Registration page</legend>
            {text("signUpTitle", "Title", LOOK_LIMITS.title)}
            {text("signUpLead", "Introduction", LOOK_LIMITS.lead, undefined, 2)}
          </fieldset>

          <fieldset style={group}>
            <legend style={legend}>Help</legend>
            {text("helpText", "Help line under the form", LOOK_LIMITS.helpText, "For example who to write to. Leave empty to show nothing.", 2)}
          </fieldset>

          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <s-button type="submit" variant="primary" {...(busy("pages_save") ? { loading: true } : {})}>Save</s-button>
          </div>
        </fetcher.Form>

        <div style={{ position: "sticky", top: 12 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8, fontSize: 13 }}>
            <b style={{ fontWeight: 600 }}>Preview</b>
            <s-button variant={show === "in" ? "secondary" : "tertiary"} onClick={() => setShow("in")}>Sign in</s-button>
            <s-button variant={show === "up" ? "secondary" : "tertiary"} onClick={() => setShow("up")}>Registration</s-button>
          </div>
          <Preview look={{ ...look, brandColor: shown }} page={show} />
          <p style={{ ...help, marginTop: 8 }}>A sketch of the page as you type. It is saved only when you press Save.</p>
          {s.own.length > 0 && (
            <fetcher.Form method="post" style={{ marginTop: 6 }}>
              <input type="hidden" name="intent" value="pages_reset" />
              <s-button type="submit" variant="tertiary" {...(busy("pages_reset") ? { loading: true } : {})}>Go back to the built-in look</s-button>
            </fetcher.Form>
          )}
        </div>
      </div>
    </s-section>
  );
}

/** A small drawing of the sign-in or registration page with the chosen colour and words. */
function Preview({ look, page }: { look: Look; page: "in" | "up" }) {
  const c = shades(look.brandColor);
  const or = (v: string, d: string) => v.trim() || d;
  const points = look.panelPoints.filter((p) => p.trim());
  const fields = page === "in" ? ["Email", "Password"] : ["Name", "Email", "Phone", "Password"];
  const bar = { height: 26, border: "1px solid #d5d8d0", borderRadius: 6, background: "#fff" } as const;
  return (
    <div aria-label="Preview" role="img" style={{ display: "grid", gridTemplateColumns: "42% 1fr", border: "1px solid #dcdcdc", borderRadius: 10, overflow: "hidden", background: "#fff", minHeight: 360, fontFamily: "system-ui, sans-serif" }}>
      <div style={{ background: c.deep, color: "#e9efe9", padding: "18px 18px 16px", display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 16 }}>
        <div style={{ fontSize: 12, lineHeight: 1.3 }}>
          <b style={{ color: "#fff", display: "block", fontSize: 13 }}>Setu Store</b>
          <span style={{ color: c.onPanelSoft }}>{or(look.portalLabel, DEFAULT_LOOK.portalLabel)}</span>
        </div>
        <div>
          <div style={{ fontFamily: "Georgia, serif", fontSize: 19, lineHeight: 1.15, color: "#fff" }}>{or(look.panelHeading, DEFAULT_LOOK.panelHeading)}</div>
          <ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0, display: "grid", gap: 6, fontSize: 10.5, lineHeight: 1.35 }}>
            {(points.length ? points : DEFAULT_LOOK.panelPoints).map((p, i) => <li key={i} style={{ display: "flex", gap: 6 }}><span style={{ color: "#c8a05a" }}>✓</span>{p}</li>)}
          </ul>
        </div>
        <div style={{ fontSize: 9.5, color: c.onPanelSoft }}>{or(look.panelFoot, DEFAULT_LOOK.panelFoot)}</div>
      </div>
      <div style={{ padding: "22px 22px 18px", display: "flex", flexDirection: "column", justifyContent: "center" }}>
        <div style={{ fontFamily: "Georgia, serif", fontSize: 20, color: "#2e2b28" }}>{page === "in" ? or(look.signInTitle, DEFAULT_LOOK.signInTitle) : or(look.signUpTitle, DEFAULT_LOOK.signUpTitle)}</div>
        <div style={{ fontSize: 10.5, color: "#5b5752", margin: "4px 0 12px", lineHeight: 1.4 }}>{page === "in" ? or(look.signInLead, DEFAULT_LOOK.signInLead) : or(look.signUpLead, DEFAULT_LOOK.signUpLead)}</div>
        <div style={{ display: "grid", gap: 7 }}>
          {fields.map((f) => <div key={f}><div style={{ fontSize: 9.5, fontWeight: 600, color: "#2e2b28", marginBottom: 2 }}>{f}</div><div style={bar} /></div>)}
          {page === "up" && (
            <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 9.5, padding: "6px 8px", border: "1px solid #e1e3dc", borderRadius: 6, background: "#f3f4f0" }}>
              <span style={{ width: 11, height: 11, border: "1px solid #8a857e", borderRadius: 2, background: "#fff", flex: "none" }} />
              <span>I have read and accept the <b style={{ color: c.main }}>Seller Terms and Conditions</b></span>
            </div>
          )}
          <div style={{ height: 28, borderRadius: 6, background: c.main, color: "#fff", fontSize: 11, fontWeight: 600, display: "grid", placeItems: "center", marginTop: 4 }}>{page === "in" ? "Sign in" : "Create account"}</div>
        </div>
        {look.helpText.trim() && <div style={{ fontSize: 9.5, color: "#8a857e", marginTop: 10 }}>{look.helpText}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Seller terms
// ---------------------------------------------------------------------------

type Overview = Awaited<ReturnType<typeof termsOverview>>;

/** The terms as sellers will read them, in the app's own plain style. */
function TermsRead({ blocks }: { blocks: TermsBlock[] }) {
  if (!blocks.length) return <p style={muted}>Nothing written yet.</p>;
  return (
    <div style={{ fontSize: 13.5, lineHeight: 1.6, maxWidth: "70ch" }}>
      {blocks.map((b, i) =>
        b.kind === "heading" ? <h4 key={i} style={{ fontSize: 15, fontWeight: 600, margin: i ? "18px 0 6px" : "0 0 6px" }}>{b.text}</h4>
          : b.kind === "list" ? <ul key={i} style={{ margin: "0 0 10px", paddingLeft: 20 }}>{b.items.map((x, n) => <li key={n} style={{ marginBottom: 4 }}>{x}</li>)}</ul>
            : <p key={i} style={{ margin: "0 0 10px" }}>{b.text}</p>,
      )}
    </div>
  );
}

function SellerTerms({ t, reading }: { t: Overview; reading: Awaited<ReturnType<typeof termsVersionText>> }) {
  const fetcher = useFetcher<typeof action>();
  const [title, setTitle] = useState(t.draft.title);
  const [body, setBody] = useState(t.draft.body);
  const [sure, setSure] = useState(false);
  const [everyone, setEveryone] = useState(true);
  // Both buttons send what is in the editor now.
  const send = (intent: "terms_draft" | "terms_publish") =>
    fetcher.submit({ intent, title, body, ...(everyone ? { mustAccept: "on" } : {}), ...(sure ? { sure: "on" } : {}) }, { method: "POST" });
  const result = fetcher.data && fetcher.data.intent.startsWith("terms_") ? fetcher.data : null;
  const errors = (result && !result.ok && result.errors) || {};
  const busy = (intent: string) => fetcher.state !== "idle" && fetcher.formData?.get("intent") === intent;
  const next = (t.current?.version ?? 0) + 1;
  const blanks = (body.match(/\[[^\]\n]{2,}\]/g) ?? []).length;
  const unchanged = !!t.current && t.current.body === body.replace(/\r\n?/g, "\n").trim() && t.current.title === (title.trim() || TERMS_DEFAULT_TITLE);

  return (
    <>
      <s-section heading="Seller Terms and Conditions">
        {t.current ? (
          <s-banner tone="info">
            Version {t.current.version} is in effect since {termsDate(t.current.publishedAt)}. New sellers must accept it to register.
            {" "}{t.people.accepted} of {plural(t.people.total, "person", "people")} with an account {t.people.total === 1 ? "has" : "have"} accepted what they need to.
          </s-banner>
        ) : (
          <s-banner tone="warning">No seller terms are published. Sellers can register without accepting anything.</s-banner>
        )}
        {result && !result.ok && <s-banner tone="critical">{result.error}</s-banner>}
        {result?.ok && <s-banner tone="success">{result.message}</s-banner>}

        <div style={{ display: "grid", gap: 14, marginTop: 12 }}>
          <label style={{ ...label, maxWidth: 520 }}>
            <b style={{ fontWeight: 600 }}>Title</b>
            <input name="title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={TERMS_TITLE_MAX} placeholder={TERMS_DEFAULT_TITLE} style={input} />
            {errors.title && <span style={problem}>{errors.title}</span>}
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "minmax(320px, 1fr) minmax(320px, 1fr)", gap: 20, alignItems: "start" }}>
            <div style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <label htmlFor="terms-body" style={{ fontWeight: 600 }}>The terms</label>
              <textarea id="terms-body" name="body" rows={26} value={body} onChange={(e) => setBody(e.target.value)} maxLength={TERMS_BODY_MAX}
                style={{ ...input, resize: "vertical", lineHeight: 1.5, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12.5 }} />
              <span style={help}>
                Start a line with # for a section heading, and with - for a point in a list. Leave an empty line between paragraphs.
                {" "}{body.length.toLocaleString("en-IN")} of {TERMS_BODY_MAX.toLocaleString("en-IN")} characters.
              </span>
              {errors.body && <span style={problem}>{errors.body}</span>}
              {!body.trim() && (
                <div style={{ marginTop: 6 }}>
                  <s-button variant="secondary" onClick={() => setBody(TERMS_STARTER)}>Start from an outline</s-button>
                  <div style={{ ...help, marginTop: 4 }}>Fills in a starting outline with the usual sections. It is not legal advice: rewrite it for Setu Store and have it checked before you publish.</div>
                </div>
              )}
            </div>
            <div style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <b style={{ fontWeight: 600 }}>How sellers will read it</b>
              <div style={{ border: "1px solid #e3e3e3", borderRadius: 8, background: "#fafafa", padding: 16, maxHeight: 520, overflowY: "auto" }}>
                <div style={{ fontFamily: "Georgia, serif", fontSize: 20, marginBottom: 2 }}>{title.trim() || TERMS_DEFAULT_TITLE}</div>
                <div style={{ ...help, marginBottom: 14 }}>Version {next}</div>
                <TermsRead blocks={parseTerms(body)} />
              </div>
            </div>
          </div>

          {blanks > 0 && (
            <s-banner tone="warning">
              {plural(blanks, "part")} in [square brackets] {blanks === 1 ? "is" : "are"} still to be filled in. The terms can&apos;t be published until {blanks === 1 ? "it is" : "they are"} replaced.
            </s-banner>
          )}

          <div style={{ display: "grid", gap: 10, padding: 14, border: "1px solid #e3e3e3", borderRadius: 8, maxWidth: 720 }}>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <s-button type="button" onClick={() => send("terms_draft")} {...(busy("terms_draft") ? { loading: true } : {})}>Save draft</s-button>
              <span style={help}>
                {t.draft.savedAt ? `Draft last saved ${when(t.draft.savedAt)}${t.draft.savedBy ? ` by ${t.draft.savedBy}` : ""}.` : "Nothing saved yet."} Sellers never see a draft.
              </span>
            </div>
            <hr style={{ border: 0, borderTop: "1px solid #eee", margin: 0 }} />
            <div style={{ fontSize: 13, fontWeight: 600 }}>Publish as version {next}</div>
            {t.current ? (
              <div style={{ fontSize: 13 }}>
                <input type="checkbox" id="mustAccept" name="mustAccept" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />{" "}
                <label htmlFor="mustAccept">Ask everyone who already has an account to accept this version when they next sign in</label>
                <div style={{ ...help, marginLeft: 22 }}>Untick it for a small correction that doesn&apos;t change what sellers agreed to. New sellers always accept the newest version.</div>
              </div>
            ) : (
              <div style={help}>This is the first version, so everyone who already has an account is asked to accept it when they next sign in.</div>
            )}
            <div style={{ fontSize: 13 }}>
              <input type="checkbox" id="sure" name="sure" checked={sure} onChange={(e) => setSure(e.target.checked)} />{" "}
              <label htmlFor="sure">I have checked this text and want sellers to see it. A published version can&apos;t be changed, only replaced by a newer one.</label>
            </div>
            <div>
              <s-button type="button" variant="primary" onClick={() => send("terms_publish")} {...(!sure || unchanged || blanks > 0 || !body.trim() ? { disabled: true } : {})} {...(busy("terms_publish") ? { loading: true } : {})}>
                Publish version {next}
              </s-button>
              {unchanged && <span style={{ ...help, marginLeft: 10 }}>This is the same as version {t.current!.version}.</span>}
            </div>
          </div>
        </div>
      </s-section>

      {t.versions.length > 0 && (
        <s-section heading="Published versions">
          <div style={{ overflowX: "auto" }}>
            <table style={table}>
              <thead>
                <tr style={headRow}>
                  <th style={cell}>Version</th>
                  <th style={cell}>Published</th>
                  <th style={cell}>By</th>
                  <th style={cell}>Existing accounts asked to accept</th>
                  <th style={cell}>Accepted by</th>
                  <th style={cell}></th>
                </tr>
              </thead>
              <tbody>
                {t.versions.map((v) => (
                  <tr key={v.version}>
                    <td style={cell}>{v.version}{v.version === t.current?.version ? <> <s-badge tone="success">In effect</s-badge></> : null}</td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>{when(v.publishedAt)}</td>
                    <td style={cell}>{v.publishedBy ?? ""}</td>
                    <td style={cell}>{v.mustAccept ? "Yes" : "No"}</td>
                    <td style={cell}>{plural(v.accepted, "person", "people")}</td>
                    <td style={{ ...cell, textAlign: "right" }}><s-link href={`/app/settings?view=terms&read=${v.version}`}>Read</s-link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {reading && (
            <div style={{ marginTop: 16, padding: 16, border: "1px solid #e3e3e3", borderRadius: 8, background: "#fafafa" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "baseline" }}>
                <div style={{ fontFamily: "Georgia, serif", fontSize: 20 }}>{reading.title}</div>
                <s-link href="/app/settings?view=terms">Close</s-link>
              </div>
              <div style={{ ...help, marginBottom: 14 }}>Version {reading.version}, published {termsDate(reading.publishedAt)}</div>
              <TermsRead blocks={parseTerms(reading.body)} />
            </div>
          )}
        </s-section>
      )}

      {t.current && (
        <s-section heading="Still to accept">
          {t.waiting.length === 0 ? (
            <s-paragraph>Everyone with an account has accepted the terms they need to.</s-paragraph>
          ) : (
            <>
              <s-paragraph>
                {plural(t.waiting.length + t.waitingMore, "person", "people")} with an account {t.waiting.length + t.waitingMore === 1 ? "hasn't" : "haven't"} accepted version {t.required} yet.
                They are asked when they next sign in, and can&apos;t use the portal until they accept.
              </s-paragraph>
              <div style={{ overflowX: "auto" }}>
                <table style={table}>
                  <thead>
                    <tr style={headRow}>
                      <th style={cell}>Person</th>
                      <th style={cell}>Brand</th>
                      <th style={cell}>Last accepted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.waiting.map((p) => (
                      <tr key={p.email}>
                        <td style={cell}>{p.name ?? ""}<div style={muted}>{p.email}</div></td>
                        <td style={cell}>{p.brand ?? "Not linked to a brand yet"}</td>
                        <td style={cell}>{p.accepted ? `Version ${p.accepted}` : "Nothing yet"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {t.waitingMore > 0 && <s-paragraph>And {t.waitingMore} more.</s-paragraph>}
            </>
          )}
        </s-section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Other settings
// ---------------------------------------------------------------------------

function Other() {
  const rows: [string, string, string, string][] = [
    ["Mail", "The Resend key, the sender, Test or Live, and the test list", "/app/mail?view=settings", "Mail settings"],
    ["Team addresses", "Who on the team gets the team's mails", "/app/mail?view=team", "Team addresses"],
    ["Which mails go out", "Switch a mail to sellers or to the team on or off", "/app/mail", "Mails"],
    ["Delivery time", "The days a shipment takes, shown on seller pages", "/app/orders", "Shipping and orders"],
    ["Commission", "Each seller's rate, on the seller's own page", "/app/vendors", "Vendors"],
  ];
  return (
    <s-section heading="Other settings">
      <s-paragraph>Settings that live on the page they belong to.</s-paragraph>
      <table style={table}>
        <tbody>
          {rows.map(([name, what, href, link]) => (
            <tr key={name}>
              <td style={{ ...cell, width: 180, fontWeight: 600 }}>{name}</td>
              <td style={cell}>{what}</td>
              <td style={{ ...cell, textAlign: "right", whiteSpace: "nowrap" }}><s-link href={href}>{link}</s-link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </s-section>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
