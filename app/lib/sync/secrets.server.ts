import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Encryption for the inventory sync's secrets: each vendor app's client
 * secret and its token pair. Same scheme as the mail settings (AES-256-GCM,
 * key derived from a server secret, "v1:<iv>:<tag>:<data>" in base64), with
 * its own derivation label so the two never share a key.
 */

export type Env = Record<string, string | undefined>;

const cipherKey = (env: Env) => {
  const secret = env.SYNC_SETTINGS_KEY || env.SHOPIFY_API_SECRET;
  return secret ? createHash("sha256").update(`setu-store-sync:${secret}`).digest() : null;
};

export function sealSecret(plain: string, env: Env = process.env): string | null {
  const key = cipherKey(env);
  if (!key) return null;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

/** The stored secret, or null when it can't be read (the server secret changed, or the value was altered). */
export function unsealSecret(sealed: string | null | undefined, env: Env = process.env): string | null {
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

export const secretHint = (plain: string) => plain.slice(-4);
