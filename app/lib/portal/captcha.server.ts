import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { tr } from "../i18n/t";

/**
 * Google reCAPTCHA on the portal's sign-in and registration pages.
 *
 * The team saves the site key and secret on the Settings page (the secret
 * sealed, same scheme as the mail settings, its own key label) and chooses
 * the version. Both keys saved = on; either missing = off, so development
 * and tests run without it.
 *
 *  - v2 shows the "I'm not a robot" box; Google answers pass or fail.
 *  - v3 is invisible: the page fetches a token when the form is sent, and
 *    Google answers with a score (refused below the threshold) and the
 *    action name (refused when it isn't ours).
 *
 * Either way the server asks Google for the verdict; a stale or foreign
 * token is refused with a plain message. If GOOGLE ITSELF can't be reached,
 * the attempt is allowed: a captcha outage must not lock sellers out.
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

export type CaptchaVersion = "v2" | "v3";

/** What the sign-in pages need: the site key and version, or null when off. */
export async function captchaForPages(db: PrismaClient, shop: string): Promise<{ siteKey: string; version: CaptchaVersion } | null> {
  const s = await db.portalSetting.findUnique({
    where: { shop },
    select: { recaptchaSiteKey: true, recaptchaSecretEnc: true, recaptchaVersion: true },
  });
  return s?.recaptchaSiteKey && s.recaptchaSecretEnc ? { siteKey: s.recaptchaSiteKey, version: s.recaptchaVersion } : null;
}

export type CaptchaSettings = {
  siteKey: string | null;
  secretHint: string | null;
  version: CaptchaVersion;
  enabled: boolean;
  secretUnreadable: boolean; // saved under a server secret that has since changed
};

export async function captchaSettings(db: PrismaClient, shop: string, env: Env = process.env): Promise<CaptchaSettings> {
  const s = await db.portalSetting.findUnique({
    where: { shop },
    select: { recaptchaSiteKey: true, recaptchaSecretEnc: true, recaptchaSecretHint: true, recaptchaVersion: true },
  });
  return {
    siteKey: s?.recaptchaSiteKey ?? null,
    secretHint: s?.recaptchaSecretHint ?? null,
    version: s?.recaptchaVersion ?? "v3",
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
  input: { siteKey: string; secret: string; version?: string; remove?: boolean },
  actor: string,
  env: Env = process.env,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const existing = await db.portalSetting.findUnique({ where: { shop }, select: { recaptchaSecretEnc: true, recaptchaVersion: true } });
  const version = (input.version ?? existing?.recaptchaVersion ?? "v3") as CaptchaVersion;
  if (version !== "v2" && version !== "v3") return { ok: false, error: "Choose v2 or v3." };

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
    create: { shop, recaptchaSiteKey: siteKey, recaptchaSecretEnc: sealed, recaptchaSecretHint: secret ? secret.slice(-4) : null, recaptchaVersion: version, updatedBy: actor },
    update: { recaptchaSiteKey: siteKey, recaptchaVersion: version, ...(secret ? { recaptchaSecretEnc: sealed, recaptchaSecretHint: secret.slice(-4) } : {}), updatedBy: actor },
  });
  await db.auditLog.create({ data: { shop, actor, action: "settings.captcha.saved", target: "settings", detail: { siteKey, version } } });
  return { ok: true, message: `reCAPTCHA ${version} is on for the sign-in and registration pages.` };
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

const refused = (version: CaptchaVersion) =>
  version === "v2"
    ? tr("Please tick \"I'm not a robot\" and try again.")
    : tr("We couldn't confirm you're not a robot. Please reload the page and try again.");

export async function verifyCaptcha(
  db: PrismaClient,
  shop: string,
  input: { token: string; action: keyof typeof CAPTCHA_ACTIONS; ip?: string | null },
  fetcher: CaptchaFetcher = fetch as unknown as CaptchaFetcher,
  env: Env = process.env,
): Promise<CaptchaVerdict> {
  const s = await db.portalSetting.findUnique({ where: { shop }, select: { recaptchaSiteKey: true, recaptchaSecretEnc: true, recaptchaVersion: true } });
  if (!s?.recaptchaSiteKey || !s.recaptchaSecretEnc) return { ok: true }; // captcha off
  const version = s.recaptchaVersion;

  const secret = unseal(s.recaptchaSecretEnc, env);
  if (!secret) {
    // Saved under a server secret that has since changed: the team must re-save
    // the key. Sellers aren't locked out over our configuration problem.
    console.error("[captcha] the stored secret can't be read; letting the attempt through");
    return { ok: true };
  }
  const token = (input.token ?? "").trim();
  if (!token || token.length > 5000) return { ok: false, error: refused(version) };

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
    if (!body.success) return { ok: false, error: refused(version) };
    // Score and action exist only in v3 answers; v2 is pass or fail.
    if (typeof body.score === "number" && body.score < CAPTCHA_THRESHOLD) return { ok: false, error: refused(version) };
    if (body.action && body.action !== CAPTCHA_ACTIONS[input.action]) return { ok: false, error: refused(version) };
    return { ok: true };
  } catch {
    console.error("[captcha] Google couldn't be reached; letting the attempt through");
    return { ok: true };
  }
}
