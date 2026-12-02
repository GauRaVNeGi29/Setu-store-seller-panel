import type { PrismaClient } from "@prisma/client";
import { sealSecret, secretHint, type Env } from "./secrets.server";
import { isVendorShopDomain, normaliseShop } from "./oauth.server";

/**
 * The team's view of the per-vendor sync apps: create one when the app has
 * been made in the Dev Dashboard, see where each vendor stands, remove a
 * mistake. Secrets go in sealed and never come back out to a page.
 */

export type NewSyncApp = {
  vendorId: string;
  vendorDomain: string;
  clientId: string;
  clientSecret: string;
};

export async function createSyncApp(
  db: PrismaClient,
  shop: string,
  input: NewSyncApp,
  actor: string,
  env: Env = process.env,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const vendorDomain = normaliseShop(input.vendorDomain);
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (!isVendorShopDomain(vendorDomain)) return { ok: false, error: "The store must be a name.myshopify.com address." };
  if (!clientId || !clientSecret) return { ok: false, error: "The app's client ID and client secret are both needed." };

  const vendor = await db.vendor.findFirst({ where: { id: input.vendorId, shop } });
  if (!vendor) return { ok: false, error: "Unknown vendor." };
  if (await db.vendorSyncApp.findUnique({ where: { vendorId: vendor.id } }))
    return { ok: false, error: `${vendor.displayName} already has a sync app.` };
  if (await db.vendorSyncApp.findUnique({ where: { shop_vendorDomain: { shop, vendorDomain } } }))
    return { ok: false, error: `A sync app for ${vendorDomain} already exists.` };

  const sealed = sealSecret(clientSecret, env);
  if (!sealed) return { ok: false, error: "The server has no key to store secrets with (SHOPIFY_API_SECRET is missing)." };

  const row = await db.vendorSyncApp.create({
    data: { shop, vendorId: vendor.id, vendorDomain, clientId, clientSecretEnc: sealed, clientSecretHint: secretHint(clientSecret) },
  });
  await db.auditLog.create({
    data: { shop, actor, action: "sync.app.created", target: `vendor:${vendor.id}`, detail: { vendorDomain, clientId } },
  });
  return { ok: true, id: row.id };
}

/** Dry run (records only) or live (writes to Setu Store). Going live is the team's deliberate act. */
export async function setSyncMode(db: PrismaClient, shop: string, id: string, dryRun: boolean, actor: string): Promise<boolean> {
  const app = await db.vendorSyncApp.findFirst({ where: { id, shop } });
  if (!app) return false;
  await db.vendorSyncApp.update({ where: { id: app.id }, data: { dryRun } });
  await db.auditLog.create({
    data: { shop, actor, action: dryRun ? "sync.app.dry_run" : "sync.app.live", target: `vendor:${app.vendorId}`, detail: { vendorDomain: app.vendorDomain } },
  });
  return true;
}

export async function removeSyncApp(db: PrismaClient, shop: string, id: string, actor: string): Promise<boolean> {
  const app = await db.vendorSyncApp.findFirst({ where: { id, shop } });
  if (!app) return false;
  await db.vendorSyncApp.delete({ where: { id: app.id } });
  await db.auditLog.create({
    data: { shop, actor, action: "sync.app.removed", target: `vendor:${app.vendorId}`, detail: { vendorDomain: app.vendorDomain } },
  });
  return true;
}

/** What the Sync page shows. No secrets: only hints and states. */
export async function listSyncApps(db: PrismaClient, shop: string) {
  const apps = await db.vendorSyncApp.findMany({
    where: { shop },
    include: { vendor: { select: { vendorName: true, displayName: true } } },
    orderBy: { createdAt: "asc" },
  });
  return apps.map((a) => ({
    id: a.id,
    vendorId: a.vendorId,
    vendorName: a.vendor.displayName || a.vendor.vendorName,
    vendorDomain: a.vendorDomain,
    clientId: a.clientId,
    clientSecretHint: a.clientSecretHint,
    status: a.status,
    dryRun: a.dryRun,
    installedAt: a.installedAt?.toISOString() ?? null,
    uninstalledAt: a.uninstalledAt?.toISOString() ?? null,
    tokenGoodUntil: a.accessTokenExpiresAt?.toISOString() ?? null,
    refreshGoodUntil: a.refreshTokenExpiresAt?.toISOString() ?? null,
    grantedScopes: a.grantedScopes,
    lastAuthError: a.lastAuthError,
  }));
}

/** Vendors the team can still add a sync app for, with the store each vendor named in their brand details. */
export async function vendorsWithoutSyncApp(db: PrismaClient, shop: string) {
  const vendors = await db.vendor.findMany({
    where: { shop, syncApp: null },
    select: { id: true, vendorName: true, displayName: true, myshopifyDomain: true },
    orderBy: { displayName: "asc" },
  });
  return vendors.map((v) => ({ id: v.id, name: v.displayName || v.vendorName, domain: v.myshopifyDomain }));
}
