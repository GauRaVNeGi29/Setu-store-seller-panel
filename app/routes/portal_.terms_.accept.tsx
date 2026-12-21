import type { ActionFunctionArgs, LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { clientIp, getIdentity, readSessionToken } from "../lib/portal/auth.server";
import { portalTexts } from "../lib/portal/context.server";
import { DocLayout, portalLinks, termsMeta, TermsText } from "../lib/portal/ui";
import { portalLook } from "../lib/settings/look.server";
import { acceptTerms, currentTerms, owesAcceptance } from "../lib/terms/terms.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/terms/accept – someone who already has an account is brought here
 * when they sign in and there are Seller Terms and Conditions they haven't
 * accepted. Nothing else in the portal opens until they accept or sign out.
 */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Seller terms · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

/** The signed-in, approved person who owes an acceptance; anyone else is sent where they belong. */
async function who(request: Request) {
  const shop = await portalTexts();
  const me = await getIdentity(db, shop, readSessionToken(request));
  if (!me) throw redirect("/portal/login");
  if (me.user.status !== "active") throw redirect("/portal/pending");
  if (me.teamViewer || !(await owesAcceptance(db, shop, me.user.termsVersion))) throw redirect("/portal");
  return { shop, me };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop, me } = await who(request);
  const [look, terms] = await Promise.all([portalLook(db, shop), currentTerms(db, shop)]);
  if (!terms) throw redirect("/portal");
  return { look, terms, returning: me.user.termsVersion !== null, name: me.user.name };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, me } = await who(request);
  const form = await request.formData();
  if (form.get("accept") !== "on") return { error: tr("Tick the box to accept the terms.") };
  const r = await acceptTerms(db, shop, me.user.id, Number(form.get("termsVersion")), "sign-in", { ip: clientIp(request), userAgent: request.headers.get("user-agent") });
  if (!r.ok) return { error: tr("The terms were updated a moment ago. Please read this version and accept it.") };
  return redirect("/portal");
};

export default function AcceptTerms() {
  const { look, terms, returning } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  return (
    <DocLayout look={look}>
      <div className="vp-doc-card">
        <h1 className="vp-h1">{terms.title}</h1>
        <p className="vp-dialog-meta">{termsMeta(terms)}</p>
        <p className="vp-msg vp-msg--ok vp-doc-note" role="status">
          {returning
            ? tr("Setu Store has updated its seller terms. Please read the new version and accept it to carry on.")
            : tr("Please read Setu Store's seller terms and accept them to carry on.")}
        </p>
        <TermsText terms={terms} />
        {data?.error && <p className="vp-msg vp-msg--error" role="alert" style={{ marginTop: 20 }}>{data.error}</p>}
        <div className="vp-doc-accept">
          <Form method="post" action="/portal/logout" className="vp-small">
            <button className="vp-btn vp-btn--text" type="submit">{tr("Sign out")}</button>
          </Form>
          <Form method="post" style={{ display: "contents" }}>
            <input type="hidden" name="termsVersion" value={terms.version} />
            <label style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 14 }}>
              <input type="checkbox" name="accept" value="on" required style={{ width: 20, height: 20, accentColor: "var(--green)" }} />
              {tr("I have read and accept these terms")}
            </label>
            <button className="vp-btn" type="submit" disabled={busy}>{busy ? tr("Saving…") : tr("Accept and continue")}</button>
          </Form>
        </div>
      </div>
    </DocLayout>
  );
}
