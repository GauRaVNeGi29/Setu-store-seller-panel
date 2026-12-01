import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isVendorShopDomain, scopesSatisfied, verifyCallbackHmac, SYNC_SCOPES } from "../app/lib/sync/oauth.server";
import { verifyWebhookHmac } from "../app/lib/sync/webhooks.server";
import { sealSecret, unsealSecret, secretHint } from "../app/lib/sync/secrets.server";

const SECRET = "shpss_test_secret";

/** A callback query signed the way Shopify signs it. */
function signedQuery(extra: Record<string, string> = {}, secret = SECRET): URLSearchParams {
  const p = new URLSearchParams({ code: "abc123", shop: "wearzing.myshopify.com", state: "st", timestamp: "1764576000", ...extra });
  const message = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  p.set("hmac", createHmac("sha256", secret).update(message).digest("hex"));
  return p;
}

describe("vendor shop domains", () => {
  it("accepts name.myshopify.com only", () => {
    expect(isVendorShopDomain("wearzing.myshopify.com")).toBe(true);
    expect(isVendorShopDomain("wear-zing2.myshopify.com")).toBe(true);
  });
  it("refuses anything else", () => {
    for (const bad of [
      "wearzing.com",
      "wearzing.myshopify.com.evil.example",
      "evil.example/wearzing.myshopify.com",
      "sub.wearzing.myshopify.com",
      "-bad.myshopify.com",
      "UPPER.myshopify.com", // callers normalise first; the check itself is strict
      "",
    ]) {
      expect(isVendorShopDomain(bad), bad).toBe(false);
    }
  });
});

describe("callback HMAC", () => {
  it("accepts Shopify's signature", () => {
    expect(verifyCallbackHmac(signedQuery(), SECRET)).toBe(true);
  });
  it("refuses a tampered query", () => {
    const p = signedQuery();
    p.set("shop", "attacker.myshopify.com");
    expect(verifyCallbackHmac(p, SECRET)).toBe(false);
  });
  it("refuses a signature from the wrong secret", () => {
    expect(verifyCallbackHmac(signedQuery({}, "other_secret"), SECRET)).toBe(false);
  });
  it("refuses a missing signature", () => {
    const p = new URLSearchParams({ code: "abc", shop: "wearzing.myshopify.com" });
    expect(verifyCallbackHmac(p, SECRET)).toBe(false);
  });
});

describe("granted scopes", () => {
  it("is satisfied by the exact read scopes", () => {
    expect(scopesSatisfied(SYNC_SCOPES, "read_products,read_inventory")).toEqual([]);
  });
  it("treats a write grant as covering its read", () => {
    expect(scopesSatisfied(SYNC_SCOPES, "write_products,read_inventory")).toEqual([]);
  });
  it("names what's missing", () => {
    expect(scopesSatisfied(SYNC_SCOPES, "read_products")).toEqual(["read_inventory"]);
  });
});

describe("webhook HMAC", () => {
  const body = JSON.stringify({ id: 1 });
  const sign = (secret: string) => createHmac("sha256", secret).update(body, "utf8").digest("base64");
  it("accepts the app's signature over the raw body", () => {
    expect(verifyWebhookHmac(body, sign(SECRET), SECRET)).toBe(true);
  });
  it("refuses another app's signature", () => {
    expect(verifyWebhookHmac(body, sign("other"), SECRET)).toBe(false);
  });
  it("refuses a changed body", () => {
    expect(verifyWebhookHmac(body + " ", sign(SECRET), SECRET)).toBe(false);
  });
});

describe("sealed secrets", () => {
  const env = { SHOPIFY_API_SECRET: "server-secret" };
  it("round-trips", () => {
    const sealed = sealSecret("shpat_token", env)!;
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("shpat_token");
    expect(unsealSecret(sealed, env)).toBe("shpat_token");
  });
  it("can't be read with another server secret or when altered", () => {
    const sealed = sealSecret("shpat_token", env)!;
    expect(unsealSecret(sealed, { SHOPIFY_API_SECRET: "changed" })).toBe(null);
    expect(unsealSecret(sealed.slice(0, -4) + "AAAA", env)).toBe(null);
    expect(unsealSecret(null, env)).toBe(null);
  });
  it("uses its own key, not the mail settings' key", async () => {
    const { seal } = await import("../app/lib/mail/config.server");
    const mailSealed = seal("shared-value", env)!;
    expect(unsealSecret(mailSealed, env)).toBe(null);
  });
  it("keeps the last four characters as the hint", () => {
    expect(secretHint("shpss_abcd1234")).toBe("1234");
  });
});
