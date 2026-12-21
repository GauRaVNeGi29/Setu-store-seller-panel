import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { Link, useLoaderData } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { getMyOrder } from "../lib/portal/data.server";
import { day, inr } from "../lib/portal/format";
import { IconBack, IconPrint } from "../lib/portal/icons";
import { plural, Status } from "../lib/portal/ui";
import { tr } from "../lib/i18n/t";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const order = await getMyOrder(db, { shop: me.shop, vendorName: me.vendor.vendorName }, String(params.orderId ?? ""));
  // Another vendor's order and a non-existent order look exactly the same.
  if (!order) throw new Response(tr("Order not found"), { status: 404 });
  return { order, vendor: me.vendor.displayName };
};

export const meta: MetaFunction<typeof loader> = ({ data }) => [{ title: data ? tr("Order {orderName} · Setu Store vendor portal", { orderName: data.order.orderName }) : tr("Order not found") }];

export default function OrderDetail() {
  const { order: o, vendor } = useLoaderData<typeof loader>();
  const ordered = o.lines.reduce((a, l) => a + l.quantity, 0);
  const refunded = o.lines.reduce((a, l) => a + l.refundedQuantity, 0);
  const shipped = o.lines.reduce((a, l) => a + l.shipped, 0);

  return (
    <>
      <Link className="vp-back" to="/portal/orders"><IconBack />{tr("All orders")}</Link>
      <div className="vp-pagehead">
        <div>
          <h1 className="vp-h1">{tr("Order {orderName}", { orderName: o.orderName })}</h1>
          <p className="vp-lead">{tr("Placed {createdAt}. Only your items from this order are shown.", { createdAt: day(o.createdAt) })}</p>
        </div>
        <Status value={o.status} />
      </div>

      <div className="vp-detail">
        <section className="vp-panel" aria-labelledby="items-title">
          <div className="vp-panel-head">
            <h2 className="vp-h2" id="items-title">{tr("Your items")}</h2>
            <span className="vp-small">{plural(o.lines.length, tr("product"), tr("products"))}</span>
          </div>
          <ul className="vp-items">
            {o.lines.map((l) => (
              <li className="vp-item" key={l.lineItemId}>
                <div>
                  <div className="vp-item-title">{l.title}</div>
                  <div className="vp-item-sub">
                    {[l.variantTitle, l.sku ? tr("SKU {sku}", { sku: l.sku }) : null, tr("{unitPrice} each", { unitPrice: inr(l.unitPrice) })].filter(Boolean).join(", ")}
                  </div>
                </div>
                <div className="vp-item-money">
                  {l.refundedAmount !== "0.00" && <s>{inr(l.lineTotal)}</s>}
                  {inr(l.netAmount)}
                </div>
                <div className="vp-qty">
                  <span>{tr("Ordered {quantity}", { quantity: l.quantity })}</span>
                  {l.refundedQuantity > 0 && <span>{tr("Refunded {refundedQuantity}", { refundedQuantity: l.refundedQuantity })}</span>}
                  {l.shipped > 0 && <span>{tr("Shipped {shipped}", { shipped: l.shipped })}</span>}
                  {l.toShip > 0 && <span className="is-due">{tr("To ship {toShip}", { toShip: l.toShip })}</span>}
                  {l.status === "cancelled" && <span>{tr("Cancelled")}</span>}
                </div>
              </li>
            ))}
          </ul>
        </section>

        <aside className="vp-panel vp-summary" aria-labelledby="summary-title">
          <div className="vp-panel-body">
            <h2 className="vp-h3" id="summary-title" style={{ marginBottom: 6 }}>{tr("Summary for {vendor}", { vendor })}</h2>
            <dl>
              <div><dt>{tr("Units ordered")}</dt><dd>{ordered}</dd></div>
              {refunded > 0 && <div><dt>{tr("Units refunded")}</dt><dd>{refunded}</dd></div>}
              <div><dt>{tr("Units shipped")}</dt><dd>{shipped}</dd></div>
              <div><dt>{tr("Units to ship")}</dt><dd>{o.toShip}</dd></div>
              <div className="vp-total"><dt>{tr("Your sales")}</dt><dd>{inr(o.net)}</dd></div>
            </dl>
            <button className="vp-btn vp-btn--quiet vp-noprint" type="button" onClick={() => window.print()}><IconPrint />{tr("Print order")}</button>
          </div>
        </aside>
      </div>
    </>
  );
}

export function ErrorBoundary() {
  return (
    <>
      <Link className="vp-back" to="/portal/orders"><IconBack />{tr("All orders")}</Link>
      <div className="vp-panel vp-empty">
        <h1 className="vp-h2">{tr("Order not found")}</h1>
        <p>{tr("This order doesn't exist or doesn't include your products.")}</p>
      </div>
    </>
  );
}
