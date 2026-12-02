import { createHmac, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { unsealSecret, type Env } from "./secrets.server";
import type { Fetcher } from "./oauth.server";

/**
 * Webhooks FROM the vendors' stores. These come signed by the per-vendor sync
 * apps, not by the portal's own app, so the portal's authenticate.webhook
 * can't check them: the signing secret is the vendor app's client secret,
 * found by the X-Shopify-Shop-Domain header and then proven by the HMAC over
 * the raw body. A header pointing at the wrong app only selects a secret the
 * signature then fails against.
 */

export function verifyWebhookHmac(rawBody: string, givenBase64: string, clientSecret: string): boolean {
  const digest = createHmac("sha256", clientSecret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest);
  const b = Buffer.from(givenBase64);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type VendorWebhook =
  | { ok: true; appId: string; shop: string; topic: string; vendorDomain: string }
  | { ok: false; status: number; reason: string };

/** Checks headers and signature; decides nothing about the topic. */
export async function verifyVendorWebhook(
  db: PrismaClient,
  headers: Headers,
  rawBody: string,
  env: Env = process.env,
): Promise<VendorWebhook> {
  const vendorDomain = (headers.get("x-shopify-shop-domain") ?? "").trim().toLowerCase();
  const topic = headers.get("x-shopify-topic") ?? "";
  const hmac = headers.get("x-shopify-hmac-sha256") ?? "";
  if (!vendorDomain || !topic || !hmac) return { ok: false, status: 401, reason: "missing webhook headers" };

  const app = await db.vendorSyncApp.findFirst({ where: { vendorDomain } });
  if (!app) return { ok: false, status: 401, reason: "no sync app for this store" };

  const secret = unsealSecret(app.clientSecretEnc, env);
  if (!secret || !verifyWebhookHmac(rawBody, hmac, secret)) return { ok: false, status: 401, reason: "invalid HMAC" };

  return { ok: true, appId: app.id, shop: app.shop, topic, vendorDomain };
}

/**
 * The vendor removed the app: drop the tokens at once and remember the state.
 * Safe to run twice (Shopify retries webhooks).
 */
export async function handleUninstalled(db: PrismaClient, appId: string, now: () => Date = () => new Date()) {
  const app = await db.vendorSyncApp.findUnique({ where: { id: appId } });
  if (!app || app.status === "uninstalled") return;
  await db.vendorSyncApp.update({
    where: { id: appId },
    data: {
      status: "uninstalled",
      uninstalledAt: now(),
      accessTokenEnc: null,
      accessTokenExpiresAt: null,
      refreshTokenEnc: null,
      refreshTokenExpiresAt: null,
      lastAuthError: null,
    },
  });
  await db.auditLog.create({
    data: { shop: app.shop, actor: "sync:webhook", action: "sync.app.uninstalled", target: `vendor:${app.vendorId}`, detail: { vendorDomain: app.vendorDomain } },
  });
}

/**
 * After an install (or on demand): make sure the vendor's store sends us the
 * topics the sync lives on. "Taken" answers mean the subscription already
 * exists - fine. A failure is reported, not fatal: the reconcile still works,
 * and install retries it.
 */
export const SYNC_WEBHOOK_TOPICS = ["APP_UNINSTALLED", "INVENTORY_LEVELS_UPDATE", "PRODUCTS_UPDATE"] as const;

export async function ensureSyncWebhooks(
  fetcher: Fetcher,
  vendorDomain: string,
  accessToken: string,
  baseUrl: string,
  apiVersion = "2026-10",
): Promise<{ ok: boolean; error?: string }> {
  const address = `${baseUrl.replace(/\/+$/, "")}/sync/webhooks`;
  const problems: string[] = [];
  for (const topic of SYNC_WEBHOOK_TOPICS) {
    const res = await fetcher(`https://${vendorDomain}/admin/api/${apiVersion}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken },
      body: JSON.stringify({
        query: `#graphql
          mutation SetuSyncWebhook($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
            webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
              webhookSubscription { id }
              userErrors { message }
            }
          }`,
        variables: { topic, sub: { callbackUrl: address, format: "JSON" } },
      }),
    });
    if (!res.ok) {
      problems.push(`${topic}: subscription failed (${res.status})`);
      continue;
    }
    const body = (await res.json()) as {
      data?: { webhookSubscriptionCreate?: { webhookSubscription?: { id: string } | null; userErrors?: { message: string }[] } };
      errors?: { message: string }[];
    };
    const errs = [...(body.errors ?? []), ...(body.data?.webhookSubscriptionCreate?.userErrors ?? [])]
      .map((e) => e.message)
      .filter((m) => !/taken/i.test(m));
    if (errs.length) problems.push(`${topic}: ${errs.join("; ")}`);
  }
  return problems.length ? { ok: false, error: problems.join(" / ") } : { ok: true };
}
