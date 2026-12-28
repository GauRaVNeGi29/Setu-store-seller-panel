import { describe, expect, it } from "vitest";
import { botReason, clientIp, RateLimiter } from "../../app/lib/discovery/ingest/guards";

describe("botReason", () => {
  it("lets ordinary browsers through", () => {
    for (const ua of [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    ]) {
      expect(botReason(ua)).toBeNull();
    }
  });
  it("catches crawlers, automation tools and missing user agents", () => {
    expect(botReason("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe("known-bot");
    expect(botReason("Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0 Safari/537.36")).toBe("automation-tool");
    expect(botReason("python-requests/2.32")).toBe("automation-tool");
    expect(botReason("")).toBe("no-user-agent");
    expect(botReason(null)).toBe("no-user-agent");
  });
});

describe("RateLimiter", () => {
  it("allows up to the limit in a window, then refuses", () => {
    const limiter = new RateLimiter(3, 1000);
    expect([1, 2, 3, 4].map(() => limiter.allow("a", 1, 0))).toEqual([true, true, true, false]);
    expect(limiter.allow("b", 1, 0)).toBe(true); // other keys unaffected
  });
  it("starts again in the next window", () => {
    const limiter = new RateLimiter(1, 1000);
    expect(limiter.allow("a", 1, 0)).toBe(true);
    expect(limiter.allow("a", 1, 500)).toBe(false);
    expect(limiter.allow("a", 1, 1000)).toBe(true);
  });
  it("counts a batch by its size", () => {
    const limiter = new RateLimiter(10, 1000);
    expect(limiter.allow("a", 8, 0)).toBe(true);
    expect(limiter.allow("a", 8, 0)).toBe(false);
  });
  it("does not grow without bound", () => {
    const limiter = new RateLimiter(1, 1000, 100);
    for (let i = 0; i < 1000; i++) limiter.allow(`k${i}`, 1, 0);
    expect((limiter as unknown as { hits: Map<string, unknown> }).hits.size).toBeLessThanOrEqual(100);
  });
});

describe("clientIp", () => {
  it("takes the first forwarded address", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }))).toBe("203.0.113.7");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});
