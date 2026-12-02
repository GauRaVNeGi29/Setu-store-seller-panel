import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captchaForPages, captchaSettings, saveCaptcha, sealCaptchaSecret, verifyCaptcha, type CaptchaFetcher } from "../app/lib/portal/captcha.server";

vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: "team@setustore.test" } } }, admin: { graphql: async () => new Response("{}") } }) },
}));
const loginPage = await import("../app/routes/portal_.login");
const signupPage = await import("../app/routes/portal_.signup");

// Sealing needs a server secret; the shared test env has none, so this file
// brings its own and takes it away again.
const hadSecret = process.env.SHOPIFY_API_SECRET;
process.env.SHOPIFY_API_SECRET = hadSecret || "captcha-test-server-secret";

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com"; // PORTAL_SHOP, so the real pages can be used
const ADMIN = "admin:team@setustore.test";
const SITE = "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI";
const SECRET = "6LeIxAcTAAAAAGG-vFI1TnRWxMZNFuojJ4WifJWe";

async function cleanup() {
  await db.portalSetting.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  if (!hadSecret) delete process.env.SHOPIFY_API_SECRET;
  await db.$disconnect();
});

const enable = () => saveCaptcha(db, shop, { siteKey: SITE, secret: SECRET }, ADMIN);

/** Google's verify endpoint, scripted. */
const google = (answer: { success: boolean; score?: number; action?: string } | "down" | "unreachable") => {
  const calls: URLSearchParams[] = [];
  const fetcher: CaptchaFetcher = async (_url, init) => {
    calls.push(new URLSearchParams(init.body));
    if (answer === "unreachable") throw new Error("network");
    if (answer === "down") return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answer };
  };
  return { fetcher, calls };
};

const post = (path: string, fields: Record<string, string>) =>
  new Request(`https://portal.test${path}`, { method: "POST", body: new URLSearchParams(fields) });
const args = (request: Request) => ({ request, params: {}, context: {} }) as never;

describe("the keys on the Settings page", () => {
  it("saves both keys sealed, switches on, and the secret never comes back out", async () => {
    expect(await enable()).toMatchObject({ ok: true });
    const s = await captchaSettings(db, shop);
    expect(s).toMatchObject({ enabled: true, siteKey: SITE, secretHint: SECRET.slice(-4), secretUnreadable: false });
    const row = await db.portalSetting.findUniqueOrThrow({ where: { shop } });
    expect(row.recaptchaSecretEnc).not.toContain(SECRET);
    expect(await captchaForPages(db, shop)).toEqual({ siteKey: SITE, version: "v3" });
    expect(await db.auditLog.count({ where: { shop, action: "settings.captcha.saved" } })).toBe(1);
  });

  it("needs both keys the first time; later the site key can change without retyping the secret", async () => {
    expect(await saveCaptcha(db, shop, { siteKey: SITE, secret: "" }, ADMIN)).toMatchObject({ ok: false });
    expect(await saveCaptcha(db, shop, { siteKey: "", secret: SECRET }, ADMIN)).toMatchObject({ ok: false });
    await enable();
    expect(await saveCaptcha(db, shop, { siteKey: SITE + "x", secret: "" }, ADMIN)).toMatchObject({ ok: true });
    expect((await captchaForPages(db, shop))?.siteKey).toBe(SITE + "x");
  });

  it("remove switches it off and forgets the keys", async () => {
    await enable();
    expect(await saveCaptcha(db, shop, { siteKey: "", secret: "", remove: true }, ADMIN)).toMatchObject({ ok: true });
    expect(await captchaForPages(db, shop)).toBe(null);
    const row = await db.portalSetting.findUniqueOrThrow({ where: { shop } });
    expect(row.recaptchaSecretEnc).toBe(null);
  });

  it("a secret sealed under another server secret is reported, and attempts pass", async () => {
    await enable();
    const foreign = sealCaptchaSecret(SECRET, { SHOPIFY_API_SECRET: "another-server" })!;
    await db.portalSetting.update({ where: { shop }, data: { recaptchaSecretEnc: foreign } });
    expect((await captchaSettings(db, shop)).secretUnreadable).toBe(true);
    const g = google({ success: false });
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, g.fetcher)).toMatchObject({ ok: true });
    expect(g.calls.length).toBe(0); // Google is never asked with an unreadable secret
  });
});

describe("the verdict", () => {
  it("off = everything passes, and Google is never asked", async () => {
    const g = google({ success: true, score: 0 });
    expect(await verifyCaptcha(db, shop, { token: "", action: "login" }, g.fetcher)).toMatchObject({ ok: true });
    expect(g.calls.length).toBe(0);
  });

  it("on: a good score passes; the secret, token and ip go to Google", async () => {
    await enable();
    const g = google({ success: true, score: 0.9, action: "portal_login" });
    const r = await verifyCaptcha(db, shop, { token: "tok", action: "login", ip: "1.2.3.4" }, g.fetcher);
    expect(r).toMatchObject({ ok: true });
    expect(g.calls[0].get("secret")).toBe(SECRET);
    expect(g.calls[0].get("response")).toBe("tok");
    expect(g.calls[0].get("remoteip")).toBe("1.2.3.4");
  });

  it("refuses: a missing token, a failed check, a low score, the wrong action", async () => {
    await enable();
    expect(await verifyCaptcha(db, shop, { token: "", action: "login" }, google({ success: true }).fetcher)).toMatchObject({ ok: false });
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, google({ success: false }).fetcher)).toMatchObject({ ok: false });
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, google({ success: true, score: 0.1 }).fetcher)).toMatchObject({ ok: false });
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, google({ success: true, score: 0.9, action: "portal_signup" }).fetcher)).toMatchObject({ ok: false });
  });

  it("lets attempts through when Google is down or unreachable (never lock sellers out over an outage)", async () => {
    await enable();
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, google("down").fetcher)).toMatchObject({ ok: true });
    expect(await verifyCaptcha(db, shop, { token: "t", action: "login" }, google("unreachable").fetcher)).toMatchObject({ ok: true });
  });
});

describe("on the real pages", () => {
  it("with the captcha on, a form sent without a token is refused before any password check", async () => {
    await enable();
    const r = (await loginPage.action(args(post("/portal/login", { email: "owner@ashnur.example", password: "whatever-1" })))) as { error?: string };
    expect(r.error).toContain("robot");
    expect(await db.loginAttempt.count({ where: { shop } })).toBe(0); // refused before sign-in ran

    const s = (await signupPage.action(args(post("/portal/signup", { name: "Asha", email: "a@b.example", phone: "+91 98765 43210", password: "Strong-pass-1" })))) as { errors?: Record<string, string> };
    expect(s.errors?.form).toContain("robot");
    expect(await db.vendorUser.count({ where: { shop } })).toBe(0);
  });

  it("with the captcha off, both pages behave as before", async () => {
    const r = (await loginPage.action(args(post("/portal/login", { email: "owner@ashnur.example", password: "wrong-pass-1" })))) as { error?: string };
    expect(r.error).toContain("don't match"); // the ordinary sign-in answer, not a captcha one
  });

  it("the sign-in page's loader hands the site key and version to the form only when on", async () => {
    type L = { captcha: { siteKey: string; version: string } | null };
    const off = (await loginPage.loader(args(new Request("https://portal.test/portal/login")))) as L;
    expect(off.captcha).toBe(null);
    await enable();
    const on = (await loginPage.loader(args(new Request("https://portal.test/portal/login")))) as L;
    expect(on.captcha).toEqual({ siteKey: SITE, version: "v3" });
  });

  it("v2: the box's own field counts as the token, and the message says to tick the box", async () => {
    await saveCaptcha(db, shop, { siteKey: SITE, secret: SECRET, version: "v2" }, ADMIN);
    expect((await captchaForPages(db, shop))?.version).toBe("v2");
    const r = (await loginPage.action(args(post("/portal/login", { email: "a@b.example", password: "whatever-1" })))) as { error?: string };
    expect(r.error).toContain("not a robot");
    expect(r.error).toContain("tick");
    // the verdict accepts the token from the v2 field name too
    const g = google({ success: true });
    expect(await verifyCaptcha(db, shop, { token: "v2token", action: "login" }, g.fetcher)).toMatchObject({ ok: true });
    expect(g.calls[0].get("response")).toBe("v2token");
  });

  it("the version can be changed without retyping the secret", async () => {
    await enable();
    expect(await saveCaptcha(db, shop, { siteKey: SITE, secret: "", version: "v2" }, ADMIN)).toMatchObject({ ok: true });
    expect((await captchaSettings(db, shop)).version).toBe("v2");
    expect(await saveCaptcha(db, shop, { siteKey: SITE, secret: "", version: "nope" }, ADMIN)).toMatchObject({ ok: false });
  });
});
