/**
 * Visitor and session ids: random UUIDs kept in first-party cookies.
 * No fingerprinting: when the cookie is gone, the visitor is simply new.
 */

export const VISITOR_COOKIE = "_setu_vid";
export const SESSION_COOKIE = "_setu_sid";
export const VISITOR_MAX_AGE_S = 365 * 24 * 3600; // browsers may shorten this (Safari: about 7 days without a visit)
export const SESSION_IDLE_MS = 30 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const validUuid = (value: unknown): string | null =>
  typeof value === "string" && UUID_RE.test(value.trim()) ? value.trim() : null;

/** Random version-4 UUID. Uses the platform's generator when the sandbox offers one. */
export function uuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const visitorCookie = (id: string) =>
  `${VISITOR_COOKIE}=${id}; path=/; max-age=${VISITOR_MAX_AGE_S}; SameSite=Lax; Secure`;

export const sessionCookie = (id: string) =>
  `${SESSION_COOKIE}=${id}; path=/; max-age=${SESSION_IDLE_MS / 1000}; SameSite=Lax; Secure`;
