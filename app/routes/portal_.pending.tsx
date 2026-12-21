import type { LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, redirect, useLoaderData } from "react-router";
import db from "../db.server";
import { requireUser } from "../lib/portal/context.server";
import { day } from "../lib/portal/format";
import { AuthLayout, portalLinks } from "../lib/portal/ui";
import { tr } from "../lib/i18n/t";

/**
 * /portal/pending – no order data here. Either a self sign-up waiting for the
 * Setu Store team, or someone whose vendor the team has set to Needs approval.
 */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Account under review · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireUser(request);
  if (me.user.status === "active") throw redirect("/portal");
  const u = await db.vendorUser.findUnique({ where: { id: me.user.id }, select: { createdAt: true } });
  return { name: me.user.name, email: me.user.email, since: u?.createdAt.toISOString() ?? null, brand: me.reviewBrand };
};

export default function Pending() {
  const d = useLoaderData<typeof loader>();
  if (d.brand) {
    return (
      <AuthLayout
        title={tr("{brand}'s account is under review", { brand: d.brand })}
        lead={<>{tr("The Setu Store team is reviewing {brand}'s seller account. Your orders and brand details will be back here as soon as they approve it.", { brand: d.brand })}</>}
      >
        <div className="vp-panel vp-panel-body vp-summary" style={{ marginBottom: 20, position: "static" }}>
          <dl>
            <div><dt>{tr("Signed in as")}</dt><dd style={{ fontWeight: 500 }}>{d.email}</dd></div>
            <div><dt>{tr("Status")}</dt><dd><span className="vp-status vp-status--to_ship">{tr("Under review")}</span></dd></div>
          </dl>
        </div>
        <p className="vp-small">{tr("You don't need to do anything. Questions? Contact the Setu Store team.")}</p>
        <Form method="post" action="/portal/logout" className="vp-auth-alt">
          <button className="vp-btn vp-btn--quiet" type="submit">{tr("Sign out")}</button>
        </Form>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout
      title={d.name ? tr("Thanks, {name}. We're reviewing your account.", { name: d.name.split(" ")[0] }) : tr("We're reviewing your account.")}
      lead={
        <>
          {tr("The Setu Store team is checking your account. Once they approve it and link it to your products, your orders will appear here, and you can add your business and brand details on My brand.")}
        </>
      }
    >
      <div className="vp-panel vp-panel-body vp-summary" style={{ marginBottom: 20, position: "static" }}>
        <dl>
          <div><dt>{tr("Signed in as")}</dt><dd style={{ fontWeight: 500 }}>{d.email}</dd></div>
          {d.since && <div><dt>{tr("Sent")}</dt><dd style={{ fontWeight: 500 }}>{day(d.since)}</dd></div>}
          <div><dt>{tr("Status")}</dt><dd><span className="vp-status vp-status--to_ship">{tr("Under review")}</span></dd></div>
        </dl>
      </div>
      <p className="vp-small">{tr("You don't need to do anything else. Questions? Contact the Setu Store team.")}</p>
      <Form method="post" action="/portal/logout" className="vp-auth-alt">
        <button className="vp-btn vp-btn--quiet" type="submit">{tr("Sign out")}</button>
      </Form>
    </AuthLayout>
  );
}
