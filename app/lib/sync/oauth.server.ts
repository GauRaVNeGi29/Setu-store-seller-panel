import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import { sealSecret, unsealSecret, type Env } from "./secrets.server";

/**
 * OAuth for the inventory sync's per-vendor apps ("Setu Store Sync – <vendor>").
 *
 * These apps live on the VENDOR'S own store, not on Setu Store's, so the
 * portal's Shopify session machinery doesn't apply. The flow is the standard
 * authorization code grant for a standalone app (shopify.dev → "Authenticate a
 * standalone or API-only app", checked 1 Dec 2026):
 *
 *   1. /sync/install?shop=… → verify the shop is one we configured, mint a
 *      single-use `state`, redirect to https://{shop}/admin/oauth/authorize.
 *   2. Shopify sends the vendor back to /sync/callback?code=…&hmac=…&state=…
 *      → verify the HMAC (sorted query, HMAC-SHA256 with the app's client
 *      secret), the state and the shop → POST the code to
 *      https://{shop}/admin/oauth/access_token with expiring=1.
 *   3. Store the expiring offline token pair, encrypted. Apps created from
 *      1 Dec 2026 must use expiring tokens: the access token lasts an hour,
 *      the refresh token 90 days and is replaced on every refresh.
 *
 * Scopes are read-only. Shopify may answer a requested read_* with only the
 * matching write_* (a write grant includes its read), so the check allows that.
 */

export { SYNC_SCOPES } from "./scopes";
import { SYNC_SCOPES } from "./scopes";

const STATE_MINUTES = 10;

/** Shopify's own stores only: "name.myshopify.com", one label, no tricks. */
export function isVendorShopDomain(shop: string): boolean {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);
}

/** Lower-case, and without the stray "/" or "https://" a pasted link often carries. */
export const normaliseShop = (shop: string) => shop.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");

/** fetch, injectable so tests can fake Shopify's token endpoint. */
export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

// ---------------------------------------------------------------------------
// Callback verification
// ---------------------------------------------------------------------------

/**
 * Shopify signs the callback's query: every parameter but `hmac`, sorted,
 * joined k=v with "&", HMAC-SHA256 with the client secret, hex.
 */
export function verifyCallbackHmac(params: URLSearchParams, clientSecret: string): boolean {
  const given = params.get("hmac") ?? "";
  const message = [...params.entries()]
    .filter(([k]) => k !== "hmac")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const digest = createHmac("sha256", clientSecret).update(message).digest("hex");
  const a = Buffer.from(digest);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A write_* grant includes its read_*; treat a requested read as satisfied by its write. */
export function scopesSatisfied(requested: readonly string[], granted: string): string[] {
  const have = new Set(granted.split(",").map((s) => s.trim()).filter(Boolean));
  return requested.filter((s) => !have.has(s) && !(s.startsWith("read_") && have.has(`write_${s.slice(5)}`)));
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

// ---------------------------------------------------------------------------
// Step 1: begin the install
// ---------------------------------------------------------------------------

/** Where Shopify sends the vendor back to. Must match the redirect URL in the app's Dev Dashboard settings. */
export const callbackUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, "")}/sync/callback`;

/**
 * The authorize redirect for a configured vendor app, with a fresh single-use
 * state. Returns null when no app is configured for the shop.
 */
export async function beginInstall(
  db: PrismaClient,
  shop: string,
  baseUrl: string,
): Promise<string | null> {
  const vendorDomain = normaliseShop(shop);
  if (!isVendorShopDomain(vendorDomain)) return null;
  const app = await db.vendorSyncApp.findFirst({ where: { vendorDomain } });
  if (!app) return null;

  const state = randomBytes(24).toString("base64url");
  await db.syncOAuthState.create({
    data: {
      tokenHash: hash(state),
      appId: app.id,
      expiresAt: new Date(Date.now() + STATE_MINUTES * 60_000),
    },
  });

  const q = new URLSearchParams({
    client_id: app.clientId,
    scope: SYNC_SCOPES.join(","),
    redirect_uri: callbackUrl(baseUrl),
    state,
  });
  return `https://${vendorDomain}/admin/oauth/authorize?${q}`;
}

// ---------------------------------------------------------------------------
// Step 2: the callback
// ---------------------------------------------------------------------------

export type InstallResult =
  | { ok: true; app: VendorSyncApp; vendorName: string }
  | { ok: false; status: number; reason: string };

/**
 * Verify the callback and exchange the code for the expiring offline token
 * pair. Every failure is a refusal with a plain reason; nothing is stored
 * unless every check passed.
 */
export async function completeInstall(
  db: PrismaClient,
  url: URL,
  fetcher: Fetcher,
  env: Env = process.env,
  now: () => Date = () => new Date(),
): Promise<InstallResult> {
  const params = url.searchParams;
  const shop = normaliseShop(params.get("shop") ?? "");
  const code = params.get("code") ?? "";
  const state = params.get("state") ?? "";
  if (!isVendorShopDomain(shop)) return { ok: false, status: 400, reason: "not a Shopify store domain" };
  if (!code || !state) return { ok: false, status: 400, reason: "missing code or state" };

  const app = await db.vendorSyncApp.findFirst({ where: { vendorDomain: shop }, include: { vendor: true } });
  if (!app) return { ok: false, status: 403, reason: "no sync app is configured for this store" };

  // The state must be ours, for this app, unused and fresh. Mark it used first,
  // so a replayed callback loses the race instead of winning it.
  const used = await db.syncOAuthState.updateMany({
    where: { tokenHash: hash(state), appId: app.id, usedAt: null, expiresAt: { gt: now() } },
    data: { usedAt: now() },
  });
  if (used.count !== 1) return { ok: false, status: 403, reason: "unknown or expired state" };

  const clientSecret = unsealSecret(app.clientSecretEnc, env);
  if (!clientSecret) return { ok: false, status: 500, reason: "the app's client secret can't be read" };
  if (!verifyCallbackHmac(params, clientSecret)) return { ok: false, status: 403, reason: "invalid HMAC" };

  // Exchange the code. expiring=1: required for apps created from 1 Dec 2026.
  const res = await fetcher(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: app.clientId,
      client_secret: clientSecret,
      code,
      expiring: "1",
    }).toString(),
  });
  if (!res.ok) {
    await db.vendorSyncApp.update({ where: { id: app.id }, data: { lastAuthError: `token exchange failed (${res.status})` } });
    return { ok: false, status: 403, reason: "the token exchange was refused" };
  }
  const t = (await res.json()) as {
    access_token: string;
    scope: string;
    expires_in?: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
  };

  const missing = scopesSatisfied(SYNC_SCOPES, t.scope ?? "");
  if (missing.length) {
    await db.vendorSyncApp.update({ where: { id: app.id }, data: { lastAuthError: `missing scopes: ${missing.join(", ")}` } });
    return { ok: false, status: 403, reason: `missing scopes: ${missing.join(", ")}` };
  }

  const at = now().getTime();
  const updated = await db.vendorSyncApp.update({
    where: { id: app.id },
    data: {
      status: "installed",
      installedAt: now(),
      uninstalledAt: null,
      accessTokenEnc: sealSecret(t.access_token, env),
      accessTokenExpiresAt: t.expires_in ? new Date(at + t.expires_in * 1000) : null,
      refreshTokenEnc: t.refresh_token ? sealSecret(t.refresh_token, env) : null,
      refreshTokenExpiresAt: t.refresh_token_expires_in ? new Date(at + t.refresh_token_expires_in * 1000) : null,
      grantedScopes: t.scope ?? null,
      lastAuthError: null,
    },
  });
  await db.auditLog.create({
    data: { shop: app.shop, actor: "sync:oauth", action: "sync.app.installed", target: `vendor:${app.vendorId}`, detail: { vendorDomain: shop } },
  });
  return { ok: true, app: updated, vendorName: app.vendor.displayName || app.vendor.vendorName };
}
