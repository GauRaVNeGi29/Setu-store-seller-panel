import type { Config } from "@react-router/dev/config";

/**
 * React Router refuses a form that comes from another site: it compares the
 * page's address with the address the request arrived at. `npm run dev` is
 * reached through the Shopify CLI's https tunnel, while the server behind it
 * sees http, so the tunnel's own address is allowed here by name. The hosted
 * app doesn't need this (server.mjs).
 */
const own = (() => {
  try {
    return new URL(process.env.SHOPIFY_APP_URL || process.env.HOST || "").host;
  } catch {
    return "";
  }
})();

export default {
  allowedActionOrigins: own ? [own] : [],
} satisfies Config;
