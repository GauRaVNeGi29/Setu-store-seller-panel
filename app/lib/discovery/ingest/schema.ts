/**
 * Shape and limits of what the web pixel may send to POST /api/events.
 *
 * The endpoint is public (a pixel cannot keep a secret), so everything is
 * checked here and anything unexpected is dropped rather than stored.
 * No dependency on the database or on Shopify: easy to test.
 */

export const SCHEMA_VERSION = 1;
export const MAX_BODY_BYTES = 16_000;
export const MAX_EVENTS_PER_BATCH = 20;
export const MAX_PAYLOAD_CHARS = 4_000;
export const MAX_QUERY_CHARS = 100;

/** Standard Shopify pixel events we keep, plus our own (published by the bridge script). */
export const EVENT_NAMES: ReadonlySet<string> = new Set([
  "page_viewed",
  "product_viewed",
  "collection_viewed",
  "search_submitted",
  "cart_viewed",
  "product_added_to_cart",
  "product_removed_from_cart",
  "checkout_started",
  "checkout_completed",
  "setu:search_update",
  "setu:collection_update",
  "setu:variant_selected",
  "setu:product_clicked",
  "setu:nav_clicked",
  "setu:rec_impression",
  "setu:rec_clicked",
]);

export type Utm = Partial<Record<"source" | "medium" | "campaign" | "term" | "content", string>>;

export type CleanEvent = {
  id: string;
  name: string;
  occurredAt: Date;
  visitorId: string;
  sessionId: string;
  clientId: string | null;
  customerId: bigint | null;
  path: string;
  referrer: string | null;
  utm: Utm | null;
  productId: bigint | null;
  variantId: bigint | null;
  collectionId: bigint | null;
  seller: string | null;
  query: string | null;
  payload: Record<string, unknown>;
};

export type CleanBatch = { shop: string; events: CleanEvent[]; rejected: number };

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{8,80}$/;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const SELLER_PAGE_RE = /^\/pages\/seller-profile\/([a-z0-9-]{1,80})\/?$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null;

/** "gid://shopify/Product/123", "123" or 123 → 123n. Anything else → null. */
export function toId(v: unknown): bigint | null {
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  if (typeof v !== "string") return null;
  const m = /^(?:gid:\/\/shopify\/[A-Za-z]+\/)?(\d{1,19})(?:\?.*)?$/.exec(v.trim());
  if (!m) return null;
  const n = BigInt(m[1]);
  return n > 0n && n <= 9223372036854775807n ? n : null;
}

/**
 * Search text as we are willing to keep it: trimmed, lower-cased, single
 * spaces, at most 100 characters. Text that looks like an email address or a
 * phone number is not kept at all.
 */
export function cleanQuery(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const q = v.replace(/\s+/g, " ").trim().toLowerCase().slice(0, MAX_QUERY_CHARS);
  if (!q) return null;
  if (EMAIL_RE.test(q)) return null;
  if (q.replace(/\D/g, "").length >= 9) return null;
  return q;
}

/** Page address → path only, plus campaign tags. The rest of the query string is thrown away. */
export function splitUrl(v: unknown): { path: string; utm: Utm | null } | null {
  if (typeof v !== "string" || v.length > 2_000) return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const utm: Utm = {};
  for (const key of ["source", "medium", "campaign", "term", "content"] as const) {
    const value = str(url.searchParams.get(`utm_${key}`), 100);
    if (value) utm[key] = value;
  }
  return { path: url.pathname.slice(0, 300) || "/", utm: Object.keys(utm).length ? utm : null };
}

/** Referrer → origin + path. Query strings can carry personal data, so they go. */
export function cleanReferrer(v: unknown): string | null {
  if (typeof v !== "string" || !v || v.length > 2_000) return null;
  try {
    const url = new URL(v);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return null;
  }
}

function cleanEvent(raw: unknown, now: Date): CleanEvent | null {
  if (!isObject(raw)) return null;

  const id = typeof raw.id === "string" && EVENT_ID_RE.test(raw.id) ? raw.id : null;
  const name = typeof raw.name === "string" && EVENT_NAMES.has(raw.name) ? raw.name : null;
  const visitorId = typeof raw.vid === "string" && UUID_RE.test(raw.vid) ? raw.vid : null;
  const sessionId = typeof raw.sid === "string" && UUID_RE.test(raw.sid) ? raw.sid : null;
  const where = splitUrl(raw.url);
  if (!id || !name || !visitorId || !sessionId || !where) return null;

  // A browser clock can be wrong. Keep its time only when it is believable.
  let occurredAt = now;
  if (typeof raw.ts === "string") {
    const t = Date.parse(raw.ts);
    if (Number.isFinite(t) && t <= now.getTime() + 5 * 60_000 && t >= now.getTime() - 24 * 3_600_000) {
      occurredAt = new Date(t);
    }
  }

  let payload: Record<string, unknown> = isObject(raw.data) ? raw.data : {};
  if (JSON.stringify(payload).length > MAX_PAYLOAD_CHARS) payload = { truncated: true };

  const sellerFromPath = SELLER_PAGE_RE.exec(where.path)?.[1] ?? null;
  const query = cleanQuery(payload.query);
  if ("query" in payload) {
    // The stored payload must not keep a raw copy of text we refused to keep.
    payload = { ...payload, query };
  }

  return {
    id,
    name,
    occurredAt,
    visitorId,
    sessionId,
    clientId: str(raw.cid, 80),
    customerId: toId(raw.cust),
    path: where.path,
    referrer: cleanReferrer(raw.ref),
    utm: where.utm,
    productId: toId(payload.productId),
    variantId: toId(payload.variantId),
    collectionId: toId(payload.collectionId),
    seller: str(payload.vendor, 100) ?? sellerFromPath,
    query,
    payload,
  };
}

/** Whole request body → cleaned batch, or null when it is not ours at all. */
export function parseBatch(raw: unknown, now: Date = new Date()): CleanBatch | null {
  if (!isObject(raw) || raw.v !== SCHEMA_VERSION) return null;
  const shop = typeof raw.shop === "string" ? raw.shop.trim().toLowerCase() : "";
  if (!SHOP_RE.test(shop)) return null;
  if (!Array.isArray(raw.events) || raw.events.length === 0 || raw.events.length > MAX_EVENTS_PER_BATCH) return null;

  const events: CleanEvent[] = [];
  const seen = new Set<string>();
  for (const item of raw.events) {
    const event = cleanEvent(item, now);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
  }
  return { shop, events, rejected: raw.events.length - events.length };
}
