import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { catalogueOverview } from "../lib/discovery/catalogue/overview.server";
import { fullSync, syncUnderWay } from "../lib/discovery/catalogue/sync.server";
import { assertAllowedShop } from "../lib/guard.server";
import { markCatalogueStale } from "../lib/discovery/reco/catalogue.server";
import { RecoTabs } from "../lib/discovery/tabs";

/**
 * Our copy of the catalogue and how well the clean-up rules
 * cover it. The "Not placed" list is the review list for the catalogue team.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  return catalogueOverview(db, session.shop);
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  const state = await db.catalogueSync.findUnique({ where: { shop: session.shop } });
  if (syncUnderWay(state)) {
    return { started: false, message: "A sync is already running." };
  }
  // A large catalogue takes minutes: run in the background, the page polls.
  void fullSync(db, admin.graphql, session.shop)
    .then(() => markCatalogueStale(session.shop))
    .catch((e) => console.error(`[discovery] catalogue sync failed for ${session.shop}:`, (e as Error).message));
  return { started: true, message: "Sync started." };
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "never");
const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left" } as const;
const LABEL: Record<string, string> = {
  category: "Category",
  type: "Type",
  material: "Material",
  stone: "Stone",
  style: "Style",
  price_band: "Price band",
};

export default function Catalogue() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const busy = fetcher.state !== "idle" || data.sync.running;

  // While a sync runs, refresh the figures every few seconds.
  useEffect(() => {
    if (!data.sync.running && !fetcher.data?.started) return;
    const timer = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(timer);
  }, [data.sync.running, fetcher.data, revalidator]);

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="catalogue" />
      <s-section heading="Copy of the Shopify catalogue">
        <s-paragraph>
          {data.products} products copied, {data.available} of them available to recommend (active, published and in
          stock). Last full sync: {when(data.sync.lastFullSyncAt)}
          {data.sync.running ? " · a sync is running now" : ""}. Product changes arrive by themselves within seconds.
        </s-paragraph>
        {data.sync.interrupted && (
          <s-banner tone="warning">The last copy stopped part-way, most likely because the server was restarted. Start it again to finish it.</s-banner>
        )}
        {data.sync.lastError && <s-banner tone="critical">Last sync error: {data.sync.lastError}</s-banner>}
        <fetcher.Form method="post">
          <s-button type="submit" {...(busy ? { loading: true } : {})}>
            Sync the whole catalogue now
          </s-button>
        </fetcher.Form>
      </s-section>

      <s-section heading="How much of the catalogue the clean-up covers">
        <s-paragraph>
          Share of available products with at least one value. Stone is counted among jewellery only, since nothing
          else has one.
        </s-paragraph>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}>Attribute</th>
              <th style={cell}>Products</th>
              <th style={cell}>Out of</th>
              <th style={cell}>Share</th>
            </tr>
          </thead>
          <tbody>
            {data.coverage.map((row) => (
              <tr key={row.dimension}>
                <td style={cell}>{LABEL[row.dimension] ?? row.dimension}</td>
                <td style={cell}>{row.products}</td>
                <td style={cell}>
                  {row.of}
                  {row.dimension === "stone" ? " jewellery" : ""}
                </td>
                <td style={cell}>{row.percent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </s-section>

      <s-section heading="Products by category and type">
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}>Category</th>
              <th style={cell}>Type</th>
              <th style={cell}>Products</th>
            </tr>
          </thead>
          <tbody>
            {data.types.map((row) => (
              <tr key={`${row.category}/${row.type}`}>
                <td style={cell}>{row.category}</td>
                <td style={cell}>{row.type}</td>
                <td style={cell}>{row.products}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </s-section>

      <s-section heading="Products by seller">
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}>Seller</th>
              <th style={cell}>Products</th>
              <th style={cell}>Share of catalogue</th>
            </tr>
          </thead>
          <tbody>
            {data.sellers.map((row) => (
              <tr key={row.vendor}>
                <td style={cell}>{row.vendor}</td>
                <td style={cell}>{row.products}</td>
                <td style={cell}>{row.percent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </s-section>

      <s-section heading="Most common materials, stones and styles">
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={cell}>Attribute</th>
              <th style={cell}>Value</th>
              <th style={cell}>Products</th>
            </tr>
          </thead>
          <tbody>
            {data.topValues.map((row) => (
              <tr key={`${row.dimension}/${row.value}`}>
                <td style={cell}>{LABEL[row.dimension] ?? row.dimension}</td>
                <td style={cell}>{row.value}</td>
                <td style={cell}>{row.products}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </s-section>

      <s-section heading={`Not placed (${data.unplacedCount})`}>
        {data.unplaced.length === 0 ? (
          <s-paragraph>Every available product has a type.</s-paragraph>
        ) : (
          <>
            <s-paragraph>
              The rules could not tell what kind of product these are. They are still recommended by seller, category
              (when the seller filed them under jewellery) and popularity, but not by type. Showing the newest{" "}
              {data.unplaced.length}.
            </s-paragraph>
            <table style={{ borderCollapse: "collapse", width: "100%" }}>
              <thead>
                <tr>
                  <th style={cell}>Title</th>
                  <th style={cell}>Seller</th>
                  <th style={cell}>Shopify product type</th>
                </tr>
              </thead>
              <tbody>
                {data.unplaced.map((row) => (
                  <tr key={row.id}>
                    <td style={cell}>{row.title}</td>
                    <td style={cell}>{row.vendor}</td>
                    <td style={cell}>{row.rawType || "(none)"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
