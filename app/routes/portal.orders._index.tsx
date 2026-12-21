import type { LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData, useNavigate } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { listMyOrders, type OrderFilter } from "../lib/portal/data.server";
import { day, inr } from "../lib/portal/format";
import { IconBox } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { tr } from "../lib/i18n/t";

const FILTERS: { value: OrderFilter; label: string }[] = [
  { value: "all", get label() { return tr("All"); } },
  { value: "to_ship", get label() { return tr("To ship"); } },
  { value: "shipped", get label() { return tr("Shipped"); } },
  { value: "cancelled", get label() { return tr("Cancelled"); } },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const url = new URL(request.url);
  const f = url.searchParams.get("status") as OrderFilter | null;
  const filter = FILTERS.some((x) => x.value === f) ? (f as OrderFilter) : "all";
  const page = Number(url.searchParams.get("page") ?? 1);
  const list = await listMyOrders(db, { shop: me.shop, vendorName: me.vendor.vendorName }, filter, page);
  return { ...list, filter };
};

export default function MyOrders() {
  const d = useLoaderData<typeof loader>();
  const o = d.overview;
  const navigate = useNavigate();
  const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
  const q = (status: string, page = 1) =>
    `?${new URLSearchParams({ ...(status !== "all" ? { status } : {}), ...(page > 1 ? { page: String(page) } : {}) })}`;
  const waiting = o.unitsToShip > 0;

  return (
    <>
      <section className={`vp-hero${waiting ? "" : " vp-hero--clear"}`} aria-labelledby="hero-line">
        <div>
          <p className="vp-hero-line" id="hero-line">
            {waiting ? (
              <><strong>{plural(o.unitsToShip, tr("unit"), tr("units"))}</strong>{" "}{tr("waiting to ship across")}{" "}{plural(o.openOrders, tr("order"), tr("orders"))}.</>
            ) : o.counts.all ? (
              <>{tr("Everything is shipped.")}</>
            ) : (
              <>{tr("Your orders will appear here.")}</>
            )}
          </p>
          {waiting && o.oldestOpen && <p className="vp-hero-sub">{tr("The oldest is from {oldestOpen}.", { oldestOpen: day(o.oldestOpen) })}</p>}
          <div className="vp-hero-figs">
            <div className="vp-fig"><b className="vp-num">{o.counts.all}</b><span>{tr("orders with your products")}</span></div>
            <div className="vp-fig"><b className="vp-num">{inr(o.sales)}</b><span>{tr("your sales after refunds")}</span></div>
          </div>
        </div>
        {waiting && (
          <Link className="vp-btn" to="/portal/ship"><IconBox />{tr("Open pick list")}</Link>
        )}
      </section>

      <section className="vp-panel" aria-labelledby="orders-title">
        <div className="vp-panel-head">
          <h1 className="vp-h2" id="orders-title">{tr("My orders")}</h1>
          <nav className="vp-seg" aria-label={tr("Filter orders")}>
            {FILTERS.map((f) => (
              <Link key={f.value} to={q(f.value)} aria-current={d.filter === f.value ? "true" : undefined} preventScrollReset>
                {f.label}<span className="vp-num">{o.counts[f.value]}</span>
              </Link>
            ))}
          </nav>
        </div>

        {d.orders.length === 0 ? (
          <div className="vp-empty">
            <p className="vp-h3">{d.filter === "all" ? tr("No orders yet") : tr("Nothing in this list")}</p>
            <p>
              {d.filter === "all"
                ? tr("When a retailer orders your products on Setu Store, the order appears here.")
                : <Link to="?">{tr("Show all orders")}</Link>}
            </p>
          </div>
        ) : (
          <>
            <table className="vp-table vp-table--orders">
              <caption className="vp-sr">{tr("Orders that include your products. Only your items are counted.")}</caption>
              <thead>
                <tr>
                  <th scope="col">{tr("Order")}</th>
                  <th scope="col">{tr("Date")}</th>
                  <th scope="col">{tr("Status")}</th>
                  <th scope="col" className="r">{tr("Your items")}</th>
                  <th scope="col" className="r">{tr("To ship")}</th>
                  <th scope="col" className="r">{tr("Your sales")}</th>
                </tr>
              </thead>
              <tbody>
                {d.orders.map((r) => (
                  <tr key={r.orderId} className="vp-rowlink" onClick={() => navigate(`/portal/orders/${r.orderId}`)}>
                    <td><Link className="vp-ordno" to={`/portal/orders/${r.orderId}`}>{r.orderName}</Link></td>
                    <td>{day(r.createdAt)}</td>
                    <td><Status value={r.status} /></td>
                    <td className="r">{r.status === "cancelled" ? "–" : plural(r.units, tr("unit"), tr("units"))}</td>
                    <td className="r">{r.toShip || "–"}</td>
                    <td className="r">{inr(r.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <ul className="vp-cards" aria-label={tr("Orders")}>
              {d.orders.map((r) => (
                <li key={r.orderId}>
                  <Link className="vp-card-link" to={`/portal/orders/${r.orderId}`}>
                    <b>{r.orderName}</b>
                    <Status value={r.status} />
                    <span className="vp-card-meta">
                      <span>{day(r.createdAt)}{r.status === "cancelled" ? "" : `, ${plural(r.units, tr("unit"), tr("units"))}`}{r.toShip ? tr(", {toShip} to ship", { toShip: r.toShip }) : ""}</span>
                      <strong>{inr(r.net)}</strong>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}

        {pages > 1 && (
          <div className="vp-pager">
            {d.page > 1 ? <Link to={q(d.filter, d.page - 1)}>{tr("Newer orders")}</Link> : <span />}
            <span className="vp-small">{tr("Page {page} of {pages}", { page: d.page, pages })}</span>
            {d.page < pages ? <Link to={q(d.filter, d.page + 1)}>{tr("Older orders")}</Link> : <span />}
          </div>
        )}
      </section>
      <p className="vp-small" style={{ marginTop: 14 }}>
        {tr("Your sales are your items' value after discounts and refunds, before Setu Store's commission.")}
      </p>
    </>
  );
}
