import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { RecoSections } from "../lib/discovery/RecoSections";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { newVisitorPreview, recentVisitors } from "../lib/discovery/reco/preview.server";
import { RecoTabs } from "../lib/discovery/tabs";
import { authenticate } from "../shopify.server";

/**
 * Who has been browsing, and what the engine would recommend to them.
 * For the team only: sellers never see this, and nothing here is logged.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const [visitors, preview] = await Promise.all([recentVisitors(db, session.shop), newVisitorPreview(db, session.shop)]);
  return { shop: session.shop, visitors, preview };
};

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left" } as const;

export default function Visitors() {
  const { shop, visitors, preview } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="visitors" />
      <s-section heading="Recent visitors">
        <s-paragraph>
          Each row is one browser that accepted tracking. Browse the store, come back and press Refresh: the top row is
          you. Open it to see the interests the system has picked up and what it would recommend.
        </s-paragraph>
        <s-button onClick={() => revalidator.revalidate()} {...(revalidator.state === "loading" ? { loading: true } : {})}>
          Refresh
        </s-button>
        {visitors.length === 0 ? (
          <s-paragraph>No visitors yet.</s-paragraph>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>Last seen</th>
                <th style={cell}>First seen</th>
                <th style={cell}>Events</th>
                <th style={cell}>Notes</th>
                <th style={cell}></th>
              </tr>
            </thead>
            <tbody>
              {visitors.map((visitor) => (
                <tr key={visitor.id}>
                  <td style={cell}>{when(visitor.lastSeenAt)}</td>
                  <td style={cell}>{when(visitor.firstSeenAt)}</td>
                  <td style={cell}>{visitor.events}</td>
                  <td style={cell}>{[visitor.loggedIn ? "logged-in customer" : "", visitor.isBot ? "looks automated, ignored" : ""].filter(Boolean).join(", ")}</td>
                  <td style={cell}>
                    <s-link href={`/app/recommendations/visitors/${visitor.id}`}>Interests and recommendations</s-link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </s-section>

      <s-section heading="What a first-time visitor would see on the home page">
        <s-paragraph>
          With nothing known about a visitor, the lists hold popular and new products, the best first. Products that
          are equally good change places from day to day and between visitors.
        </s-paragraph>
        <RecoSections sections={preview} shop={shop} />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
