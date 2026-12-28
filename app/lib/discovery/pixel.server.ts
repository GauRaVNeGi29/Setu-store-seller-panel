/**
 * Switches the web pixel on for the shop and keeps it pointed at this server.
 *
 * A web pixel extension does nothing until the app creates a "web pixel"
 * record with its settings. Our only setting is `ingestUrl`: where the pixel
 * posts events. During development that address changes each time
 * `npm run dev` opens a new tunnel, so the status page calls `ensurePixel`
 * on every load.
 */

type Graphql = (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;

export type PixelState = { id: string; ingestUrl: string | null };
export type EnsureResult = { status: "created" | "updated" | "unchanged"; pixel: PixelState } | { status: "error"; message: string };

function readSettings(settings: unknown): string | null {
  let value = settings;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const url = (value as { ingestUrl?: unknown } | null)?.ingestUrl;
  return typeof url === "string" ? url : null;
}

/** The shop's pixel record for this app, or null when it has not been created. */
export async function readPixel(graphql: Graphql): Promise<PixelState | null> {
  try {
    const response = await graphql(`#graphql
      query DiscoveryPixel { webPixel { id settings } }`);
    const body = (await response.json()) as { data?: { webPixel?: { id: string; settings: unknown } | null } };
    const pixel = body.data?.webPixel;
    return pixel ? { id: pixel.id, ingestUrl: readSettings(pixel.settings) } : null;
  } catch {
    // Shopify answers this query with an error, not null, when no pixel exists.
    return null;
  }
}

export async function ensurePixel(graphql: Graphql, ingestUrl: string): Promise<EnsureResult> {
  const wanted = ingestUrl.replace(/\/+$/, "");
  if (!/^https:\/\//.test(wanted)) return { status: "error", message: "The app has no public https address yet." };

  const current = await readPixel(graphql);
  if (current?.ingestUrl === wanted) return { status: "unchanged", pixel: current };

  const settings = JSON.stringify({ ingestUrl: wanted });
  try {
    if (!current) {
      const response = await graphql(
        `#graphql
        mutation DiscoveryPixelCreate($webPixel: WebPixelInput!) {
          webPixelCreate(webPixel: $webPixel) { userErrors { field message } webPixel { id settings } }
        }`,
        { variables: { webPixel: { settings } } },
      );
      const body = (await response.json()) as {
        data?: { webPixelCreate?: { userErrors: { message: string }[]; webPixel: { id: string } | null } };
      };
      const result = body.data?.webPixelCreate;
      if (!result?.webPixel) return { status: "error", message: result?.userErrors.map((e) => e.message).join("; ") || "Shopify did not create the pixel." };
      return { status: "created", pixel: { id: result.webPixel.id, ingestUrl: wanted } };
    }

    const response = await graphql(
      `#graphql
      mutation DiscoveryPixelUpdate($id: ID!, $webPixel: WebPixelInput!) {
        webPixelUpdate(id: $id, webPixel: $webPixel) { userErrors { field message } webPixel { id settings } }
      }`,
      { variables: { id: current.id, webPixel: { settings } } },
    );
    const body = (await response.json()) as {
      data?: { webPixelUpdate?: { userErrors: { message: string }[]; webPixel: { id: string } | null } };
    };
    const result = body.data?.webPixelUpdate;
    if (!result?.webPixel) return { status: "error", message: result?.userErrors.map((e) => e.message).join("; ") || "Shopify did not update the pixel." };
    return { status: "updated", pixel: { id: result.webPixel.id, ingestUrl: wanted } };
  } catch (e) {
    return { status: "error", message: (e as Error).message };
  }
}
