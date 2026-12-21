import type { LinksFunction, MetaFunction } from "react-router";
import { Link, useLoaderData } from "react-router";
import db from "../db.server";
import { portalTexts } from "../lib/portal/context.server";
import { DocLayout, portalLinks, termsMeta, TermsText } from "../lib/portal/ui";
import { portalLook } from "../lib/settings/look.server";
import { currentTerms } from "../lib/terms/terms.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/terms – the Seller Terms and Conditions in effect, on a page of
 * their own. Open to anyone: a seller can read them before registering, and
 * come back to them at any time.
 */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction<typeof loader> = ({ data }) => [{ title: tr("{title} · Setu Store", { title: data?.terms?.title ?? tr("Seller terms") }) }, { name: "robots", content: "noindex" }];

export const loader = async () => {
  const shop = await portalTexts();
  const [look, terms] = await Promise.all([portalLook(db, shop), currentTerms(db, shop)]);
  return { look, terms };
};

export default function TermsPage() {
  const { look, terms } = useLoaderData<typeof loader>();
  return (
    <DocLayout look={look}>
      <div className="vp-doc-card">
        {terms ? (
          <>
            <h1 className="vp-h1">{terms.title}</h1>
            <p className="vp-dialog-meta">{termsMeta(terms)}</p>
            <TermsText terms={terms} />
          </>
        ) : (
          <>
            <h1 className="vp-h1">{tr("Seller Terms and Conditions")}</h1>
            <p className="vp-lead">{tr("Setu Store hasn't published its seller terms yet.")}</p>
          </>
        )}
      </div>
      <p className="vp-small" style={{ marginTop: 18 }}><Link to="/portal/login">{tr("Go to sign in")}</Link></p>
    </DocLayout>
  );
}
