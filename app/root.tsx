import { Links, Meta, Outlet, Scripts, ScrollRestoration, useRouteLoaderData } from "react-router";
import db from "./db.server";
import { ensureTexts } from "./lib/i18n/texts.server";
import { setTexts } from "./lib/i18n/t";

/**
 * The Setu Store team's own wording for the Vendor Panel's texts (Language /
 * Translations in the app), sent with every page so the browser shows the
 * same words the server drew. Only the texts the team changed are sent.
 * Without a portal shop there is no wording, and the built-in texts are used.
 */
export const loader = async () => {
  // eslint-disable-next-line no-undef
  const shop = (process.env.PORTAL_SHOP ?? "").trim().toLowerCase();
  if (!shop) return { texts: null, version: "0" };
  const { texts, version } = await ensureTexts(db, shop);
  return { texts, version };
};

/** Hands the wording to tr() before anything below is drawn. */
function useWording(): string {
  const data = useRouteLoaderData<typeof loader>("root");
  if (data?.texts) setTexts(data.texts);
  return data?.version ?? "0";
}

export default function App() {
  // A change of wording redraws the page, so no text is left in the old words.
  const wording = useWording();
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
        />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet key={wording} />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
