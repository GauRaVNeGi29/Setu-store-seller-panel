/**
 * Cheap protections for the public ingest endpoint: an obvious-bot check on
 * the user agent, and a small in-memory rate limiter.
 *
 * The user agent and IP address are used here, for this request only. They are
 * never written to the database.
 */
import { isbot } from "isbot";

const AUTOMATION_RE = /HeadlessChrome|PhantomJS|Lighthouse|Puppeteer|Playwright|Selenium|Cypress|python-requests|curl\/|wget\/|node-fetch|axios\//i;

/** Why this user agent is treated as automated, or null for a normal browser. */
export function botReason(userAgent: string | null | undefined): string | null {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "no-user-agent";
  if (AUTOMATION_RE.test(ua)) return "automation-tool";
  if (isbot(ua)) return "known-bot";
  return null;
}

/** Fixed-window counter. One instance per limit; memory is bounded by `maxKeys`. */
export class RateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** Counts `cost` against `key`. False once the key is over its limit for this window. */
  allow(key: string, cost = 1, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      if (this.hits.size >= this.maxKeys) this.sweep(now);
      this.hits.set(key, { windowStart: now, count: cost });
      return cost <= this.limit;
    }
    entry.count += cost;
    return entry.count <= this.limit;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
    // Still full of live keys: drop the oldest half rather than grow without bound.
    if (this.hits.size >= this.maxKeys) {
      let drop = Math.floor(this.hits.size / 2);
      for (const key of this.hits.keys()) {
        if (drop-- <= 0) break;
        this.hits.delete(key);
      }
    }
  }
}

/** First address in X-Forwarded-For (set by the host's proxy), for rate limiting only. */
export function clientIp(headers: Headers): string {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}
