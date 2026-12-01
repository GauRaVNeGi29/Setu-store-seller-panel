import type { PrismaClient, VendorSyncApp } from "@prisma/client";
import { sealSecret, unsealSecret, type Env } from "./secrets.server";
import type { Fetcher } from "./oauth.server";

/**
 * A working access token for a vendor's store, refreshed when needed.
 *
 * The apps hold expiring offline tokens: the access token lasts an hour, the
 * refresh token 90 days and is replaced on every refresh (the one presented
 * stays valid until the new one is first used, so a crash between refresh and
 * save does not lock us out, and a retried refresh with the same token
 * returns the same credentials). A refresh that Shopify answers with 401
 * means the pair is dead: the vendor must click the install link again.
 */

const REFRESH_AHEAD_MS = 2 * 60_000; // refresh when less than two minutes remain

export type TokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; reason: string; needsReinstall: boolean };

export async function vendorAccessToken(
  db: PrismaClient,
  app: VendorSyncApp,
  fetcher: Fetcher,
  env: Env = process.env,
  now: () => Date = () => new Date(),
): Promise<TokenResult> {
  if (app.status === "uninstalled") return { ok: false, reason: "the vendor removed the app", needsReinstall: true };
  if (app.status === "needs_reinstall") return { ok: false, reason: "the stored tokens no longer work", needsReinstall: true };

  const current = unsealSecret(app.accessTokenEnc, env);
  const freshUntil = app.accessTokenExpiresAt ? app.accessTokenExpiresAt.getTime() - REFRESH_AHEAD_MS : 0;
  if (current && now().getTime() < freshUntil) return { ok: true, accessToken: current };

  return refreshVendorToken(db, app, fetcher, env, now);
}

export async function refreshVendorToken(
  db: PrismaClient,
  app: VendorSyncApp,
  fetcher: Fetcher,
  env: Env = process.env,
  now: () => Date = () => new Date(),
): Promise<TokenResult> {
  const refreshToken = unsealSecret(app.refreshTokenEnc, env);
  const clientSecret = unsealSecret(app.clientSecretEnc, env);
  if (!refreshToken || !clientSecret) {
    return markDead(db, app, "no readable refresh token");
  }

  const res = await fetcher(`https://${app.vendorDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: app.clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    }).toString(),
  });

  if (res.status === 401 || res.status === 400) {
    // The refresh token is expired, replaced, or revoked: only a new install helps.
    return markDead(db, app, `refresh refused (${res.status})`);
  }
  if (!res.ok) {
    // A passing problem (rate limit, 5xx): keep everything, try again next run.
    const reason = `refresh failed (${res.status})`;
    await db.vendorSyncApp.update({ where: { id: app.id }, data: { lastAuthError: reason } });
    return { ok: false, reason, needsReinstall: false };
  }

  const t = (await res.json()) as {
    access_token: string;
    expires_in?: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
  };
  const at = now().getTime();
  await db.vendorSyncApp.update({
    where: { id: app.id },
    data: {
      accessTokenEnc: sealSecret(t.access_token, env),
      accessTokenExpiresAt: t.expires_in ? new Date(at + t.expires_in * 1000) : null,
      // Every refresh returns a new refresh token; the next refresh must use it.
      ...(t.refresh_token
        ? {
            refreshTokenEnc: sealSecret(t.refresh_token, env),
            refreshTokenExpiresAt: t.refresh_token_expires_in ? new Date(at + t.refresh_token_expires_in * 1000) : null,
          }
        : {}),
      lastAuthError: null,
    },
  });
  return { ok: true, accessToken: t.access_token };
}

async function markDead(db: PrismaClient, app: VendorSyncApp, reason: string): Promise<TokenResult> {
  await db.vendorSyncApp.update({
    where: { id: app.id },
    data: { status: "needs_reinstall", lastAuthError: reason, accessTokenEnc: null, accessTokenExpiresAt: null, refreshTokenEnc: null, refreshTokenExpiresAt: null },
  });
  await db.auditLog.create({
    data: { shop: app.shop, actor: "sync:tokens", action: "sync.app.needs_reinstall", target: `vendor:${app.vendorId}`, detail: { vendorDomain: app.vendorDomain, reason } },
  });
  return { ok: false, reason, needsReinstall: true };
}
