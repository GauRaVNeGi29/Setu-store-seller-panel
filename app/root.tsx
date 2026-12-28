import { isRouteErrorResponse, Links, Meta, Outlet, Scripts, ScrollRestoration, useLocation, useRouteError, useRouteLoaderData } from "react-router";
import db from "./db.server";
import { ensureTexts } from "./lib/i18n/texts.server";
import { setTexts, tr } from "./lib/i18n/t";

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

/**
 * Shown in place of any page that has no error page of its own: an address
 * that doesn't exist, or a fault on the server (the database out of reach,
 * say). It never shows the technical message; that is in the server's log.
 * It loads nothing, so it works when little else does.
 */
export function ErrorBoundary() {
  const error = useRouteError();
  const inPortal = useLocation().pathname.startsWith("/portal");
  const missing = isRouteErrorResponse(error) && error.status === 404;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{missing ? tr("Page not found") : tr("Something went wrong")}</title>
      </head>
      <body style={{ margin: 0, fontFamily: "system-ui, sans-serif", color: "#1f1f1f", background: "#fff" }}>
        <main style={{ maxWidth: 480, margin: "18vh auto 0", padding: "0 20px", textAlign: "center" }}>
          <h1 style={{ fontSize: 22 }}>{missing ? tr("Page not found") : tr("Something went wrong")}</h1>
          <p style={{ fontSize: 15, lineHeight: 1.6, color: "#444" }}>
            {missing
              ? tr("There is no page at this address. The link may be old or mistyped.")
              : tr("The page couldn't be shown just now. What you saved before is safe. Wait a minute, then load the page again.")}
          </p>
          {inPortal && <p style={{ fontSize: 15 }}><a href="/portal">{tr("Go to the dashboard")}</a></p>}
        </main>
      </body>
    </html>
  );
}
