import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { RecoSections } from "../lib/discovery/RecoSections";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { visitorPreview } from "../lib/discovery/reco/preview.server";
import { RecoTabs } from "../lib/discovery/tabs";
import { authenticate } from "../shopify.server";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One visitor: what the system has learned about them and what it would recommend. */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const preview = UUID_RE.test(params.id ?? "") ? await visitorPreview(db, session.shop, params.id!) : null;
  if (!preview) throw new Response("This visitor is not known (any more).", { status: 404 });
  return { shop: session.shop, ...preview };
};

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left", verticalAlign: "top" } as const;
const LABEL: Record<string, string> = {
  category: "Category",
  type: "Type",
  material: "Material",
  stone: "Stone",
  style: "Style",
  seller: "Seller",
  price_band: "Price band",
  keyword: "Searched for",
};

export default function Visitor() {
  const data = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const { visitor, knowledge, facts } = data;

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="visitors" />
      <s-section heading="Who">
        <s-paragraph>
          <s-link href="/app/recommendations/visitors">← All visitors</s-link>
        </s-paragraph>
        <s-paragraph>
          First seen {when(visitor.firstSeenAt)}, last seen {when(visitor.lastSeenAt)}, {visitor.events} events
          {visitor.loggedIn ? ". Logged-in customer: activity from their other browsers is included" : ""}.
        </s-paragraph>
        {visitor.isBot && <s-banner tone="warning">This visitor looks automated. Their activity is ignored.</s-banner>}
        <s-paragraph>
          The system knows {knowledge.points} points about this visitor from {knowledge.positives} actions, so{" "}
          {knowledge.personalShare}% of a list is chosen for them and the rest is popular and new products. One product
          view is 1 point, a search 2, an add to cart 4. Points halve every 7 days, and the visit in progress counts
          double.
        </s-paragraph>
        <s-button onClick={() => revalidator.revalidate()} {...(revalidator.state === "loading" ? { loading: true } : {})}>
          Refresh
        </s-button>
      </s-section>

      <s-section heading="Interests">
        {data.interests.length === 0 ? (
          <s-paragraph>Nothing yet. Page views alone say nothing: a product view, a search or a cart action does.</s-paragraph>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>Attribute</th>
                <th style={cell}>Strongest values (points)</th>
              </tr>
            </thead>
            <tbody>
              {data.interests.map((row) => (
                <tr key={row.dimension}>
                  <td style={cell}>{LABEL[row.dimension] ?? row.dimension}</td>
                  <td style={cell}>{row.values.map((v) => `${v.value} (${v.score})`).join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {facts.viewed.length > 0 && <s-paragraph>Viewed last: {facts.viewed.join(" · ")}</s-paragraph>}
        {facts.searches.length > 0 && <s-paragraph>Searched for: {facts.searches.join(" · ")}</s-paragraph>}
        {facts.cart.length > 0 && <s-paragraph>In the cart (never recommended): {facts.cart.join(" · ")}</s-paragraph>}
        {facts.purchased.length > 0 && <s-paragraph>Bought (never recommended): {facts.purchased.join(" · ")}</s-paragraph>}
      </s-section>

      <s-section heading="What they would see on the home page">
        <RecoSections sections={data.home} shop={data.shop} />
      </s-section>

      {data.product && (
        <s-section heading={`What they would see on the page of "${data.product.title}"`}>
          <RecoSections sections={data.product.sections} shop={data.shop} />
        </s-section>
      )}

      <s-section heading="Latest activity">
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}>When</th>
              <th style={cell}>What</th>
              <th style={cell}>Detail</th>
            </tr>
          </thead>
          <tbody>
            {data.activity.map((event, i) => (
              <tr key={i}>
                <td style={cell}>{when(event.at)}</td>
                <td style={cell}>{event.what}</td>
                <td style={cell}>{event.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
