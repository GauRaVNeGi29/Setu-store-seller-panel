import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useBlocker, useNavigation, useSubmit } from "react-router";
import { IconBack, IconInfo } from "../portal/icons";
import { Status } from "../portal/ui";
import { DEFAULT_TIERS, TIER_OPTION, WEIGHT_UNITS, countVariants, variantKey, variantsFor, type FormMedia, type FormVariant, type ProductForm } from "./form";
import { MAX_MEDIA, MAX_OPTIONS, MAX_VARIANTS, type ContentOption, type MarketStatus } from "./rules";

/**
 * The product form of the seller panel: one page, in the order of Shopify's
 * own product editor. It holds what is typed and posts it whole; every check
 * that matters is made again on the server.
 */

type UiMedia = FormMedia & { key: string; busy?: boolean; failed?: string };
export type FormProps = {
  mode: "new" | "edit";
  initial: ProductForm;
  token?: string;
  version?: number;
  status: MarketStatus | null;
  vendorName: string;
  productTypes: string[];
  countries: { code: string; name: string }[];
  /** Variants whose stock the vendor's own store sets. */
  managed: string[];
  readOnly?: string | null;
  error?: string | null;
  errors?: Record<string, string>;
  notice?: ReactNode;
};

let seq = 0;
const newKey = () => `m${++seq}`;
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export function ProductFormUi(p: FormProps) {
  const submit = useSubmit();
  const nav = useNavigation();
  const saving = nav.state !== "idle" && nav.formMethod === "POST";
  const [f, setF] = useState<ProductForm>(p.initial);
  const [media, setMedia] = useState<UiMedia[]>(() => p.initial.media.map((m) => ({ ...m, key: newKey() })));
  const [tags, setTags] = useState(p.initial.tags.join(", "));
  const [dirty, setDirty] = useState(false);
  const errors = p.errors ?? {};
  const locked = !!p.readOnly;
  const err = (k: string) => (errors[k] ? <p className="vp-field-error" role="alert">{errors[k]}</p> : null);
  const bad = (k: string) => (errors[k] ? true : undefined);

  const change = (patch: Partial<ProductForm>) => { setF((x) => ({ ...x, ...patch })); setDirty(true); };
  const changeMedia = (next: UiMedia[] | ((m: UiMedia[]) => UiMedia[])) => { setMedia(next); setDirty(true); };

  // Leaving with unsaved entries asks first.
  useEffect(() => {
    if (!dirty || saving) return;
    const ask = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty, saving]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && !saving && currentLocation.pathname !== nextLocation.pathname);

  const uploading = media.some((m) => m.busy);
  const save = (intent: "draft" | "submit") => {
    const form: ProductForm = {
      ...f, tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
      media: media.filter((m) => !m.failed && !m.busy).map(({ id, url, ticket, alt, kind }) => ({ id, url, ticket, alt, kind, preview: null })),
    };
    const body = new FormData();
    body.set("intent", intent);
    body.set("form", JSON.stringify(form));
    if (p.token) body.set("token", p.token);
    if (p.version !== undefined) body.set("version", String(p.version));
    setDirty(false);
    submit(body, { method: "post" });
  };

  // ---- options and variants
  const setOptions = (options: ContentOption[], variants: FormVariant[]) => change({ options, variants: variantsFor(options, variants) });
  const tiered = f.options[0]?.name === TIER_OPTION;
  const lastEmpty = f.options.length > 0 && f.options[f.options.length - 1].values.length === 0;
  const removeOption = (i: number) => {
    const keep = f.options[i].values[0];
    const survivors = f.options[i].values.length ? f.variants.filter((v) => v.options[i] === keep).map((v) => ({ ...v, options: v.options.filter((_, k) => k !== i) })) : f.variants;
    setOptions(f.options.filter((_, k) => k !== i), survivors);
  };
  const toggleTiers = (on: boolean) => {
    if (on) setOptions([{ name: TIER_OPTION, values: [...DEFAULT_TIERS] }, ...f.options], f.variants);
    else removeOption(0);
  };
  const addValue = (i: number, value: string) => {
    const v = value.trim();
    if (!v || f.options[i].values.some((x) => x.toLowerCase() === v.toLowerCase())) return;
    setOptions(f.options.map((o, k) => (k === i ? { ...o, values: [...o.values, v] } : o)), f.variants);
  };
  const renameValue = (i: number, k: number, value: string) => {
    const old = f.options[i].values[k];
    change({
      options: f.options.map((o, x) => (x === i ? { ...o, values: o.values.map((v, y) => (y === k ? value : v)) } : o)),
      variants: f.variants.map((v) => (v.options[i] === old ? { ...v, options: v.options.map((o, x) => (x === i ? value : o)) } : v)),
    });
  };
  const removeValue = (i: number, k: number) => {
    if (f.options[i].values.length === 1) return removeOption(i);
    const gone = f.options[i].values[k];
    setOptions(f.options.map((o, x) => (x === i ? { ...o, values: o.values.filter((_, y) => y !== k) } : o)), f.variants.filter((v) => v.options[i] !== gone));
  };
  const setVariant = (i: number, patch: Partial<FormVariant>) => change({ variants: f.variants.map((v, k) => (k === i ? { ...v, ...patch } : v)) });
  const tooMany = countVariants(f.options) > MAX_VARIANTS;
  const savedPictures = media.filter((m) => m.id && m.kind === "IMAGE");

  const primary = p.status === "active" || p.status === "unlisted" || p.status === "requires_approval" ? "Save" : "Save & submit for approval";
  const secondary = p.status === "active" || p.status === "unlisted" ? "Save as draft (take off sale)" : p.status === "requires_approval" ? "Save as draft (withdraw)" : "Save as draft";

  return (
    <div className="vp-pform">
      <Link className="vp-back" to="/portal/products"><IconBack />Products</Link>
      <div className="vp-pform-head">
        <h1 className="vp-h1">{p.mode === "new" ? "Add a product" : f.title || "Product"}</h1>
        {p.status && <Status value={p.status} />}
      </div>
      {p.notice}
      {p.error && <p className="vp-msg vp-msg--error" role="alert">{p.error}</p>}
      {p.readOnly && <p className="vp-msg vp-msg--todo">{p.readOnly}</p>}

      <fieldset className="vp-pform-body" disabled={locked || saving}>
        <section className="vp-panel vp-psec" aria-labelledby="sec-title">
          <h2 className="vp-h2" id="sec-title">Title and description</h2>
          <div className="vp-field">
            <label htmlFor="p-title">Title</label>
            <input className="vp-input" id="p-title" value={f.title} maxLength={255} aria-invalid={bad("title")} onChange={(e) => change({ title: e.target.value })} placeholder="Brass Diya, set of 4" />
            {err("title")}
          </div>
          <div className="vp-field">
            <span className="vp-label" id="p-desc-label">Description</span>
            <RichText labelledBy="p-desc-label" initial={p.initial.descriptionHtml} disabled={locked} onChange={(html) => change({ descriptionHtml: html, descriptionTouched: true })} />
            {err("description")}
          </div>
        </section>

        <section className="vp-panel vp-psec" aria-labelledby="sec-media">
          <h2 className="vp-h2" id="sec-media">Pictures and video</h2>
          <p className="vp-hint">The first picture is the one buyers see in lists. PNG, JPG or WebP, up to 10 MB each.</p>
          <MediaEditor media={media} onChange={changeMedia} errors={errors} disabled={locked} />
          {err("media")}
        </section>

        <section className="vp-panel vp-psec" aria-labelledby="sec-price">
          <h2 className="vp-h2" id="sec-price">Prices and variants</h2>
          <Check id="p-tiers" checked={tiered} disabled={!tiered && f.options.length >= MAX_OPTIONS} onChange={toggleTiers} label="Price by order quantity"
            hint={`Adds the “${TIER_OPTION}” tiers buyers choose from on Setu Store, each with its own price.`} />

          {f.options.map((o, i) => (
            <div className="vp-opt" key={i}>
              <div className="vp-opt-head">
                <label htmlFor={`p-opt-${i}`}>{i === 0 && tiered ? "Quantity tiers" : `Option ${i + 1}`}</label>
                <input className="vp-input" id={`p-opt-${i}`} value={o.name} readOnly={i === 0 && tiered} aria-invalid={bad(`option.${i}`)} placeholder="Size, Colour, Finish…"
                  onChange={(e) => change({ options: f.options.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)) })} />
                {!(i === 0 && tiered) && <button type="button" className="vp-btn vp-btn--text vp-btn--danger" onClick={() => removeOption(i)}>Remove option</button>}
              </div>
              <ul className="vp-optvals" aria-label={`Values of ${o.name || `option ${i + 1}`}`}>
                {o.values.map((v, k) => (
                  <li key={k}>
                    <input className="vp-input" value={v} aria-label={`Value ${k + 1}`} onChange={(e) => renameValue(i, k, e.target.value)} />
                    <button type="button" className="vp-x" aria-label={`Remove ${v}`} onClick={() => removeValue(i, k)}>×</button>
                  </li>
                ))}
                <li><AddValue onAdd={(v) => addValue(i, v)} placeholder={i === 0 && tiered ? "250+ units" : "Add a value"} /></li>
              </ul>
              {err(`option.${i}`)}
            </div>
          ))}
          {f.options.length < MAX_OPTIONS && (
            <button type="button" className="vp-btn vp-btn--quiet" disabled={lastEmpty} onClick={() => change({ options: [...f.options, { name: "", values: [] }] })}>Add an option like size or colour</button>
          )}
          {err("options")}
          {tooMany && <p className="vp-field-error" role="alert">These options make more than {MAX_VARIANTS.toLocaleString("en-IN")} variants. Remove some values.</p>}
          {err("variants")}

          <div className="vp-vtable-wrap">
            <table className="vp-table vp-table--compact vp-vtable">
              <caption className="vp-sr">Price, stock and codes of each variant</caption>
              <thead>
                <tr>
                  {f.options.length > 0 && <th scope="col">Variant</th>}
                  <th scope="col">Price (₹)</th><th scope="col">MSRP (₹)</th><th scope="col">Cost (₹)</th><th scope="col">SKU</th><th scope="col">Barcode</th>
                  <th scope="col">Stock</th><th scope="col">Weight</th>{savedPictures.length > 0 && f.options.length > 0 && <th scope="col">Picture</th>}
                </tr>
              </thead>
              <tbody>
                {f.variants.slice(0, 300).map((v, i) => {
                  const name = v.options.join(" / ") || "This product";
                  const at = `variant.${i}`;
                  const isManaged = !!v.id && p.managed.includes(v.id);
                  const cell = (field: "price" | "compareAtPrice" | "cost" | "sku" | "barcode" | "weight", label: string, mode: "decimal" | "text") => (
                    <td>
                      <input className="vp-input" value={v[field]} inputMode={mode} aria-label={`${label} of ${name}`} aria-invalid={bad(`${at}.${field}`)} onChange={(e) => setVariant(i, { [field]: e.target.value })} />
                      {err(`${at}.${field}`)}
                    </td>
                  );
                  return (
                    <tr key={variantKey(v.options)}>
                      {f.options.length > 0 && <th scope="row">{name}{err(at)}</th>}
                      {cell("price", "Price", "decimal")}{cell("compareAtPrice", "MSRP", "decimal")}{cell("cost", "Cost", "decimal")}{cell("sku", "SKU", "text")}{cell("barcode", "Barcode", "text")}
                      <td>
                        <input className="vp-input" value={f.tracked ? v.quantity : ""} inputMode="numeric" disabled={!f.tracked || isManaged} aria-label={`Stock of ${name}`} aria-invalid={bad(`${at}.quantity`)}
                          title={isManaged ? "Set by your own store through the stock connection" : undefined} onChange={(e) => setVariant(i, { quantity: e.target.value })} />
                        {err(`${at}.quantity`)}
                      </td>
                      {cell("weight", "Weight", "decimal")}
                      {savedPictures.length > 0 && f.options.length > 0 && (
                        <td>
                          <select className="vp-input" value={v.mediaId ?? ""} aria-label={`Picture of ${name}`} onChange={(e) => setVariant(i, { mediaId: e.target.value || null })}>
                            <option value="">None</option>
                            {savedPictures.map((m, k) => <option key={m.key} value={m.id as string}>{m.alt || `Picture ${media.indexOf(m) + 1 || k + 1}`}</option>)}
                          </select>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {f.options.length === 0 && err("variant.0")}
          {f.variants.length > 300 && <p className="vp-hint">Showing the first 300 of {f.variants.length} variants. The rest keep their details.</p>}
          {p.managed.length > 0 && <p className="vp-hint">Stock that your own store sets through the stock connection cannot be changed here.</p>}
        </section>

        <section className="vp-panel vp-psec" aria-labelledby="sec-stock">
          <h2 className="vp-h2" id="sec-stock">Stock, shipping and tax</h2>
          <p className="vp-hint">These answers apply to every variant of the product.</p>
          <div className="vp-checks">
            <Check id="p-tracked" checked={f.tracked} onChange={(v) => change({ tracked: v })} label="Track stock" hint="Setu Store counts stock down as orders come in." />
            <Check id="p-continue" checked={f.continueSelling} disabled={!f.tracked} onChange={(v) => change({ continueSelling: v })} label="Keep selling when out of stock" />
            <Check id="p-physical" checked={f.requiresShipping} onChange={(v) => change({ requiresShipping: v })} label="This is a physical product" hint="It is packed and shipped." />
            <Check id="p-taxable" checked={f.taxable} onChange={(v) => change({ taxable: v })} label="Charge tax on this product" />
          </div>
          <div className="vp-row3">
            <div className="vp-field">
              <label htmlFor="p-unit">Weight is in</label>
              <select className="vp-input" id="p-unit" value={f.weightUnit} onChange={(e) => change({ weightUnit: e.target.value as ProductForm["weightUnit"] })}>
                {WEIGHT_UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
              </select>
            </div>
            <div className="vp-field">
              <label htmlFor="p-country">Country of origin</label>
              <select className="vp-input" id="p-country" value={f.countryOfOrigin} aria-invalid={bad("countryOfOrigin")} onChange={(e) => change({ countryOfOrigin: e.target.value })}>
                <option value="">Not set</option>
                {p.countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
              </select>
              {err("countryOfOrigin")}
            </div>
            <div className="vp-field">
              <label htmlFor="p-hs">HS code</label>
              <input className="vp-input" id="p-hs" value={f.hsCode} inputMode="numeric" aria-invalid={bad("hsCode")} onChange={(e) => change({ hsCode: e.target.value })} placeholder="741999" />
              {err("hsCode")}
            </div>
          </div>
        </section>

        <section className="vp-panel vp-psec" aria-labelledby="sec-org">
          <h2 className="vp-h2" id="sec-org">How it is organised</h2>
          <div className="vp-field">
            <span className="vp-label" id="p-cat-label">Category</span>
            <CategoryPicker labelledBy="p-cat-label" id={f.categoryId} name={f.categoryName} disabled={locked} onPick={(c) => change({ categoryId: c?.id ?? null, categoryName: c?.name ?? null })} />
            {err("category")}
          </div>
          <div className="vp-row">
            <div className="vp-field">
              <label htmlFor="p-type">Product type</label>
              {p.productTypes.length > 0 ? (
                <select className="vp-input" id="p-type" value={f.productType} aria-invalid={bad("productType")} onChange={(e) => change({ productType: e.target.value })}>
                  <option value="">Choose a type</option>
                  {[...new Set([...(p.initial.productType ? [p.initial.productType] : []), ...p.productTypes])].map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              ) : (
                <input className="vp-input" id="p-type" value={f.productType} maxLength={255} aria-invalid={bad("productType")} onChange={(e) => change({ productType: e.target.value })} placeholder="Diya" />
              )}
              {err("productType")}
            </div>
            <div className="vp-field">
              <span className="vp-label">Vendor</span>
              <p className="vp-static">{p.vendorName}</p>
            </div>
          </div>
          <div className="vp-field">
            <label htmlFor="p-tags">Tags</label>
            <input className="vp-input" id="p-tags" value={tags} aria-invalid={bad("tags")} onChange={(e) => { setTags(e.target.value); setDirty(true); }} placeholder="Brass, Diwali, Handmade" />
            <p className="vp-hint">Separate tags with commas.</p>
            {err("tags")}
          </div>
        </section>

        <section className="vp-panel vp-psec" aria-labelledby="sec-seo">
          <h2 className="vp-h2" id="sec-seo">Search listing</h2>
          <div className="vp-seo" aria-hidden="true">
            <span>setustore.com › products › {f.handle || "set-when-saved"}</span>
            <b>{f.seoTitle || f.title || "Product title"}</b>
            <p>{f.seoDescription || "The start of the description is used when this is left empty."}</p>
          </div>
          <div className="vp-field">
            <label htmlFor="p-seo-title">Page title</label>
            <input className="vp-input" id="p-seo-title" value={f.seoTitle} maxLength={255} aria-invalid={bad("seoTitle")} onChange={(e) => change({ seoTitle: e.target.value })} />
            {err("seoTitle")}
          </div>
          <div className="vp-field">
            <label htmlFor="p-seo-desc">Search description</label>
            <textarea className="vp-input" id="p-seo-desc" value={f.seoDescription} maxLength={1000} aria-invalid={bad("seoDescription")} onChange={(e) => change({ seoDescription: e.target.value })} />
            {err("seoDescription")}
          </div>
          <div className="vp-field">
            <label htmlFor="p-handle">Address of the product page</label>
            <input className="vp-input" id="p-handle" value={f.handle} maxLength={255} aria-invalid={bad("handle")} onChange={(e) => change({ handle: e.target.value })} placeholder="Made from the title when left empty" />
            {p.mode === "edit" && <p className="vp-hint">Changing the address breaks links to the old one.</p>}
            {err("handle")}
          </div>
        </section>
      </fieldset>

      {!locked && (
        <div className="vp-savebar">
          <p className="vp-small">
            {p.status === "active" || p.status === "unlisted"
              ? "A new title, price, MSRP or stock goes live at once. Any other change takes the product off sale until Setu Store approves it."
              : p.status === "requires_approval" ? "This product is waiting for approval. Setu Store reviews the version you save."
              : "Setu Store reviews a product before it goes on sale."}
          </p>
          <div>
            <button type="button" className="vp-btn vp-btn--quiet" disabled={saving || uploading} onClick={() => save("draft")}>{secondary}</button>
            <button type="button" className="vp-btn" disabled={saving || uploading} onClick={() => save("submit")}>{saving ? "Saving…" : uploading ? "Pictures uploading…" : primary}</button>
          </div>
        </div>
      )}

      {blocker.state === "blocked" && (
        <div className="vp-leave" role="alertdialog" aria-labelledby="leave-title">
          <p id="leave-title"><b>Leave without saving?</b> Your entries on this page will be lost.</p>
          <div>
            <button type="button" className="vp-btn vp-btn--quiet" onClick={() => blocker.reset()}>Stay</button>
            <button type="button" className="vp-btn vp-btn--danger vp-btn--quiet" onClick={() => blocker.proceed()}>Leave</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Check({ id, checked, onChange, label, hint, disabled }: { id: string; checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <div className="vp-check">
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <label htmlFor={id}>{label}{hint && <small>{hint}</small>}</label>
    </div>
  );
}

/** A small box to type a new option value into; Enter or the button adds it. */
function AddValue({ onAdd, placeholder }: { onAdd: (v: string) => void; placeholder: string }) {
  const [v, setV] = useState("");
  const add = () => { if (v.trim()) { onAdd(v); setV(""); } };
  return (
    <span className="vp-addval">
      <input className="vp-input" value={v} placeholder={placeholder} aria-label="New value" onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
      <button type="button" className="vp-btn vp-btn--quiet" onClick={add}>Add</button>
    </span>
  );
}

/** Description editor: headings, bold, italic, lists and links. What it holds is cleaned again on the server. */
function RichText({ initial, onChange, labelledBy, disabled }: { initial: string; onChange: (html: string) => void; labelledBy: string; disabled: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const start = useMemo(() => ({ __html: initial }), []); // eslint-disable-line react-hooks/exhaustive-deps -- set once; the box owns its content after that
  const [linking, setLinking] = useState(false);
  const [href, setHref] = useState("");
  const range = useRef<Range | null>(null);
  const run = (command: string, value?: string) => { box.current?.focus(); document.execCommand(command, false, value); onChange(box.current?.innerHTML ?? ""); };
  const openLink = () => { const s = window.getSelection(); range.current = s && s.rangeCount ? s.getRangeAt(0).cloneRange() : null; setLinking(true); };
  const addLink = () => {
    const url = href.trim();
    setLinking(false); setHref("");
    if (!/^(https?:\/\/|mailto:)/i.test(url)) return;
    const s = window.getSelection();
    if (range.current && s) { s.removeAllRanges(); s.addRange(range.current); }
    run("createLink", url);
  };
  const tool = (label: string, command: string, value?: string, text = label) => (
    <button type="button" className="vp-rt-btn" aria-label={label} title={label} disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={() => run(command, value)}>{text}</button>
  );
  return (
    <div className="vp-rt">
      <div className="vp-rt-bar" role="toolbar" aria-label="Formatting">
        {tool("Heading", "formatBlock", "h3", "H")}{tool("Normal text", "formatBlock", "p", "¶")}{tool("Bold", "bold", undefined, "B")}{tool("Italic", "italic", undefined, "I")}
        {tool("Bulleted list", "insertUnorderedList", undefined, "• List")}{tool("Numbered list", "insertOrderedList", undefined, "1. List")}
        <button type="button" className="vp-rt-btn" disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={openLink}>Link</button>
        {tool("Remove link", "unlink", undefined, "Unlink")}
      </div>
      {linking && (
        <div className="vp-rt-link">
          <input className="vp-input" value={href} placeholder="https://…" aria-label="Link address" onChange={(e) => setHref(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addLink(); } }} />
          <button type="button" className="vp-btn vp-btn--quiet" onClick={addLink}>Add link</button>
        </div>
      )}
      <div ref={box} className="vp-rt-box" role="textbox" aria-multiline="true" aria-labelledby={labelledBy} contentEditable={!disabled} suppressContentEditableWarning
        dangerouslySetInnerHTML={start} onInput={(e) => onChange((e.target as HTMLDivElement).innerHTML)} />
    </div>
  );
}

/** Pictures: add several, put them in order, describe them, remove them. Videos by YouTube or Vimeo link. */
function MediaEditor({ media, onChange, errors, disabled }: { media: UiMedia[]; onChange: (update: (m: UiMedia[]) => UiMedia[]) => void; errors: Record<string, string>; disabled: boolean }) {
  const [video, setVideo] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  // Uploads finish later, so every change is made to the list as it is then.
  const patch = (key: string, change: Partial<UiMedia>) => onChange((list) => list.map((m) => (m.key === key ? { ...m, ...change } : m)));
  const move = (i: number, by: number) => {
    onChange((list) => {
      const next = [...list];
      const [m] = next.splice(i, 1);
      next.splice(i + by, 0, m);
      return next;
    });
  };

  const add = async (files: FileList | null) => {
    setProblem(null);
    const picked = [...(files ?? [])];
    const room = MAX_MEDIA - media.length;
    if (picked.length > room) setProblem(`A product can have up to ${MAX_MEDIA} pictures and videos.`);
    for (const file of picked.slice(0, Math.max(0, room))) {
      if (!PICTURE_TYPES.includes(file.type)) { setProblem(`“${file.name}” is not a PNG, JPG or WebP image.`); continue; }
      if (file.size > 10 * 1024 * 1024) { setProblem(`“${file.name}” is larger than 10 MB.`); continue; }
      const key = newKey();
      const preview = URL.createObjectURL(file);
      onChange((list) => [...list, { key, id: null, url: "", ticket: null, preview, alt: "", kind: "IMAGE", busy: true }]);
      try {
        const body = new FormData();
        body.set("file", file);
        const res = await fetch("/portal/products/upload", { method: "POST", body });
        const answer = (await res.json()) as { ok: boolean; url?: string; ticket?: string; error?: string };
        if (answer.ok && answer.url && answer.ticket) patch(key, { url: answer.url, ticket: answer.ticket, busy: false });
        else patch(key, { busy: false, failed: answer.error ?? "The picture could not be uploaded." });
      } catch {
        patch(key, { busy: false, failed: "The picture could not be uploaded. Check your connection and add it again." });
      }
    }
  };
  const addVideo = () => {
    const url = video.trim();
    if (!url) return;
    const key = newKey();
    onChange((list) => [...list, { key, id: null, url, ticket: null, preview: null, alt: "", kind: "EXTERNAL_VIDEO" }]);
    setVideo("");
  };

  return (
    <>
      {media.length > 0 && (
        <ol className="vp-media">
          {media.map((m, i) => (
            <li key={m.key} className={m.failed ? "is-failed" : undefined}>
              <div className="vp-media-pic">
                {m.kind === "IMAGE" && m.preview ? <img src={m.preview} alt="" /> : <span>{m.kind === "IMAGE" ? "Picture" : "Video"}</span>}
                {m.busy && <em>Uploading…</em>}
                {i === 0 && !m.busy && !m.failed && <em className="is-first">First</em>}
              </div>
              {m.kind === "EXTERNAL_VIDEO" && !m.id ? <p className="vp-small vp-media-url">{m.url}</p> : null}
              <input className="vp-input" value={m.alt} maxLength={512} placeholder="Describe the picture" aria-label={`Description of picture ${i + 1}`} disabled={disabled} onChange={(e) => patch(m.key, { alt: e.target.value })} />
              {(m.failed || errors[`media.${i}`]) && <p className="vp-field-error" role="alert">{m.failed ?? errors[`media.${i}`]}</p>}
              <div className="vp-media-acts">
                <button type="button" className="vp-btn vp-btn--text" disabled={disabled || i === 0} onClick={() => move(i, -1)} aria-label={`Move picture ${i + 1} earlier`}>Earlier</button>
                <button type="button" className="vp-btn vp-btn--text" disabled={disabled || i === media.length - 1} onClick={() => move(i, 1)} aria-label={`Move picture ${i + 1} later`}>Later</button>
                <button type="button" className="vp-btn vp-btn--text vp-btn--danger" disabled={disabled} onClick={() => onChange((list) => list.filter((x) => x.key !== m.key))} aria-label={`Remove picture ${i + 1}`}>Remove</button>
              </div>
            </li>
          ))}
        </ol>
      )}
      {problem && <p className="vp-field-error" role="alert">{problem}</p>}
      {!disabled && (
        <div className="vp-media-add">
          <label className="vp-btn vp-btn--quiet">
            Add pictures
            <input className="vp-sr" type="file" accept={PICTURE_TYPES.join(",")} multiple onChange={(e) => { void add(e.target.files); e.target.value = ""; }} />
          </label>
          <span className="vp-addval">
            <input className="vp-input" value={video} placeholder="YouTube or Vimeo link" aria-label="Video link" onChange={(e) => setVideo(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addVideo(); } }} />
            <button type="button" className="vp-btn vp-btn--quiet" onClick={addVideo}>Add video</button>
          </span>
        </div>
      )}
    </>
  );
}

/** Shopify's standard category, found by typing a few letters. */
function CategoryPicker({ id, name, onPick, labelledBy, disabled }: { id: string | null; name: string | null; onPick: (c: { id: string; name: string } | null) => void; labelledBy: string; disabled: boolean }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ id: string; name: string }[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    const words = q.trim();
    if (words.length < 2) return;
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/portal/products/categories?q=${encodeURIComponent(words)}`);
        const body = (await res.json()) as { categories: { id: string; name: string }[]; error?: string };
        if (!stale) { setFound(body.categories); setNote(body.error ?? null); }
      } catch { if (!stale) { setFound([]); setNote("Categories could not be read just now."); } }
    }, 250);
    return () => { stale = true; clearTimeout(t); };
  }, [q]);
  const showing = q.trim().length >= 2 ? found : null;

  if (id) {
    return (
      <p className="vp-static vp-cat-picked">
        <span>{name ?? "A category is set"}</span>
        {!disabled && <button type="button" className="vp-btn vp-btn--text" onClick={() => onPick(null)}>Change</button>}
      </p>
    );
  }
  return (
    <div className="vp-cat">
      <input className="vp-input" value={q} aria-labelledby={labelledBy} placeholder="Type a few letters, for example candle" onChange={(e) => setQ(e.target.value)} />
      {note && <p className="vp-hint">{note}</p>}
      {showing && showing.length === 0 && !note && <p className="vp-hint">No category matches. Try another word.</p>}
      {showing && showing.length > 0 && (
        <ul className="vp-cat-list">
          {showing.map((c) => <li key={c.id}><button type="button" onClick={() => { onPick(c); setQ(""); setFound(null); }}>{c.name}</button></li>)}
        </ul>
      )}
    </div>
  );
}

/** The team's reason, at the top of a disapproved product's form. */
export function ReasonNote({ reason }: { reason: string | null }) {
  return (
    <div className="vp-reasonbox" role="note">
      <IconInfo />
      <div>
        <b>Setu Store did not approve this product</b>
        <p>{reason || "No reason was added. Write to the team if you would like one."}</p>
        <p className="vp-small">Make your changes, then save and submit again.</p>
      </div>
    </div>
  );
}
