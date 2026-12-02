import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

/**
 * Google reCAPTCHA v3 on the portal's sign-in and registration pages.
 *
 * The team saves the site key and secret on the Settings page (the secret
 * sealed, same scheme as the mail settings, its own key label). Both keys
 * saved = on; either missing = off, so development and tests run without it.
 *
 * v3 is invisible: the page fetches a token when the form is sent, and the
 * server asks Google for a verdict (a score from 0 to 1 and the action name).
 * Below the threshold, or with a stale/foreign token, the attempt is refused
 * with a plain message. If GOOGLE ITSELF can't be reached, the attempt is
 * allowed: a captcha outage must not lock every seller out of their orders.
 */

export const CAPTCHA_THRESHOLD = 0.5;
export const CAPTCHA_ACTIONS = { login: "portal_login", signup: "portal_signup" } as const;

const VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

type Env = Record<string, string | undefined>;

const cipherKey = (env: Env) => {
  const secret = env.CAPTCHA_SETTINGS_KEY || env.SHOPIFY_API_SECRET;
  return secret ? createHash("sha256").update(`setu-portal-captcha:${secret}`).digest() : null;
};

export function sealCaptchaSecret(plain: string, env: Env = process.env): string | null {
  const key = cipherKey(env);
  if (!key) return null;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

function unseal(sealed: string | null | undefined, env: Env): string | null {
  const key = cipherKey(env);
  const [v, iv, tag, data] = (sealed ?? "").split(":");
  if (!key || v !== "v1" || !iv || !tag || !data) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** The site key for the pages, or null when the captcha is off. */
export async function captchaSiteKey(db: PrismaClient, shop: string): Promise<string | null> {
  const s = await db.portalSetting.findUnique({ where: { shop }, select: { recaptchaSiteKey: true, recaptchaSecretEnc: true } });
  return s?.recaptchaSiteKey && s.recaptchaSecretEnc ? s.recaptchaSiteKey : null;
}

export type CaptchaSettings = {
  siteKey: string | null;
  secretHint: string | null;
  enabled: boolean;
  secretUnreadable: boolean; // saved under a server secret that has since changed
};

export async function captchaSettings(db: PrismaClient, shop: string, env: Env = process.env): Promise<CaptchaSettings> {
  const s = await db.portalSetting.findUnique({
    where: { shop },
    select: { recaptchaSiteKey: true, recaptchaSecretEnc: true, recaptchaSecretHint: true },
  });
  return {
    siteKey: s?.recaptchaSiteKey ?? null,
    secretHint: s?.recaptchaSecretHint ?? null,
    enabled: !!(s?.recaptchaSiteKey && s.recaptchaSecretEnc),
    secretUnreadable: !!s?.recaptchaSecretEnc && unseal(s.recaptchaSecretEnc, env) === null,
  };
}

/**
 * Save or clear the keys. An empty secret keeps the one already saved (so the
 * site key can be corrected without retyping the secret); `remove` clears
 * both and switches the captcha off.
 */
export async function saveCaptcha(
  db: PrismaClient,
  shop: string,
  input: { siteKey: string; secret: string; remove?: boolean },
  actor: string,
  env: Env = process.env,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const existing = await db.portalSetting.findUnique({ where: { shop }, select: { recaptchaSecretEnc: true } });

  if (input.remove) {
    await db.portalSetting.upsert({
      where: { shop },
      create: { shop, updatedBy: actor },
      update: { recaptchaSiteKey: null, recaptchaSecretEnc: null, recaptchaSecretHint: null, updatedBy: actor },
    });
    await db.auditLog.create({ data: { shop, actor, action: "settings.captcha.cleared", target: "settings", detail: {} } });
    return { ok: true, message: "reCAPTCHA is off. The sign-in pages work without it." };
  }

  const siteKey = input.siteKey.trim();
  const secret = input.secret.trim();
  if (!siteKey) return { ok: false, error: "The site key is needed." };
  if (siteKey.length > 100 || /\s/.test(siteKey)) return { ok: false, error: "That doesn't look like a reCAPTCHA site key." };
  if (!secret && !existing?.recaptchaSecretEnc) return { ok: false, error: "The secret key is needed the first time." };
  if (secret && (secret.length > 100 || /\s/.test(secret))) return { ok: false, error: "That doesn't look like a reCAPTCHA secret key." };

  const sealed = secret ? sealCaptchaSecret(secret, env) : undefined;
  if (secret && !sealed) return { ok: false, error: "The server has no key to store secrets with (SHOPIFY_API_SECRET is missing)." };

  await db.portalSetting.upsert({
    where: { shop },
    create: { shop, recaptchaSiteKey: siteKey, recaptchaSecretEnc: sealed, recaptchaSecretHint: secret ? secret.slice(-4) : null, updatedBy: actor },
    update: { recaptchaSiteKey: siteKey, ...(secret ? { recaptchaSecretEnc: sealed, recaptchaSecretHint: secret.slice(-4) } : {}), updatedBy: actor },
  });
  await db.auditLog.create({ data: { shop, actor, action: "settings.captcha.saved", target: "settings", detail: { siteKey } } });
  return { ok: true, message: "reCAPTCHA is on for the sign-in and registration pages." };
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

export type CaptchaFetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export type CaptchaVerdict = { ok: true } | { ok: false; error: string };

const REFUSED = "We couldn't confirm you're not a robot. Please reload the page and try again.";

export async function verifyCaptcha(
  db: PrismaClient,
  shop: string,
  input: { token: string; action: keyof typeof CAPTCHA_ACTIONS; ip?: string | null },
  fetcher: CaptchaFetcher = fetch as unknown as CaptchaFetcher,
  env: Env = process.env,
): Promise<CaptchaVerdict> {
  const s = await db.portalSetting.findUnique({ where: { shop }, select: { recaptchaSiteKey: true, recaptchaSecretEnc: true } });
  if (!s?.recaptchaSiteKey || !s.recaptchaSecretEnc) return { ok: true }; // captcha off

  const secret = unseal(s.recaptchaSecretEnc, env);
  if (!secret) {
    // Saved under a server secret that has since changed: the team must re-save
    // the key. Sellers aren't locked out over our configuration problem.
    console.error("[captcha] the stored secret can't be read; letting the attempt through");
    return { ok: true };
  }
  const token = (input.token ?? "").trim();
  if (!token || token.length > 5000) return { ok: false, error: REFUSED };

  try {
    const res = await fetcher(VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, ...(input.ip ? { remoteip: input.ip } : {}) }).toString(),
    });
    if (!res.ok) {
      console.error(`[captcha] Google answered ${res.status}; letting the attempt through`);
      return { ok: true };
    }
    const body = (await res.json()) as { success?: boolean; score?: number; action?: string };
    if (!body.success) return { ok: false, error: REFUSED };
    if (typeof body.score === "number" && body.score < CAPTCHA_THRESHOLD) return { ok: false, error: REFUSED };
    if (body.action && body.action !== CAPTCHA_ACTIONS[input.action]) return { ok: false, error: REFUSED };
    return { ok: true };
  } catch {
    console.error("[captcha] Google couldn't be reached; letting the attempt through");
    return { ok: true };
  }
}
