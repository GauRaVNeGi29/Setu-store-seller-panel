import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router";
import styles from "../../styles/portal.css?url";
import { BridgeArch, IconCheck } from "./icons";
import { BRAND_VALUES_MAX, SUGGESTED_BRAND_VALUES, splitBrandValues, toggleBrandValue } from "../vendors/values";
import { DEFAULT_LOOK, shades, type Look } from "../settings/look";
import { parseTerms, termsDate, termsHeadings } from "../terms/format";
import { tr } from "../i18n/t";

/** Fonts and stylesheet for every portal page: Setu Store's storefront faces. */
export const portalLinks = () => [
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" as const },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,300..600&family=Red+Hat+Display:wght@400..700&display=swap",
  },
  { rel: "stylesheet", href: styles },
  { rel: "icon", type: "image/png", href: "/setu-favicon-logo.png" },
];

export const Wordmark = ({ sub, to = "/portal" }: { sub?: string; to?: string }) => (
  <Link className="vp-wordmark" to={to}>
    <b>{tr("Setu Store")}</b>
    <span>{sub ?? tr("Vendor portal")}</span>
  </Link>
);

/** The colours a page takes from the team's brand colour. Nothing is set for the built-in colour, so that look stays exactly as designed. */
export function lookStyle(look: Look): CSSProperties | undefined {
  if (look.brandColor === DEFAULT_LOOK.brandColor) return undefined;
  const s = shades(look.brandColor);
  return { "--green": s.main, "--green-deep": s.deep, "--green-wash": s.wash, "--on-panel-soft": s.onPanelSoft } as CSSProperties;
}

/**
 * Split screen for sign in, sign up and password pages: the brand colour on
 * the left, the form on the right. The words and the colour come from the
 * Settings page of the app (`look`); without it the built-in ones are used.
 */
export function AuthLayout({ title, lead, wide, look = DEFAULT_LOOK, children }: { title: string; lead?: ReactNode; wide?: boolean; look?: Look; children: ReactNode }) {
  return (
    <div className="vp-auth" style={lookStyle(look)}>
      <aside className="vp-auth-side">
        <BridgeArch className="vp-auth-arch" />
        <Wordmark to="/portal/login" sub={look.portalLabel} />
        <div>
          <p className="vp-auth-quote">{look.panelHeading}</p>
          <ul className="vp-auth-points">
            {look.panelPoints.map((p) => <li key={p}><IconCheck />{p}</li>)}
          </ul>
        </div>
        <p className="vp-auth-foot">{look.panelFoot}</p>
      </aside>
      <main className="vp-auth-main">
        <div className={`vp-auth-form${wide ? " vp-auth-form--wide" : ""}`}>
          <h1 className="vp-h1">{title}</h1>
          {lead && <p className="vp-lead">{lead}</p>}
          {children}
          {look.helpText && <p className="vp-auth-help">{look.helpText}</p>}
        </div>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Seller Terms and Conditions
// ---------------------------------------------------------------------------

export type TermsView = { version: number; title: string; body: string; publishedAt: string };

export const termsMeta = (t: TermsView) => tr("Version {version}, in effect from {termsDate}", { version: t.version, termsDate: termsDate(t.publishedAt) });

/** The terms as readable sections, with a short list of the sections on top when there are several. */
export function TermsText({ terms, idPrefix = "terms" }: { terms: TermsView; idPrefix?: string }) {
  const blocks = parseTerms(terms.body);
  const heads = termsHeadings(blocks);
  return (
    <div className="vp-terms">
      {heads.length >= 4 && (
        <nav className="vp-terms-toc" aria-label={tr("Sections of these terms")}>
          <p>{tr("In these terms")}</p>
          <ol>{heads.map((h) => <li key={h.id}><a href={`#${idPrefix}-${h.id}`}>{h.text.replace(/^\d+[.)]\s*/, "")}</a></li>)}</ol>
        </nav>
      )}
      {blocks.map((b, i) =>
        b.kind === "heading" ? <h3 key={i} id={`${idPrefix}-${b.id}`} tabIndex={-1}>{b.text}</h3>
          : b.kind === "list" ? <ul key={i}>{b.items.map((item, n) => <li key={n}>{item}</li>)}</ul>
            : <p key={i}>{b.text}</p>,
      )}
    </div>
  );
}

/**
 * On the registration form: the "I accept" tick and the terms in a window over
 * the page. The tick is required, and the server checks it again. Without
 * scripts the link simply opens the terms on their own page.
 */
export function TermsField({ terms, error, defaultChecked }: { terms: TermsView; error?: string; defaultChecked?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const open = (e: { preventDefault(): void }) => {
    const d = dialog.current;
    if (!d || typeof d.showModal !== "function") return; // no dialog support: follow the link
    e.preventDefault();
    d.showModal();
    d.querySelector<HTMLElement>(".vp-dialog-body")?.scrollTo(0, 0);
  };
  const close = () => dialog.current?.close();
  // A section picked from the list scrolls the window's own text, not the page behind it.
  const jump = (e: { target: EventTarget; preventDefault(): void }) => {
    const link = (e.target as HTMLElement).closest?.("a[href^='#dlg-']");
    const body = dialog.current?.querySelector<HTMLElement>(".vp-dialog-body");
    const to = link && body ? body.querySelector<HTMLElement>(`[id="${link.getAttribute("href")!.slice(1)}"]`) : null;
    if (!to || !body) return;
    e.preventDefault();
    body.scrollTo({ top: to.offsetTop - 14, behavior: "smooth" });
    to.focus({ preventScroll: true });
  };
  const accept = () => {
    if (box.current) box.current.checked = true;
    close();
    box.current?.focus();
  };
  return (
    <>
      <div className="vp-terms-check" data-invalid={error ? "" : undefined}>
        <input ref={box} type="checkbox" id="terms" name="terms" value="on" required defaultChecked={defaultChecked}
          aria-invalid={error ? true : undefined} aria-describedby={error ? "terms-error" : undefined} />
        <div>
          <label htmlFor="terms">{tr("I have read and accept the")}</label>{" "}
          <a href="/portal/terms" target="_blank" rel="noopener" onClick={open} aria-haspopup="dialog">{terms.title}</a>
          {error && <p id="terms-error" className="vp-field-error">{error}</p>}
        </div>
      </div>
      <input type="hidden" name="termsVersion" value={terms.version} />

      {/* Closing with Esc or the buttons is built into <dialog>; a click on the dimmed page around it closes it too. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */}
      <dialog ref={dialog} className="vp-dialog" aria-labelledby="terms-title" onClick={(e) => { if (e.target === dialog.current) close(); }}>
        <header className="vp-dialog-head">
          <div>
            <h2 id="terms-title" className="vp-dialog-title">{terms.title}</h2>
            <p className="vp-dialog-meta">{termsMeta(terms)}</p>
          </div>
          <button type="button" className="vp-dialog-x" onClick={close} aria-label={tr("Close the terms")}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
          </button>
        </header>
        {/* A long text that scrolls must be reachable by keyboard, so the scrolling part takes focus. */}
        {/* The click handler only catches clicks on the section links inside, which work by keyboard as links do. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex, jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */}
        <div className="vp-dialog-body" tabIndex={0} role="region" aria-label={tr("The terms")} onClick={jump}>
          <TermsText terms={terms} idPrefix="dlg" />
        </div>
        <footer className="vp-dialog-foot">
          <a className="vp-small" href="/portal/terms" target="_blank" rel="noopener">{tr("Open on its own page")}</a>
          <button type="button" className="vp-btn vp-btn--quiet" onClick={close}>{tr("Close")}</button>
          <button type="button" className="vp-btn" onClick={accept}>{tr("I accept these terms")}</button>
        </footer>
      </dialog>
    </>
  );
}

/** A plain reading page: the terms on their own, and the step where someone with an account accepts a new version. */
export function DocLayout({ look = DEFAULT_LOOK, children }: { look?: Look; children: ReactNode }) {
  return (
    <div className="vp-doc" style={lookStyle(look)}>
      <header className="vp-doc-top"><Wordmark to="/portal/login" sub={look.portalLabel} /></header>
      <main className="vp-doc-main">{children}</main>
    </div>
  );
}

type FieldProps = {
  name: string;
  label: string;
  type?: string;
  error?: string;
  hint?: string;
  required?: boolean;
  autoComplete?: string;
  defaultValue?: string;
  multiline?: boolean;
  inputMode?: "text" | "email" | "tel" | "numeric" | "decimal";
  maxLength?: number;
  placeholder?: string;
};

/** Labelled input with hint and error wired to aria-describedby. Passwords get a Show/Hide button. */
export function Field({ name, label, type = "text", error, hint, required, autoComplete, defaultValue, multiline, inputMode, maxLength, placeholder }: FieldProps) {
  const [show, setShow] = useState(false);
  const describedBy = [error ? `${name}-error` : null, hint ? `${name}-hint` : null].filter(Boolean).join(" ") || undefined;
  const common = {
    id: name, name, required, defaultValue, maxLength, placeholder,
    className: "vp-input",
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy,
  };
  const isPassword = type === "password";
  return (
    <div className="vp-field">
      <label htmlFor={name}>
        {label}
        {!required && <span className="vp-optional">{" "}{tr("(optional)")}</span>}
      </label>
      {multiline ? (
        <textarea rows={3} {...common} />
      ) : isPassword ? (
        <div className="vp-pw">
          <input type={show ? "text" : "password"} autoComplete={autoComplete} {...common} />
          <button type="button" onClick={() => setShow((s) => !s)} aria-controls={name} aria-pressed={show}>
            {show ? tr("Hide") : tr("Show")}
          </button>
        </div>
      ) : (
        <input type={type} autoComplete={autoComplete} inputMode={inputMode} {...common} />
      )}
      {hint && <p id={`${name}-hint`} className="vp-hint">{hint}</p>}
      {error && <p id={`${name}-error`} className="vp-field-error">{error}</p>}
    </div>
  );
}

/**
 * Two whole numbers of days, "from" and "to" (e.g. 10 to 15). One group label,
 * with the hint and error read out for both inputs.
 */
export function DayRangeField({ name, label, min, max, error, hint, required }: {
  name: string; label: string; min: string; max: string; error?: string; hint?: string; required?: boolean;
}) {
  const describedBy = [error ? `${name}-error` : null, hint ? `${name}-hint` : null].filter(Boolean).join(" ") || undefined;
  const input = (suffix: "Min" | "Max", value: string, what: string) => (
    <input id={`${name}${suffix}`} name={`${name}${suffix}`} className="vp-input" type="number" inputMode="numeric" min={suffix === "Min" ? 0 : 1} max={365} step={1}
      required={required} defaultValue={value} aria-label={`${label}: ${what}`} aria-invalid={error ? true : undefined} aria-describedby={describedBy} />
  );
  return (
    <fieldset className="vp-field vp-range">
      <legend>
        {label}
        {!required && <span className="vp-optional">{" "}{tr("(optional)")}</span>}
      </legend>
      <div className="vp-range-row">
        {input("Min", min, tr("from, in days"))}
        <span aria-hidden="true">{tr("to")}</span>
        {input("Max", max, tr("to, in days"))}
        <span aria-hidden="true">{tr("days")}</span>
      </div>
      {hint && <p id={`${name}-hint`} className="vp-hint">{hint}</p>}
      {error && <p id={`${name}-error`} className="vp-field-error">{error}</p>}
    </fieldset>
  );
}

/**
 * Brand values: one text box (tags separated by commas) with one-tap choices
 * under it. Tapping a choice adds it to the box or takes it out. Works as a
 * plain text box before the page's script has loaded.
 */
export function BrandValuesField({ name, label, value, error, hint }: { name: string; label: string; value: string; error?: string; hint?: string }) {
  const [typed, setTyped] = useState(value);
  const chosen = splitBrandValues(typed).map((v) => v.toLowerCase());
  const full = new Set(chosen).size >= BRAND_VALUES_MAX;
  const describedBy = [error ? `${name}-error` : null, `${name}-hint`].filter(Boolean).join(" ");
  return (
    <div className="vp-field">
      <label htmlFor={name}>
        {label}
        <span className="vp-optional">{" "}{tr("(optional)")}</span>
      </label>
      <input id={name} name={name} className="vp-input" type="text" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off"
        placeholder={tr("e.g. Women owned, Eco-friendly")} aria-invalid={error ? true : undefined} aria-describedby={describedBy} />
      <div className="vp-tags" role="group" aria-label={tr("Common {label}: tap to add or remove", { label: label.toLowerCase() })}>
        {SUGGESTED_BRAND_VALUES.map((tag) => {
          const on = chosen.includes(tag.toLowerCase());
          return (
            <button key={tag} type="button" className="vp-tag" aria-pressed={on} disabled={!on && full} onClick={() => setTyped(toggleBrandValue(typed, tag))}>
              {tag}
            </button>
          );
        })}
      </div>
      <p id={`${name}-hint`} className="vp-hint">
        {hint} <span aria-live="polite">{tr("{count} of {max} chosen.", { count: new Set(chosen).size, max: BRAND_VALUES_MAX })}</span>
      </p>
      {error && <p id={`${name}-error`} className="vp-field-error">{error}</p>}
    </div>
  );
}

/**
 * For testing, never on the hosted app: a note about what the app did behind
 * a page that deliberately says little.
 */
export function DevNote({ text }: { text?: string }) {
  return text ? <div className="vp-msg vp-msg--dev" role="status">{tr("Testing only. {text}", { text })}</div> : null;
}

/**
 * For testing, never on the hosted app: a mail with a one-time link that
 * wasn't really sent, shown on the page with the reason (no mail service, or
 * Test is on and the address isn't on the test list), so the link can still
 * be used.
 */
export function DevEmailPreview({ preview }: { preview?: { subject: string; link?: string; reason?: string } }) {
  if (!preview) return null;
  return (
    <div className="vp-msg vp-msg--dev" role="status">
      {tr("Testing only.")}{" "}{preview.reason ?? "This mail was not really sent."}{" "}{tr("Here is the mail that would have been sent (“")}{preview.subject}&rdquo;).
      {preview.link && (
        <>
          {" "}
          <a href={preview.link}>{tr("Open the link from the mail")}</a>
        </>
      )}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  get to_ship() { return tr("To ship"); }, get partly_shipped() { return tr("Partly shipped"); }, get shipped() { return tr("Shipped"); }, get refunded() { return tr("Refunded"); }, get cancelled() { return tr("Cancelled"); },
  get unfulfilled() { return tr("To ship"); }, get partial() { return tr("Partly shipped"); }, get fulfilled() { return tr("Shipped"); },
  // products
  get active() { return tr("Active"); }, get draft() { return tr("Draft"); }, get unlisted() { return tr("Unlisted"); }, get requires_approval() { return tr("Requires approval"); }, get disapproved() { return tr("Disapproved"); }, get archived() { return tr("Archived"); },
};
export const Status = ({ value }: { value: string }) => (
  <span className={`vp-status vp-status--${value}`}>{STATUS_LABEL[value] ?? value}</span>
);

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type PortalFile = { id: string; fileName: string; mimeType: string; size: number } | null;

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Link to one of the vendor's own files (opens in a new tab). */
export function FileLink({ file, label }: { file: NonNullable<PortalFile>; label?: string }) {
  return (
    <a className="vp-filelink" href={`/portal/files/${file.id}`} target="_blank" rel="noreferrer">
      <span className="vp-filename">{label ?? file.fileName}</span>
      <span className="vp-small"> · {file.mimeType === "application/pdf" ? "PDF" : file.mimeType.replace("image/", "").toUpperCase()} · {kb(file.size)}</span>
    </a>
  );
}

/** File picker with the current file, the rules and any error. `removable` adds a "Remove" tick box. */
export function FileField({ name, label, current, accept, hint, error, removable, image }: {
  name: string; label: string; current: PortalFile; accept: string; hint: string; error?: string; removable?: boolean; image?: boolean;
}) {
  const describedBy = [error ? `${name}-error` : null, `${name}-hint`].filter(Boolean).join(" ");
  return (
    <div className="vp-field vp-filefield">
      <label htmlFor={name}>{label}<span className="vp-optional">{" "}{tr("(optional)")}</span></label>
      {current && (
        <div className="vp-filecurrent">
          {image && <img src={`/portal/files/${current.id}`} alt="" className={`vp-thumb vp-thumb--${name}`} />}
          <span>{tr("Current:")}{" "}<FileLink file={current} /></span>
          {removable && (
            <label className="vp-remove" htmlFor={`remove_${name}`}>
              <input type="checkbox" id={`remove_${name}`} name={`remove_${name}`} value="1" />{" "}{tr("Remove")}
            </label>
          )}
        </div>
      )}
      <input
        id={name} name={name} type="file" accept={accept} className="vp-input vp-file"
        aria-invalid={error ? true : undefined} aria-describedby={describedBy}
      />
      <p id={`${name}-hint`} className="vp-hint">{current ? (tr("Choose a file only if you want to replace it.") + " ") : ""}{hint}</p>
      {error && <p id={`${name}-error`} className="vp-field-error">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// reCAPTCHA on the sign-in and registration forms
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    grecaptcha?: {
      ready: (fn: () => void) => void;
      execute: (key: string, opts: { action: string }) => Promise<string>;
      render?: (el: HTMLElement, opts: { sitekey: string }) => number;
    };
  }
}

/**
 * The captcha for one form. Spread `form` onto the <Form> and put `field`
 * inside it; with the captcha off (null) both are empty and nothing happens.
 *
 * Google's script is loaded only AFTER hydration (an SSR'd script tag runs
 * before React hydrates, mutates the form's DOM and breaks hydration), and
 * the v2 box is rendered explicitly into an empty placeholder for the same
 * reason. v3 stays invisible: on submit a fresh token is fetched and the
 * form is sent again with it. If Google's script is blocked, the form posts
 * without a token and the server answers with its plain try-again message.
 */
export function useCaptcha(captcha: { siteKey: string; version: "v2" | "v3" } | null, action: string) {
  const tokenRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const passing = useRef(false);
  const siteKey = captcha?.siteKey ?? null;
  const version = captcha?.version ?? null;

  useEffect(() => {
    if (!siteKey || !version) return;
    const id = "setu-captcha-script";
    if (!document.getElementById(id)) {
      const script = document.createElement("script");
      script.id = id;
      script.async = true;
      // v2 with render=explicit, so Google never scans and mutates the form by itself.
      script.src =
        version === "v2"
          ? "https://www.google.com/recaptcha/api.js?render=explicit"
          : `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(siteKey)}`;
      document.head.appendChild(script);
    }
    if (version !== "v2") return;
    // Draw the box once the script is there. The empty placeholder div was in
    // the server HTML too, so hydration already matched before this runs.
    const timer = window.setInterval(() => {
      const g = window.grecaptcha;
      if (g?.render && boxRef.current && boxRef.current.childElementCount === 0) {
        window.clearInterval(timer);
        g.render(boxRef.current, { sitekey: siteKey });
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, [siteKey, version]);

  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (!siteKey) return;
    if (passing.current) {
      passing.current = false;
      return;
    }
    const g = window.grecaptcha;
    if (!g) return; // script blocked or not loaded yet: the server explains
    e.preventDefault();
    const form = e.currentTarget;
    const send = () => {
      passing.current = true;
      form.requestSubmit();
    };
    try {
      g.ready(() =>
        g.execute(siteKey, { action }).then((token) => {
          if (tokenRef.current) tokenRef.current.value = token;
          send();
        }, send),
      );
    } catch {
      send();
    }
  };

  if (!captcha) return { form: {}, field: null };
  if (captcha.version === "v2") {
    return { form: {}, field: <div ref={boxRef} style={{ marginBottom: 16, minHeight: 78 }} /> };
  }
  return { form: { onSubmit }, field: <input ref={tokenRef} type="hidden" name="captcha" /> };
}
