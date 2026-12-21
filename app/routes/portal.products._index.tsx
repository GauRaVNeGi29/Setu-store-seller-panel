import { useEffect, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator, useSubmit } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { day, inr } from "../lib/portal/format";
import { IconDownload, IconInfo, IconMore, IconSearch } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { bulkDelete, bulkMove, cleanIds } from "../lib/products/bulk.server";
import { ensureVendorIndexed, isProductSort, isProductTab, listMyProducts, MAX_SEARCH, pageSizeOf, PRODUCT_PAGE_SIZES, PRODUCT_SORTS, PRODUCT_TABS, productAdmin } from "../lib/products/portal.server";
import { isMoveTo } from "../lib/products/vendor.server";
import { MARKET_STATUS_LABEL } from "../lib/products/rules";
import { canEdit } from "../lib/vendors/team.server";

/**
 * /portal/products – the signed-in vendor's products: tabs by status with
 * counts, search, sort, 25 to a page, and CSV export of everything, of the
 * list in view, or of the rows ticked. A row's menu and the bar for ticked
 * rows change the status of products or delete them, through the same
 * functions as the product page; adding and editing are separate pages.
 */

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const url = new URL(request.url);
  const status = url.searchParams.get("status"), sort = url.searchParams.get("sort");
  const scope = { shop: me.shop, vendorId: me.vendor.id };
  const list = await listMyProducts(db, scope, {
    tab: isProductTab(status) ? status : "all",
    sort: isProductSort(sort) ? sort : "updated",
    q: url.searchParams.get("q") ?? "",
    page: Number(url.searchParams.get("page") ?? 1),
    // Products to a page: what the address says, else what this person last chose, else 25.
    per: pageSizeOf(url.searchParams.get("per") ?? /(?:^|;\s*)vp_per=(\d+)/.exec(request.headers.get("Cookie") ?? "")?.[1]),
  });
  // Nothing listed yet: read this vendor's products from the store once, in the background.
  const reading = !list.q && ensureVendorIndexed(db, scope, list.counts.all);
  // The tab and sort lists travel with the data: the page itself takes nothing from the server-only code.
  return {
    ...list, reading, maxSearch: MAX_SEARCH, canAdd: canEdit(me), deleted: url.searchParams.get("done") === "deleted",
    tabs: PRODUCT_TABS.map((t) => ({ value: t, label: t === "all" ? "All" : MARKET_STATUS_LABEL[t] })),
    sorts: Object.entries(PRODUCT_SORTS).map(([value, s]) => ({ value, label: s.label })),
    pageSizes: [...PRODUCT_PAGE_SIZES], defaultPageSize: PRODUCT_PAGE_SIZES[0],
  };
};

const MOVED = { requires_approval: "sent for approval", draft: "moved to Draft", unlisted: "made Unlisted" } as const;

/**
 * POST: a status change or a delete, for one row (`one` = "<what>:<id>") or
 * for the ticked rows (`intent` + `id`…). Deleting asks first: "delete-ask"
 * only answers with what would be deleted. Who may do what is decided in the
 * functions called, for each product, on the server.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const me = await requireVendor(request);
  const form = await request.formData();
  const one = String(form.get("one") ?? "");
  const intent = one ? one.slice(0, one.indexOf(":")) : String(form.get("intent") ?? "");
  const ids = cleanIds(one ? [one.slice(one.indexOf(":") + 1)] : form.getAll("id"));
  if (ids.length === 0) return { notice: { ok: false, text: "Tick the products first.", left: [] as { title: string; reason: string }[] } };
  if (intent === "delete-ask") {
    const rows = await db.marketplaceProduct.findMany({ where: { shop: me.shop, vendorId: me.vendor.id, deletedAt: null, id: { in: ids } }, select: { id: true, title: true }, orderBy: { title: "asc" } });
    return { ask: rows };
  }
  let graphql;
  try {
    graphql = await productAdmin(me.shop);
  } catch {
    return { notice: { ok: false, text: "Setu Store could not be reached just now. Nothing was changed. Try again in a few minutes.", left: [] } };
  }
  if (intent === "delete") {
    const r = await bulkDelete(db, graphql, me, ids);
    return { notice: { ok: r.done > 0, text: `${plural(r.done, "product", "products")} deleted.`, left: r.left } };
  }
  const to = intent.replace(/^move-/, "");
  if (!intent.startsWith("move-") || !isMoveTo(to)) throw new Response("Unknown action.", { status: 400 });
  const r = await bulkMove(db, graphql, me, ids, to);
  return { notice: { ok: r.done > 0, text: `${plural(r.done, "product", "products")} ${MOVED[to]}.`, left: r.left } };
};

/** What a row's menu offers for a product in this status. The server decides again when one is chosen. */
const ROW_MOVES: Record<string, { to: string; label: string }[]> = {
  draft: [{ to: "requires_approval", label: "Submit for approval" }],
  disapproved: [{ to: "requires_approval", label: "Submit for approval" }],
  requires_approval: [{ to: "draft", label: "Withdraw to Draft" }],
  active: [{ to: "unlisted", label: "Make Unlisted" }, { to: "draft", label: "Move to Draft" }],
  unlisted: [{ to: "requires_approval", label: "Ask to make Active" }, { to: "draft", label: "Move to Draft" }],
};

const price = (min: string | null, max: string | null) => (min === null ? "–" : max === null || max === min ? inr(min) : `${inr(min)} to ${inr(max)}`);

export default function MyProducts() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const submit = useSubmit();
  const revalidator = useRevalidator();
  // Ticks belong to the list in view: another tab, search or page starts with none.
  const view = `${d.tab}|${d.q}|${d.sort}|${d.page}`;
  const [ticks, setTicks] = useState<{ view: string; ids: Set<string> }>({ view, ids: new Set() });
  const picked = ticks.view === view ? ticks.ids : new Set<string>();
  const setPicked = (ids: Set<string>) => setTicks({ view, ids });

  // While the first read is under way, look again every few seconds.
  useEffect(() => {
    if (!d.reading) return;
    const t = setInterval(() => { if (revalidator.state === "idle") revalidator.revalidate(); }, 4000);
    return () => clearInterval(t);
  }, [d.reading, revalidator]);

  const params = (over: { status?: string; page?: number; q?: string } = {}) => {
    const status = over.status ?? d.tab, search = over.q ?? d.q;
    const p = new URLSearchParams();
    if (status !== "all") p.set("status", status);
    if (search) p.set("q", search);
    if (d.sort !== "updated") p.set("sort", d.sort);
    if (d.pageSize !== d.defaultPageSize) p.set("per", String(d.pageSize));
    if ((over.page ?? 1) > 1) p.set("page", String(over.page));
    return p;
  };
  const q = (over?: { status?: string; page?: number; q?: string }) => `?${params(over)}`;
  const exportView = new URLSearchParams([...params()].filter(([k]) => k === "status" || k === "q"));
  const filtered = d.tab !== "all" || d.q !== "";

  const onPage = d.products.map((p) => p.id);
  const pickedHere = onPage.filter((id) => picked.has(id));
  const toggle = (id: string) => { const n = new Set(picked); if (n.has(id)) n.delete(id); else n.add(id); setPicked(n); };
  const toggleAll = () => setPicked(pickedHere.length === onPage.length ? new Set() : new Set(onPage));

  return (
    <section className="vp-panel vp-panel--products" aria-labelledby="products-title">
      <div className="vp-panel-head">
        <div className="vp-prodhead">
          <h1 className="vp-h2" id="products-title">Products</h1>
          {/* How many are listed, or how many are ticked. The button belongs to the form around the table below. */}
          {d.products.length > 0 && (
            <div className="vp-pickbar" aria-live="polite">
              <span>{pickedHere.length ? `${pickedHere.length} selected` : `${plural(d.total, "product", "products")}${filtered ? " in this list" : ""}`}</span>
              {pickedHere.length > 0 && (
                <>
                  <button className="vp-btn vp-btn--text" type="submit" form="products-export"><IconDownload />Export selected</button>
                  {d.canAdd && (
                    <>
                      <button className="vp-btn vp-btn--text" type="submit" form="products-export" formAction="/portal/products/edit">Edit selected</button>
                      <label className="vp-sr" htmlFor="bulk-what">Change the ticked products</label>
                      <select className="vp-input vp-bulk-what" id="bulk-what" name="intent" form="products-bulk" defaultValue="move-requires_approval">
                        <option value="move-requires_approval">Submit for approval</option>
                        <option value="move-draft">Move to Draft</option>
                        <option value="move-unlisted">Make Unlisted</option>
                        <option value="delete-ask">Delete…</option>
                      </select>
                      <button className="vp-btn vp-btn--quiet" type="submit" form="products-bulk" disabled={busy}>Apply</button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        <div className="vp-panel-acts">
          {d.counts.all > 0 && (
            <a className="vp-btn vp-btn--quiet" href={`/portal/products/export${exportView.size ? `?${exportView}` : ""}`} download>
              <IconDownload />{filtered ? `Export this list (${d.total})` : "Export all as CSV"}
            </a>
          )}
          <Link className="vp-btn vp-btn--quiet" to="/portal/products/import">Import</Link>
          {d.canAdd && <Link className="vp-btn vp-btn--quiet" to="/portal/products/add-several">Add several</Link>}
          {d.canAdd && <Link className="vp-btn" to="/portal/products/new">Add product</Link>}
        </div>
      </div>

      {d.deleted && !a && <p className="vp-prodnote vp-prodnote--ok" role="status">The product was deleted.</p>}

      {/* The ticked rows go with this form when "Apply" is pressed; a row's own menu posts through the second one. */}
      <Form method="post" action={`${q({ page: d.page })}&index`} id="products-bulk" preventScrollReset>
        {pickedHere.map((id) => <input key={id} type="hidden" name="id" value={id} />)}
      </Form>
      <Form method="post" action={`${q({ page: d.page })}&index`} id="products-row" preventScrollReset />

      {a && "notice" in a && a.notice && (
        <div className={a.notice.ok && a.notice.left.length === 0 ? "vp-prodnote vp-prodnote--ok" : "vp-prodnote"} role="status">
          <p>{a.notice.text}</p>
          {a.notice.left.length > 0 && (
            <>
              <p><b>{plural(a.notice.left.length, "product was", "products were")} left as {a.notice.left.length === 1 ? "it is" : "they are"}:</b></p>
              <ul>{a.notice.left.slice(0, 12).map((l, i) => <li key={i}>{l.title ? <><b>{l.title}</b>: </> : null}{l.reason}</li>)}</ul>
            </>
          )}
        </div>
      )}
      {a && "ask" in a && a.ask && (
        <Form method="post" action={`${q({ page: d.page })}&index`} className="vp-prodnote vp-prodask" preventScrollReset>
          {a.ask.length === 0 ? <p>Those products are no longer in your list.</p> : (
            <>
              <p><b>Delete {plural(a.ask.length, "product", "products")}?</b> A product that was never approved is removed for good. One that has been on sale is taken off sale and out of your list; Setu Store keeps a record of it.</p>
              <p className="vp-small">{a.ask.slice(0, 8).map((p) => p.title).join(", ")}{a.ask.length > 8 ? `, and ${a.ask.length - 8} more` : ""}</p>
              {a.ask.map((p) => <input key={p.id} type="hidden" name="id" value={p.id} />)}
              <div className="vp-import-acts">
                <button className="vp-btn vp-btn--danger" type="submit" name="intent" value="delete" disabled={busy}>{busy ? "Deleting…" : `Delete ${plural(a.ask.length, "product", "products")}`}</button>
                <Link className="vp-btn vp-btn--quiet" to={q({ page: d.page })} preventScrollReset>Keep them</Link>
              </div>
            </>
          )}
        </Form>
      )}

      {d.reading && (
        <p className="vp-prodnote" role="status">Reading your products from Setu Store. Large catalogues take a few minutes; this page fills in as they arrive.</p>
      )}

      <div className="vp-prodbar">
        <nav className="vp-seg" aria-label="Filter products by status">
          {d.tabs.map((t) => (
            <Link key={t.value} to={q({ status: t.value })} aria-current={d.tab === t.value ? "true" : undefined} preventScrollReset>
              {t.label}<span className="vp-num">{d.counts[t.value]}</span>
            </Link>
          ))}
        </nav>
        <Form method="get" className="vp-prodfind" role="search">
          {d.tab !== "all" && <input type="hidden" name="status" value={d.tab} />}
          <label className="vp-prodsearch">
            <span className="vp-sr">Search your products by title, SKU or barcode</span>
            <IconSearch />
            <input className="vp-input" type="search" name="q" defaultValue={d.q} key={d.q} maxLength={d.maxSearch} placeholder="Search title, SKU or barcode" />
          </label>
          <label>
            <span className="vp-sr">Sort by</span>
            <select className="vp-input" name="sort" defaultValue={d.sort} key={d.sort} onChange={(e) => submit(e.currentTarget.form)}>
              {d.sorts.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          <label>
            <span className="vp-sr">Products to a page</span>
            <select
              className="vp-input" name="per" defaultValue={d.pageSize} key={d.pageSize}
              onChange={(e) => { document.cookie = `vp_per=${e.currentTarget.value}; path=/portal; max-age=31536000; samesite=lax`; submit(e.currentTarget.form); }}
            >
              {d.pageSizes.map((n) => <option key={n} value={n}>{n} a page</option>)}
            </select>
          </label>
          <button className="vp-btn vp-btn--quiet" type="submit">Search</button>
        </Form>
      </div>

      {d.products.length === 0 ? (
        <div className="vp-empty">
          {d.q ? (
            <><p className="vp-h3">No product matches “{d.q}”</p><p><Link to={q({ q: "" })}>Clear the search</Link></p></>
          ) : d.tab !== "all" ? (
            <><p className="vp-h3">Nothing in this list</p><p><Link to="?">Show all products</Link></p></>
          ) : d.reading ? (
            <p className="vp-h3">Your products are on their way</p>
          ) : (
            <><p className="vp-h3">No products yet</p><p>{d.canAdd ? <Link to="/portal/products/new">Add your first product</Link> : "Products listed under your brand on Setu Store appear here."}</p></>
          )}
        </div>
      ) : (
        // A plain GET form: ticking rows and pressing the button downloads just those, with or without scripts.
        <form method="get" action="/portal/products/export" id="products-export">
          <table className="vp-table vp-table--products">
            <caption className="vp-sr">Your products on Setu Store</caption>
            <thead>
              <tr>
                <th scope="col" className="vp-pickcol">
                  <input type="checkbox" aria-label="Select every product on this page" checked={pickedHere.length === onPage.length} onChange={toggleAll} />
                </th>
                <th scope="col">Product</th>
                <th scope="col" className="vp-skucol">SKU</th>
                <th scope="col" className="vp-statuscol">Status</th>
                <th scope="col" className="r vp-pricecol">Price</th>
                <th scope="col" className="r vp-stockcol">Stock</th>
                <th scope="col" className="vp-datecol">Updated</th>
                {d.canAdd && <th scope="col" className="vp-actcol"><span className="vp-sr">Actions</span></th>}
              </tr>
            </thead>
            <tbody>
              {d.products.map((p) => (
                <tr key={p.id}>
                  <td className="vp-pickcol">
                    <input type="checkbox" name="id" value={p.id} aria-label={`Select ${p.title}`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
                  </td>
                  <td>
                    <div className="vp-prod">
                      {p.imageUrl ? <img src={p.imageUrl} alt="" loading="lazy" width={32} height={32} /> : <span className="vp-prod-noimg" aria-hidden="true" />}
                      <div>
                        <Link className="vp-prod-title" to={`/portal/products/${p.id}`} title={p.title}>{p.title}</Link>
                        {p.notSaved && <span className="vp-prod-warn">{p.notSaved}</span>}
                      </div>
                    </div>
                  </td>
                  <td className="vp-skucol">{p.sku || <span className="vp-small">No SKU</span>}{p.variants > 1 && <span className="vp-small"> · {p.variants} variants</span>}</td>
                  <td><ProductStatus status={p.status} reason={p.reason} /></td>
                  <td className="r">{price(p.priceMin, p.priceMax)}</td>
                  <td className="r">{p.stock ?? "–"}</td>
                  <td className="vp-datecol">{day(p.updatedAt)}</td>
                  {d.canAdd && (
                    <td className="vp-actcol">
                      <details className="vp-rowmenu">
                        <summary aria-label={`Actions for ${p.title}`} title="Actions"><IconMore /></summary>
                        <div>
                          <Link to={`/portal/products/${p.id}`}>{p.status === "archived" ? "Open" : "Edit"}</Link>
                          {(ROW_MOVES[p.status] ?? []).map((m) => <button key={m.to} type="submit" form="products-row" name="one" value={`move-${m.to}:${p.id}`}>{m.label}</button>)}
                          {p.status !== "archived" && <button className="vp-rowmenu-danger" type="submit" form="products-row" name="one" value={`delete-ask:${p.id}`}>Delete…</button>}
                        </div>
                      </details>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>

          <ul className="vp-cards vp-cards--products" aria-label="Products">
            {d.products.map((p) => (
              <li key={p.id}>
                <div className="vp-prod">
                  {p.imageUrl ? <img src={p.imageUrl} alt="" loading="lazy" width={44} height={44} /> : <span className="vp-prod-noimg" aria-hidden="true" />}
                  <div>
                    <Link className="vp-prod-title" to={`/portal/products/${p.id}`}>{p.title}</Link>
                    <span>{price(p.priceMin, p.priceMax)}{p.stock !== null ? `, ${p.stock} in stock` : ""}</span>
                    {p.notSaved && <span className="vp-prod-warn">{p.notSaved}</span>}
                  </div>
                </div>
                <ProductStatus status={p.status} reason={p.reason} />
              </li>
            ))}
          </ul>
        </form>
      )}

      {d.pages > 1 && (
        <div className="vp-pager">
          {d.page > 1 ? <Link to={q({ page: d.page - 1 })}>Previous</Link> : <span />}
          <span className="vp-small">Page {d.page} of {d.pages}</span>
          {d.page < d.pages ? <Link to={q({ page: d.page + 1 })}>Next</Link> : <span />}
        </div>
      )}
    </section>
  );
}

/** The status, and for a disapproved product an icon that opens the team's reason. */
function ProductStatus({ status, reason }: { status: string; reason: string | null }) {
  if (status !== "disapproved") return <Status value={status} />;
  return (
    <span className="vp-statusline">
      <Status value={status} />
      <details className="vp-reason">
        <summary aria-label="Why this product was disapproved"><IconInfo /></summary>
        <div role="note">
          <b>Why it was disapproved</b>
          <p>{reason || "Setu Store did not add a reason. Write to the team if you would like one."}</p>
        </div>
      </details>
    </span>
  );
}
