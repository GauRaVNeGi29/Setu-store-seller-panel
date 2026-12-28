import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { overview } from "../lib/discovery/overview.server";
import { ensurePixel } from "../lib/discovery/pixel.server";
import { RecoTabs } from "../lib/discovery/tabs";

/**
 * Recommendations, first tab: is the tracking pixel switched on, and are
 * events arriving? Opening this page also points the pixel at this server.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  assertAllowedShop(session.shop);

  // Creates the pixel on first load and re-points it when the app's address
  // changes (every `npm run dev` opens a new tunnel).
  const pixel = await ensurePixel(admin.graphql, process.env.SHOPIFY_APP_URL || "");
  const stats = await overview(db, session.shop);
  return { shop: session.shop, pixel, stats };
};

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left" } as const;

export default function Index() {
  const { shop, pixel, stats } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="tracking" />
      <s-section heading="Web pixel">
        {pixel.status === "error" ? (
          <s-banner tone="critical">The pixel could not be switched on: {pixel.message}</s-banner>
        ) : (
          <s-paragraph>
            {pixel.status === "created" && "The pixel has just been switched on. "}
            {pixel.status === "updated" && "The pixel was re-pointed at this server. "}
            {pixel.status === "unchanged" && "The pixel is on. "}
            Events from {shop} are sent to {pixel.pixel.ingestUrl}.
          </s-paragraph>
        )}
        <s-paragraph>
          Two parts are switched on in the theme editor (Online Store → Themes → Customize): the app embed
          &quot;Recommendation tracking&quot; under App embeds, and a &quot;Recommendations&quot; block on each page
          that should show a row.
        </s-paragraph>
      </s-section>

      <s-section heading="Totals">
        <s-paragraph>
          {stats.visitors} visitors ({stats.loggedInVisitors} seen logged in, {stats.botVisitors} marked as bots) ·{" "}
          {stats.sessions7d} sessions in the last 7 days · {stats.events24h} events in the last 24 hours ·{" "}
          {stats.events7d} in the last 7 days.
        </s-paragraph>
        <s-button onClick={() => revalidator.revalidate()} {...(revalidator.state !== "idle" ? { loading: true } : {})}>
          Refresh
        </s-button>
      </s-section>

      <s-section heading="Events by type, last 7 days">
        {stats.byName7d.length === 0 ? (
          <s-paragraph>No events yet. Open the storefront, accept cookies if asked, and browse a few pages.</s-paragraph>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>Event</th>
                <th style={cell}>Count</th>
              </tr>
            </thead>
            <tbody>
              {stats.byName7d.map((row) => (
                <tr key={row.name}>
                  <td style={cell}>{row.name}</td>
                  <td style={cell}>{row.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </s-section>

      <s-section heading="Latest events">
        {stats.recent.length === 0 ? (
          <s-paragraph>Nothing received yet.</s-paragraph>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>Time (IST)</th>
                <th style={cell}>Event</th>
                <th style={cell}>Visitor</th>
                <th style={cell}>Page</th>
                <th style={cell}>Detail</th>
              </tr>
            </thead>
            <tbody>
              {stats.recent.map((e) => (
                <tr key={e.id}>
                  <td style={cell}>{when(e.receivedAt)}</td>
                  <td style={cell}>{e.name}</td>
                  <td style={cell}>{e.visitor}</td>
                  <td style={cell}>{e.path}</td>
                  <td style={cell}>{e.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
