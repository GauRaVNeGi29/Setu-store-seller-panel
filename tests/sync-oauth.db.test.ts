import { createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { beginInstall, completeInstall, type Fetcher } from "../app/lib/sync/oauth.server";
import { refreshVendorToken, vendorAccessToken } from "../app/lib/sync/tokens.server";
import { handleUninstalled, verifyVendorWebhook } from "../app/lib/sync/webhooks.server";
import { createSyncApp, listSyncApps, removeSyncApp } from "../app/lib/sync/apps.server";
import { unsealSecret } from "../app/lib/sync/secrets.server";

const db = new PrismaClient();
const shop = "seller-panel-sync-test.myshopify.com";
const VENDOR_DOMAIN = "wearzing-test.myshopify.com";
const CLIENT_SECRET = "shpss_wearzing_secret";
const env = { SHOPIFY_API_SECRET: "server-secret-for-tests" };
const BASE = "https://portal.setustore.test";

afterAll(() => db.$disconnect());

beforeEach(async () => {
  // Also by domain: the install flow looks apps up by their store domain alone,
  // so a row left behind under any other test shop would shadow this file's app.
  await db.vendorSyncApp.deleteMany({ where: { OR: [{ shop }, { vendorDomain: VENDOR_DOMAIN }] } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
});

async function vendorWithApp() {
  const vendor = await db.vendor.create({ data: { shop, vendorName: "Wear Zing", displayName: "Wear Zing" } });
  const made = await createSyncApp(
    db, shop,
    { vendorId: vendor.id, vendorDomain: VENDOR_DOMAIN, clientId: "client_wz", clientSecret: CLIENT_SECRET },
    "admin:test", env,
  );
  if (!made.ok) throw new Error(made.error);
  return (await db.vendorSyncApp.findUniqueOrThrow({ where: { id: made.id } }));
}

/** A fake of Shopify's OAuth token endpoint and Admin API. */
function fakeShopifyAuth(opts: { tokenStatus?: number; refreshStatus?: number; scope?: string } = {}) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  let n = 0;
  const fetcher: Fetcher = async (url, init) => {
    const body = new URLSearchParams(init.body);
    calls.push({ url, body });
    if (url.includes("/admin/oauth/access_token")) {
      const refresh = body.get("grant_type") === "refresh_token";
      const status = refresh ? (opts.refreshStatus ?? 200) : (opts.tokenStatus ?? 200);
      n += 1;
      return {
        ok: status === 200,
        status,
        json: async () => ({
          access_token: `shpat_${n}`,
          scope: opts.scope ?? "read_products,read_inventory",
          expires_in: 3600,
          refresh_token: `shprt_${n}`,
          refresh_token_expires_in: 7776000,
        }),
      };
    }
    // webhookSubscriptionCreate on the vendor's Admin API
    return { ok: true, status: 200, json: async () => ({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: "gid://1" }, userErrors: [] } } }) };
  };
  return { fetcher, calls };
}

/** Walks the real begin → callback flow and returns the callback URL Shopify would send. */
async function signedCallback(state: string, secret = CLIENT_SECRET, shopDomain = VENDOR_DOMAIN) {
  const p = new URLSearchParams({ code: "code123", shop: shopDomain, state, timestamp: "1764576000" });
  const message = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  p.set("hmac", createHmac("sha256", secret).update(message).digest("hex"));
  return new URL(`${BASE}/sync/callback?${p}`);
}

const stateFrom = (authorizeUrl: string) => new URL(authorizeUrl).searchParams.get("state")!;

describe("registering vendor apps", () => {
  it("stores the secret sealed, with only a hint readable", async () => {
    const app = await vendorWithApp();
    expect(app.clientSecretEnc).not.toContain(CLIENT_SECRET);
    expect(unsealSecret(app.clientSecretEnc, env)).toBe(CLIENT_SECRET);
    expect(app.clientSecretHint).toBe(CLIENT_SECRET.slice(-4));
    const shown = await listSyncApps(db, shop);
    expect(JSON.stringify(shown)).not.toContain(CLIENT_SECRET);
  });
  it("refuses a second app for the same vendor or the same store", async () => {
    const app = await vendorWithApp();
    const again = await createSyncApp(db, shop, { vendorId: app.vendorId, vendorDomain: "other.myshopify.com", clientId: "x", clientSecret: "y" }, "admin:test", env);
    expect(again.ok).toBe(false);
    const other = await db.vendor.create({ data: { shop, vendorName: "Other", displayName: "Other" } });
    const sameStore = await createSyncApp(db, shop, { vendorId: other.id, vendorDomain: VENDOR_DOMAIN, clientId: "x", clientSecret: "y" }, "admin:test", env);
    expect(sameStore.ok).toBe(false);
  });
  it("refuses a storefront domain that isn't a myshopify address", async () => {
    const vendor = await db.vendor.create({ data: { shop, vendorName: "V", displayName: "V" } });
    const r = await createSyncApp(db, shop, { vendorId: vendor.id, vendorDomain: "wearzing.com", clientId: "x", clientSecret: "y" }, "admin:test", env);
    expect(r.ok).toBe(false);
  });
  it("can be removed", async () => {
    const app = await vendorWithApp();
    expect(await removeSyncApp(db, shop, app.id, "admin:test")).toBe(true);
    expect(await db.vendorSyncApp.findUnique({ where: { id: app.id } })).toBe(null);
  });
});

describe("the install flow", () => {
  it("begins only for a configured store, with the read scopes and a state", async () => {
    await vendorWithApp();
    // a pasted link often carries a trailing slash or the scheme; both are forgiven
    expect(await beginInstall(db, `https://${VENDOR_DOMAIN}/`, BASE)).toContain("/admin/oauth/authorize");
    const to = await beginInstall(db, VENDOR_DOMAIN, BASE);
    expect(to).toContain(`https://${VENDOR_DOMAIN}/admin/oauth/authorize`);
    const q = new URL(to!).searchParams;
    expect(q.get("scope")).toBe("read_products,read_inventory");
    expect(q.get("redirect_uri")).toBe(`${BASE}/sync/callback`);
    expect(q.get("state")).toBeTruthy();
    expect(await beginInstall(db, "unknown.myshopify.com", BASE)).toBe(null);
  });

  it("completes: asks for an expiring token and stores the pair sealed", async () => {
    const app = await vendorWithApp();
    const { fetcher, calls } = fakeShopifyAuth();
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    const r = await completeInstall(db, await signedCallback(state), fetcher, env);
    expect(r.ok).toBe(true);

    const exchange = calls.find((c) => c.url.includes("oauth/access_token"))!;
    expect(exchange.body.get("expiring")).toBe("1");
    expect(exchange.body.get("code")).toBe("code123");

    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(saved.status).toBe("installed");
    expect(saved.accessTokenEnc).not.toContain("shpat_");
    expect(unsealSecret(saved.accessTokenEnc, env)).toBe("shpat_1");
    expect(unsealSecret(saved.refreshTokenEnc, env)).toBe("shprt_1");
    expect(saved.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(saved.lastAuthError).toBe(null);
    const audit = await db.auditLog.findMany({ where: { shop, action: "sync.app.installed" } });
    expect(audit.length).toBe(1);
  });

  it("refuses a state twice, a foreign state, a bad HMAC and an unknown store", async () => {
    await vendorWithApp();
    const { fetcher } = fakeShopifyAuth();
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);

    const tampered = await signedCallback(state, "wrong-secret");
    expect(await completeInstall(db, tampered, fetcher, env)).toMatchObject({ ok: false, status: 403 });
    // the bad HMAC attempt used the state up: by design, a replayed state loses
    expect(await completeInstall(db, await signedCallback(state), fetcher, env)).toMatchObject({ ok: false, reason: "unknown or expired state" });

    const fresh = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    const ok = await completeInstall(db, await signedCallback(fresh), fetcher, env);
    expect(ok.ok).toBe(true);
    expect(await completeInstall(db, await signedCallback(fresh), fetcher, env)).toMatchObject({ ok: false, status: 403 });

    expect(await completeInstall(db, await signedCallback("st", CLIENT_SECRET, "unknown.myshopify.com"), fetcher, env)).toMatchObject({ ok: false, status: 403 });
    expect(await completeInstall(db, new URL(`${BASE}/sync/callback?shop=not-a-shop`), fetcher, env)).toMatchObject({ ok: false, status: 400 });
  });

  it("refuses when a needed scope wasn't granted", async () => {
    const app = await vendorWithApp();
    const { fetcher } = fakeShopifyAuth({ scope: "read_products" });
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    const r = await completeInstall(db, await signedCallback(state), fetcher, env);
    expect(r).toMatchObject({ ok: false, reason: "missing scopes: read_inventory" });
    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(saved.status).toBe("configured");
    expect(saved.accessTokenEnc).toBe(null);
  });
});

describe("tokens", () => {
  async function installed() {
    const app = await vendorWithApp();
    const { fetcher } = fakeShopifyAuth();
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    await completeInstall(db, await signedCallback(state), fetcher, env);
    return db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
  }

  it("uses the stored token while it's fresh", async () => {
    const app = await installed();
    const { fetcher, calls } = fakeShopifyAuth();
    const t = await vendorAccessToken(db, app, fetcher, env);
    expect(t).toMatchObject({ ok: true, accessToken: "shpat_1" });
    expect(calls.length).toBe(0);
  });

  it("refreshes an expired token and keeps the rotated pair", async () => {
    const first = await vendorWithApp();
    const { fetcher, calls } = fakeShopifyAuth(); // one fake across install and refresh, so tokens number up
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    await completeInstall(db, await signedCallback(state), fetcher, env);
    const app = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: first.id } });

    const later = () => new Date(Date.now() + 3600_000); // the access token has expired
    const t = await vendorAccessToken(db, app, fetcher, env, later);
    expect(t).toMatchObject({ ok: true, accessToken: "shpat_2" });
    const refresh = calls.at(-1)!;
    expect(refresh.body.get("grant_type")).toBe("refresh_token");
    expect(refresh.body.get("refresh_token")).toBe("shprt_1");
    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(unsealSecret(saved.refreshTokenEnc, env)).toBe("shprt_2");
  });

  it("a refused refresh means a new install is needed, and the dead pair is dropped", async () => {
    const app = await installed();
    const { fetcher } = fakeShopifyAuth({ refreshStatus: 401 });
    const t = await refreshVendorToken(db, app, fetcher, env);
    expect(t).toMatchObject({ ok: false, needsReinstall: true });
    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(saved.status).toBe("needs_reinstall");
    expect(saved.accessTokenEnc).toBe(null);
    expect(saved.refreshTokenEnc).toBe(null);
    expect(saved.lastAuthError).toContain("401");
  });

  it("a passing failure (5xx) keeps the pair and tries again later", async () => {
    const app = await installed();
    const { fetcher } = fakeShopifyAuth({ refreshStatus: 503 });
    const t = await refreshVendorToken(db, app, fetcher, env);
    expect(t).toMatchObject({ ok: false, needsReinstall: false });
    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(saved.status).toBe("installed");
    expect(unsealSecret(saved.refreshTokenEnc, env)).toBe("shprt_1");
  });
});

describe("webhooks from the vendor's store", () => {
  const headers = (body: string, secret = CLIENT_SECRET, domain = VENDOR_DOMAIN, topic = "app/uninstalled") =>
    new Headers({
      "X-Shopify-Shop-Domain": domain,
      "X-Shopify-Topic": topic,
      "X-Shopify-Hmac-Sha256": createHmac("sha256", secret).update(body, "utf8").digest("base64"),
    });

  it("verifies against the right app's secret", async () => {
    await vendorWithApp();
    const body = "{}";
    expect(await verifyVendorWebhook(db, headers(body), body, env)).toMatchObject({ ok: true, topic: "app/uninstalled" });
    expect(await verifyVendorWebhook(db, headers(body, "wrong"), body, env)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyVendorWebhook(db, headers(body, CLIENT_SECRET, "stranger.myshopify.com"), body, env)).toMatchObject({ ok: false, status: 401 });
  });

  it("an uninstall drops the tokens and is safe to repeat", async () => {
    const app = await vendorWithApp();
    const { fetcher } = fakeShopifyAuth();
    const state = stateFrom((await beginInstall(db, VENDOR_DOMAIN, BASE))!);
    await completeInstall(db, await signedCallback(state), fetcher, env);

    await handleUninstalled(db, app.id);
    await handleUninstalled(db, app.id);
    const saved = await db.vendorSyncApp.findUniqueOrThrow({ where: { id: app.id } });
    expect(saved.status).toBe("uninstalled");
    expect(saved.accessTokenEnc).toBe(null);
    expect(saved.refreshTokenEnc).toBe(null);
    const audit = await db.auditLog.findMany({ where: { shop, action: "sync.app.uninstalled" } });
    expect(audit.length).toBe(1);
  });
});
