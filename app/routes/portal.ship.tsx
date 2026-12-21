import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { Link, useLoaderData } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { listToShip } from "../lib/portal/data.server";
import { day } from "../lib/portal/format";
import { IconPrint } from "../lib/portal/icons";
import { plural } from "../lib/portal/ui";
import { tr } from "../lib/i18n/t";

/** "What to ship": every unit still to send, oldest order first. Tick-as-you-pack; printable. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  return { ...(await listToShip(db, { shop: me.shop, vendorName: me.vendor.vendorName })), vendor: me.vendor.displayName };
};

export const meta: MetaFunction = () => [{ title: tr("What to ship · Setu Store vendor portal") }];

export default function WhatToShip() {
  const d = useLoaderData<typeof loader>();
  return (
    <>
      <div className="vp-pagehead">
        <div>
          <h1 className="vp-h1">{tr("What to ship")}</h1>
          <p className="vp-lead">
            {d.units
              ? tr("{units} across {orders}, oldest order first.", { units: plural(d.units, tr("unit"), tr("units")), orders: plural(d.orders.length, tr("order"), tr("orders")) })
              : tr("Nothing is waiting to ship.")}
          </p>
        </div>
        {d.units > 0 && (
          <button className="vp-btn vp-btn--quiet vp-noprint" type="button" onClick={() => window.print()}><IconPrint />{tr("Print pick list")}</button>
        )}
      </div>

      {d.orders.length === 0 ? (
        <div className="vp-panel vp-empty">
          <p className="vp-h3">{tr("You're all caught up")}</p>
          <p>{tr("New orders with your products will appear here as soon as they come in.")}</p>
          <p><Link to="/portal/orders">{tr("See all orders")}</Link></p>
        </div>
      ) : (
        <>
          <p className="vp-tip">{tr("Tick items as you pack them. Ticks stay on this screen only; they don't mark anything as shipped.")}</p>
          <div className="vp-pick">
            {d.orders.map((o) => (
              <section className="vp-panel" key={o.orderId} aria-labelledby={`o-${o.orderId}`}>
                <div className="vp-pick-head">
                  <Link id={`o-${o.orderId}`} to={`/portal/orders/${o.orderId}`}>{tr("Order {orderName}", { orderName: o.orderName })}</Link>
                  <span className="vp-small">{tr("Placed {createdAt}", { createdAt: day(o.createdAt) })}</span>
                </div>
                {o.items.map((i, n) => (
                  <label className="vp-pick-row" key={n}>
                    <input type="checkbox" aria-label={tr("Packed {toShip} × {title}", { toShip: i.toShip, title: i.title })} />
                    <span>
                      <span className="vp-pick-name"><b>{i.title}</b></span>
                      {i.sku && <span className="vp-small" style={{ display: "block" }}>{tr("SKU {sku}", { sku: i.sku })}</span>}
                    </span>
                    <span className="vp-units">{i.toShip}<small>{i.toShip === 1 ? tr("unit") : tr("units")}</small></span>
                  </label>
                ))}
              </section>
            ))}
          </div>
        </>
      )}
    </>
  );
}
