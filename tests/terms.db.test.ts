import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, getIdentity, signUp } from "../app/lib/portal/auth.server";
import { cleanColor, contrastWithWhite, DEFAULT_LOOK, shades } from "../app/lib/settings/look";
import { lookSettings, mergeLook, portalLook, saveLook } from "../app/lib/settings/look.server";
import { parseTerms, TERMS_BODY_MAX, TERMS_STARTER, termsDate, termsHeadings } from "../app/lib/terms/format";
import { acceptTerms, currentTerms, owesAcceptance, publishTerms, requiredVersion, saveTermsDraft, termsOverview, termsVersionText } from "../app/lib/terms/terms.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { recentActivity } from "../app/lib/orders/admin.server";
import { joinInvited } from "./helpers/invited";

/**
 * Seller Terms and Conditions (written and published in the app, accepted in
 * the portal) and the settings for how the sign-in pages look and read.
 * Shop = PORTAL_SHOP from vitest.config.ts, so the real portal pages can be used.
 */

const who: { email: string } = { email: "team@setustore.test" };
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: who.email } } }, admin: { graphql: async () => new Response("{}") } }) },
}));

const signupPage = await import("../app/routes/portal_.signup");
const loginPage = await import("../app/routes/portal_.login");
const termsPage = await import("../app/routes/portal_.terms");
const acceptPage = await import("../app/routes/portal_.terms_.accept");
const portalLayout = await import("../app/routes/portal");
const settingsPage = await import("../app/routes/app.settings");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const ADMIN = "admin:team@setustore.test";
const PW = "Strong-test-password-1";
const base = "https://portal.test";

const TEXT = `# 1. About these terms
These terms are the agreement between Setu Store and the business that sells through it. By creating a seller account you accept them.

# 2. Orders
- Pack and hand over each order within the processing time you gave.
- Mark an order as shipped only once it has really been handed over.

# 3. Contact
Write to the Setu Store team if anything here is unclear.`;

async function cleanup() {
  await db.termsAcceptance.deleteMany({ where: { shop } });
  await db.termsVersion.deleteMany({ where: { shop } });
  await db.portalSetting.deleteMany({ where: { shop } });
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const person = (email: string, extra: Record<string, string> = {}) => ({ name: "Asha", email, password: PW, phone: "+91 98765 43210", ...extra });
const cookie = (token: string) => `${COOKIE_NAME}=${encodeURIComponent(token)}`;
const get = (path: string, c?: string) => new Request(base + path, { headers: c ? { Cookie: c } : {} });
const post = (path: string, fields: Record<string, string>, c?: string) =>
  new Request(base + path, { method: "POST", body: new URLSearchParams(fields), headers: c ? { Cookie: c } : {} });
const args = (request: Request) => ({ request, params: {}, context: {} }) as never;
/** Runs a loader or action and gives back what it returned or threw (a redirect is thrown). */
const run = async (fn: (a: never) => unknown, request: Request) => {
  try { return await fn(args(request)); } catch (e) { return e; }
};
const location = (r: unknown) => (r instanceof Response ? r.headers.get("Location") : null);

/** An approved seller (invited by the team) with a session. */
async function seller(email = "owner@ashnur.example", vendorName = "Ashnur") {
  const v = await enableVendor(db, shop, vendorName, "test");
  await addVendorUser(db, shop, v.id, email, "Asha", ADMIN);
  const terms = await currentTerms(db, shop);
  const r = await joinInvited(db, person(email, terms ? { termsVersion: String(terms.version) } : {}), { shop });
  const user = await db.vendorUser.findFirstOrThrow({ where: { shop, email } });
  return { id: user.id, cookie: cookie(r.token), token: r.token };
}

describe("the text of the terms", () => {
  it("is plain text with headings, paragraphs and lists, and never HTML", () => {
    const blocks = parseTerms(`${TEXT}\n\n<script>alert(1)</script>\n* a star point\n• a dot point\nA line\nthat carries on.`);
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "heading", "list", "heading", "paragraph", "paragraph", "list", "paragraph"]);
    expect(termsHeadings(blocks).map((h) => [h.id, h.text])).toEqual([["section-1", "1. About these terms"], ["section-2", "2. Orders"], ["section-3", "3. Contact"]]);
    expect(blocks[3]).toEqual({ kind: "list", items: ["Pack and hand over each order within the processing time you gave.", "Mark an order as shipped only once it has really been handed over."] });
    // Markup stays the text it is; it is never turned into elements.
    expect(blocks[6]).toEqual({ kind: "paragraph", text: "<script>alert(1)</script>" });
    expect(blocks[7]).toEqual({ kind: "list", items: ["a star point", "a dot point"] });
    expect(blocks[8]).toEqual({ kind: "paragraph", text: "A line that carries on." });
    expect(parseTerms("")).toEqual([]);
    expect(parseTerms("\r\n# Windows line ends\r\ntext\r\n")).toEqual([{ kind: "heading", id: "section-1", text: "Windows line ends" }, { kind: "paragraph", text: "text" }]);
    expect(termsDate("2026-12-01T20:00:00Z")).toBe("2 December 2026"); // India's day
  });

  it("the starting outline has the usual sections, says Setu Store, and can't be published as it is", async () => {
    const heads = termsHeadings(parseTerms(TERMS_STARTER));
    expect(heads.length).toBeGreaterThanOrEqual(12);
    expect(TERMS_STARTER.replace(/Setu Store/g, "")).not.toMatch(/\bSetu\b/);
    expect(TERMS_STARTER).toMatch(/\[support email\]/);
    expect(await publishTerms(db, shop, "", TERMS_STARTER, true, ADMIN)).toMatchObject({ ok: false, errors: { body: expect.stringContaining("[square brackets]") } });
    expect(await currentTerms(db, shop)).toBeNull();
  });
});

describe("writing and publishing", () => {
  it("a draft is saved for the team and changes nothing for sellers", async () => {
    expect(await saveTermsDraft(db, shop, "  Seller   Terms ", `${TEXT}  \r\n\r\n`, ADMIN)).toMatchObject({ ok: true });
    const o = await termsOverview(db, shop);
    expect(o.draft).toMatchObject({ title: "Seller Terms", body: TEXT, savedBy: "team@setustore.test", differs: true });
    expect(o.current).toBeNull();
    expect(await currentTerms(db, shop)).toBeNull();
    expect(await requiredVersion(db, shop)).toBe(0);
    expect(await saveTermsDraft(db, shop, "x".repeat(121), TEXT, ADMIN)).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(await saveTermsDraft(db, shop, "", "y".repeat(TERMS_BODY_MAX + 1), ADMIN)).toMatchObject({ ok: false, errors: { body: expect.stringContaining("too long") } });
    expect(await saveTermsDraft(db, shop, "", "", ADMIN)).toEqual({ ok: true, message: "Draft cleared." });
  });

  it("each publish is a new numbered version that is never changed; the same text can't be published twice", async () => {
    expect(await publishTerms(db, shop, "", "Too short.", true, ADMIN)).toMatchObject({ ok: false, errors: { body: "Write the terms before you publish them." } });
    const v1 = await publishTerms(db, shop, "", TEXT, false, ADMIN, new Date("2026-12-01T06:00:00Z"));
    expect(v1).toMatchObject({ ok: true, version: 1, message: expect.stringContaining("everyone who already has an account is asked") });
    // The first version always applies to everyone, whatever was ticked.
    expect(await db.termsVersion.findFirstOrThrow({ where: { shop, version: 1 } })).toMatchObject({ title: "Seller Terms and Conditions", body: TEXT, mustAccept: true, publishedBy: ADMIN });
    expect(await publishTerms(db, shop, "", TEXT, true, ADMIN)).toEqual({ ok: false, error: "Nothing has changed since version 1, so there is nothing new to publish." });

    const v2 = await publishTerms(db, shop, "Seller terms", `${TEXT}\n\nA small correction.`, false, ADMIN);
    expect(v2).toMatchObject({ ok: true, version: 2, message: expect.stringContaining("people who already have an account are not asked again") });
    expect(await currentTerms(db, shop)).toMatchObject({ version: 2, title: "Seller terms" });
    expect(await requiredVersion(db, shop)).toBe(1);
    const v3 = await publishTerms(db, shop, "Seller terms", `${TEXT}\n\nA real change.`, true, ADMIN);
    expect(v3).toMatchObject({ ok: true, version: 3 });
    expect(await requiredVersion(db, shop)).toBe(3);

    // Earlier versions are still there, word for word.
    expect(await termsVersionText(db, shop, 1)).toMatchObject({ version: 1, body: TEXT });
    expect(await termsVersionText(db, shop, 9)).toBeNull();
    expect(await termsVersionText(db, shop, NaN)).toBeNull();
    const o = await termsOverview(db, shop);
    expect(o.versions.map((v) => [v.version, v.mustAccept])).toEqual([[3, true], [2, false], [1, true]]);
    // The published text stays in the editor for the next change.
    expect(o.draft).toMatchObject({ body: `${TEXT}\n\nA real change.`, differs: false });
    expect((await db.auditLog.findMany({ where: { shop, action: "terms.published" }, orderBy: { at: "asc" } })).map((a) => a.detail)).toEqual([
      { version: 1, mustAccept: true }, { version: 2, mustAccept: false }, { version: 3, mustAccept: true },
    ]);
  });
});

describe("registering", () => {
  it("with no terms published, registration is as it was", async () => {
    const r = await signUp(db, person("new@seller.example"), { shop });
    expect(r.ok).toBe(true);
    expect(await db.termsAcceptance.count({ where: { shop } })).toBe(0);
    const page = (await signupPage.loader(args(get("/portal/signup")))) as { terms: unknown };
    expect(page.terms).toBeNull();
  });

  it("with terms published, nobody registers without accepting the version in effect", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    expect(await signUp(db, person("new@seller.example"), { shop })).toMatchObject({ ok: false, errors: { terms: "Please read and accept the Seller Terms and Conditions to create your account." } });
    expect(await signUp(db, person("new@seller.example", { termsVersion: "" }), { shop })).toMatchObject({ ok: false, errors: { terms: expect.stringContaining("read and accept") } });
    expect(await signUp(db, person("new@seller.example", { termsVersion: "7" }), { shop })).toMatchObject({ ok: false, errors: { terms: expect.stringContaining("updated while you were filling this in") } });
    // Other mistakes are reported together with it, not one after another.
    const both = await signUp(db, { ...person("not-an-address"), password: "short" }, { shop });
    expect(both.ok ? [] : Object.keys(both.errors).sort()).toEqual(["email", "password", "terms"]);
    expect(await db.vendorUser.count({ where: { shop } })).toBe(0);

    const r = await signUp(db, person("new@seller.example", { termsVersion: "1" }), { shop, ip: "203.0.113.9", userAgent: "Test Browser" });
    expect(r.ok).toBe(true);
    const user = await db.vendorUser.findFirstOrThrow({ where: { shop, email: "new@seller.example" } });
    expect(user.termsVersion).toBe(1);
    expect(await db.termsAcceptance.findMany({ where: { shop } })).toEqual([expect.objectContaining({ vendorUserId: user.id, version: 1, via: "signup", ip: "203.0.113.9", userAgent: "Test Browser" })]);
    expect((await db.auditLog.findFirstOrThrow({ where: { shop, action: "terms.accepted" } })).detail).toEqual({ version: 1, via: "signup" });
  });

  it("someone the team invited accepts the terms when they first sign in, not by filling in the sign-up form", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    const v = await enableVendor(db, shop, "Ashnur", "test");
    await addVendorUser(db, shop, v.id, "owner@ashnur.example", "Asha", ADMIN);
    expect(await signUp(db, person("owner@ashnur.example"), { shop })).toMatchObject({ ok: false, errors: { terms: expect.any(String) } });
    expect(await signUp(db, person("owner@ashnur.example", { termsVersion: "1" }), { shop })).toMatchObject({ ok: true, status: "invited" });
    // Whoever typed the address hasn't shown it is theirs, so nothing is recorded in that person's name.
    expect((await db.vendorUser.findFirstOrThrow({ where: { shop, email: "owner@ashnur.example" } })).termsVersion).toBeNull();
    const s = await joinInvited(db, { email: "owner@ashnur.example", password: PW }, { shop });
    expect(location(await run(portalLayout.loader, get("/portal", cookie(s.token))))).toBe("/portal/terms/accept");
  });

  it("the registration page: shows the terms, counts the version only with the tick, and keeps what was typed", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    const page = (await signupPage.loader(args(get("/portal/signup")))) as { terms: { version: number; title: string; body: string } };
    expect(page.terms).toMatchObject({ version: 1, title: "Seller Terms and Conditions", body: TEXT });

    const fields = { name: "Asha", brandName: "Asha Looms", email: "new@seller.example", phone: "+91 98765 43210", password: PW };
    // The hidden version alone, without the tick, is not acceptance.
    const noTick = (await signupPage.action(args(post("/portal/signup", { ...fields, termsVersion: "1" })))) as { errors: Record<string, string>; values: Record<string, string>; ticked: boolean };
    expect(noTick.errors).toEqual({ terms: expect.stringContaining("read and accept") });
    expect(noTick.values).toMatchObject({ name: "Asha", email: "new@seller.example", password: "" });
    expect(noTick.ticked).toBe(false);
    expect(await db.vendorUser.count({ where: { shop } })).toBe(0);

    const ok = await run(signupPage.action, post("/portal/signup", { ...fields, terms: "on", termsVersion: "1" }));
    expect(location(ok)).toBe("/portal/pending");
    expect(await db.termsAcceptance.count({ where: { shop } })).toBe(1);
  });

  it("the registration form asks for the seller's own name and the brand name; the brand name reaches the team", async () => {
    const fields = { name: "Asha Verma", email: "asha@looms.example", phone: "+91 98765 43210", password: PW };
    const noBrand = (await signupPage.action(args(post("/portal/signup", fields)))) as { errors: Record<string, string>; values: Record<string, string> };
    expect(noBrand.errors).toEqual({ brandName: "Enter your brand name." });
    expect(await db.vendorUser.count({ where: { shop } })).toBe(0);
    expect(location(await run(signupPage.action, post("/portal/signup", { ...fields, brandName: "  Asha Looms " })))).toBe("/portal/pending");
    const u = await db.vendorUser.findFirstOrThrow({ where: { shop, email: "asha@looms.example" } });
    expect([u.name, u.status, u.vendorId, (u.application as { brandName?: string }).brandName]).toEqual(["Asha Verma", "pending", null, "Asha Looms"]);
    // Someone the team invited to a vendor already has a brand: they are not asked again.
    const v = await enableVendor(db, shop, "Urban Store", "test");
    await addVendorUser(db, shop, v.id, "owner@urban.example", "Owner", ADMIN);
    // The page signs nobody in: it mails the link to that address and says so.
    const invited = (await signupPage.action(args(post("/portal/signup", { ...fields, email: "owner@urban.example" })))) as { invited?: string };
    expect(invited).toMatchObject({ invited: "owner@urban.example" });
    expect(invited).not.toBeInstanceOf(Response);
    expect((await db.vendorUser.findFirstOrThrow({ where: { shop, email: "owner@urban.example" } })).status).toBe("invited");
    expect(await db.mailMessage.count({ where: { shop, template: "person_added", toEmail: "owner@urban.example" } })).toBe(1);
  });

  it("terms published while someone is filling in the form: they are asked to read the new version", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    await publishTerms(db, shop, "", `${TEXT}\n\nNew this week.`, true, ADMIN);
    const fields = { name: "Asha", brandName: "Asha Looms", email: "new@seller.example", phone: "+91 98765 43210", password: PW, terms: "on", termsVersion: "1" };
    const r = (await signupPage.action(args(post("/portal/signup", fields)))) as { errors: Record<string, string>; ticked: boolean };
    expect(r.errors.terms).toContain("updated while you were filling this in");
    expect(r.ticked).toBe(false); // the tick was for the old version
    expect(await db.vendorUser.count({ where: { shop } })).toBe(0);
  });
});

describe("people who already have an account", () => {
  it("are asked to accept when they next open the portal, and nothing opens until they do", async () => {
    const s = await seller();
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBeNull(); // no terms yet: straight in
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    expect(await owesAcceptance(db, shop, null)).toBe(true);
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBe("/portal/terms/accept");

    const page = (await acceptPage.loader(args(get("/portal/terms/accept", s.cookie)))) as { terms: { version: number }; returning: boolean };
    expect(page).toMatchObject({ terms: { version: 1 }, returning: false });
    // Without the tick, or for another version, nothing is recorded.
    expect(await run(acceptPage.action, post("/portal/terms/accept", { termsVersion: "1" }, s.cookie))).toEqual({ error: "Tick the box to accept the terms." });
    expect(await run(acceptPage.action, post("/portal/terms/accept", { accept: "on", termsVersion: "4" }, s.cookie))).toEqual({ error: expect.stringContaining("updated a moment ago") });
    expect(await db.termsAcceptance.count({ where: { shop } })).toBe(0);

    expect(location(await run(acceptPage.action, post("/portal/terms/accept", { accept: "on", termsVersion: "1" }, s.cookie)))).toBe("/portal");
    expect(await db.termsAcceptance.findMany({ where: { shop } })).toEqual([expect.objectContaining({ vendorUserId: s.id, version: 1, via: "sign-in" })]);
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBeNull();
    // With nothing left to accept, the accept page sends them on.
    expect(location(await run(acceptPage.loader, get("/portal/terms/accept", s.cookie)))).toBe("/portal");
  });

  it("a small correction asks nobody again; a real change asks everyone again", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    const s = await seller(); // accepted version 1 on registering
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBeNull();

    await publishTerms(db, shop, "", `${TEXT}\n\nA typo fixed.`, false, ADMIN);
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBeNull();
    // A new seller still accepts the newest version.
    expect(await signUp(db, person("late@seller.example", { termsVersion: "1" }), { shop })).toMatchObject({ ok: false });
    expect(await signUp(db, person("late@seller.example", { termsVersion: "2" }), { shop })).toMatchObject({ ok: true });

    await publishTerms(db, shop, "", `${TEXT}\n\nCommission terms changed.`, true, ADMIN);
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBe("/portal/terms/accept");
    expect((await acceptPage.loader(args(get("/portal/terms/accept", s.cookie)))) as { returning: boolean }).toMatchObject({ returning: true, terms: { version: 3 } });
    await acceptTerms(db, shop, s.id, 3, "sign-in");
    await acceptTerms(db, shop, s.id, 3, "sign-in"); // twice is still one record
    expect((await db.termsAcceptance.findMany({ where: { vendorUserId: s.id }, orderBy: { version: "asc" } })).map((a) => [a.version, a.via])).toEqual([[1, "sign-in"], [3, "sign-in"]]);
    expect((await getIdentity(db, shop, s.token))!.user.termsVersion).toBe(3);
  });

  it("a signed-out visitor, a pending applicant and the team's read-only view are not asked", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    expect(location(await run(acceptPage.loader, get("/portal/terms/accept")))).toBe("/portal/login");
    const pending = await signUp(db, person("new@seller.example", { termsVersion: "1" }), { shop });
    if (!pending.ok || pending.status !== "pending") throw new Error("sign-up failed");
    expect(location(await run(acceptPage.loader, get("/portal/terms/accept", cookie(pending.token))))).toBe("/portal/pending");

    // A team member looking at a seller's portal isn't the seller and accepts nothing on their behalf.
    await db.termsAcceptance.deleteMany({ where: { shop } });
    await db.termsVersion.deleteMany({ where: { shop } });
    const s = await seller();
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    await db.portalSession.updateMany({ where: { vendorUserId: s.id }, data: { teamViewer: "team@setustore.test" } });
    expect(location(await run(portalLayout.loader, get("/portal", s.cookie)))).toBeNull();
    expect(location(await run(acceptPage.loader, get("/portal/terms/accept", s.cookie)))).toBe("/portal");
    expect(await db.termsAcceptance.count({ where: { shop, vendorUserId: s.id } })).toBe(0);
  });

  it("the terms can be read by anyone on their own page", async () => {
    expect((await termsPage.loader()).terms).toBeNull();
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    expect((await termsPage.loader()).terms).toMatchObject({ version: 1, body: TEXT });
  });

  it("the app shows who has and hasn't accepted, and acceptances don't crowd the dashboard's activity", async () => {
    await publishTerms(db, shop, "", TEXT, true, ADMIN);
    const a = await seller("owner@ashnur.example", "Ashnur");
    await publishTerms(db, shop, "", `${TEXT}\n\nChanged.`, true, ADMIN);
    const b = await seller("owner@urban.example", "Urban Store"); // registers on version 2
    const o = await termsOverview(db, shop);
    expect(o.people).toEqual({ total: 2, accepted: 1 });
    expect(o.required).toBe(2);
    expect(o.waiting).toEqual([{ email: "owner@ashnur.example", name: "Asha", brand: "Ashnur", accepted: 1 }]);
    expect(o.versions.map((v) => [v.version, v.accepted])).toEqual([[2, 1], [1, 1]]);
    expect([a.id, b.id]).toHaveLength(2);
    const seen = (await recentActivity(db, shop, 50, true)).map((r) => r.action);
    expect(seen).toContain("terms.published");
    expect(seen).not.toContain("terms.accepted");
  });
});

describe("how the sign-in pages look", () => {
  it("the built-in look is used until the team writes its own", async () => {
    expect(await portalLook(db, shop)).toEqual(DEFAULT_LOOK);
    expect(mergeLook(null)).toEqual(DEFAULT_LOOK);
    expect(mergeLook({ panelPoints: [], signInTitle: "" })).toEqual(DEFAULT_LOOK);
    const page = (await loginPage.loader(args(get("/portal/login")))) as { look: typeof DEFAULT_LOOK };
    expect(page.look).toEqual(DEFAULT_LOOK);
    expect(await lookSettings(db, shop)).toMatchObject({ own: [], updatedAt: null });
  });

  it("saves the team's colour and words, and the portal pages use them", async () => {
    const r = await saveLook(db, shop, {
      brandColor: "#1F3A5F", portalLabel: "Seller panel", panelHeading: "  Sell   wholesale with Setu Store. ", panelPoints: ["One place for orders", "", "Paid on time"],
      signInTitle: "Welcome back", signUpTitle: "Join Setu Store", helpText: "Need help? Write to the Setu Store team.",
    }, ADMIN);
    expect(r).toEqual({ ok: true, message: "Saved. The sign-in and registration pages show it straight away." });
    const look = await portalLook(db, shop);
    expect(look).toMatchObject({
      brandColor: "#1f3a5f", portalLabel: "Seller panel", panelHeading: "Sell wholesale with Setu Store.", panelPoints: ["One place for orders", "Paid on time"],
      signInTitle: "Welcome back", signInLead: DEFAULT_LOOK.signInLead, signUpTitle: "Join Setu Store", helpText: "Need help? Write to the Setu Store team.",
    });
    expect(((await loginPage.loader(args(get("/portal/login")))) as { look: typeof look }).look).toEqual(look);
    expect(((await signupPage.loader(args(get("/portal/signup")))) as { look: typeof look }).look).toEqual(look);
    expect((await lookSettings(db, shop)).own.sort()).toEqual(["brandColor", "helpText", "panelHeading", "panelPoints", "portalLabel", "signInTitle", "signUpTitle"]);
    expect((await db.auditLog.findFirstOrThrow({ where: { shop, action: "settings.sign_in_pages_updated" } })).detail).toMatchObject({ changed: expect.arrayContaining(["brandColor", "signInTitle"]) });

    // Saving the same again records nothing; emptying everything goes back to the built-in look.
    expect(await saveLook(db, shop, { brandColor: "#1f3a5f", portalLabel: "Seller panel", panelHeading: "Sell wholesale with Setu Store.", panelPoints: ["One place for orders", "Paid on time"], signInTitle: "Welcome back", signUpTitle: "Join Setu Store", helpText: "Need help? Write to the Setu Store team." }, ADMIN))
      .toEqual({ ok: true, message: "Nothing was changed." });
    await saveLook(db, shop, {}, ADMIN);
    expect(await portalLook(db, shop)).toEqual(DEFAULT_LOOK);
    // The draft of the terms on the same row is left alone by all of this.
    await saveTermsDraft(db, shop, "", TEXT, ADMIN);
    await saveLook(db, shop, { signInTitle: "Hello" }, ADMIN);
    expect((await termsOverview(db, shop)).draft.body).toBe(TEXT);
  });

  it("refuses a colour that white text can't be read on, text that is too long, and too many points", async () => {
    expect(cleanColor("")).toEqual({ color: null });
    expect(cleanColor("2C4D38")).toEqual({ color: "#2c4d38" });
    expect(cleanColor("#abc")).toMatchObject({ color: null, error: expect.stringContaining("too light") });
    expect(cleanColor("#124")).toEqual({ color: "#112244" });
    expect(cleanColor("green")).toMatchObject({ color: null, error: expect.stringContaining("six characters") });
    expect(cleanColor("#ffe066")).toMatchObject({ color: null, error: expect.stringContaining("too light") });
    expect(cleanColor("javascript:alert(1)").color).toBeNull();
    expect(contrastWithWhite("#000000")).toBeCloseTo(21, 0);
    expect(contrastWithWhite("#ffffff")).toBeCloseTo(1, 1);
    expect(contrastWithWhite(DEFAULT_LOOK.brandColor)).toBeGreaterThan(4.5);
    // Buttons use a slightly lighter shade where that still carries white text, else the colour itself.
    for (const c of ["#2c4d38", "#1f3a5f", "#7a1f2b", "#5b3a8c", "#767676"]) {
      expect(cleanColor(c).color, c).toBe(c);
      expect(contrastWithWhite(shades(c).main), c).toBeGreaterThanOrEqual(4.5);
    }
    const r = await saveLook(db, shop, { brandColor: "#ffe066", signInTitle: "x".repeat(41), panelPoints: ["a", "b", "c", "d"], helpText: "y".repeat(161) }, ADMIN);
    expect(r.ok ? [] : Object.keys(r.errors).sort()).toEqual(["brandColor", "helpText", "panelPoints", "signInTitle"]);
    expect(await db.portalSetting.count({ where: { shop } })).toBe(0);
    expect(await saveLook(db, shop, { panelPoints: ["z".repeat(91)] }, ADMIN)).toMatchObject({ ok: false, errors: { panelPoints: expect.stringContaining("90") } });
  });
});

describe("the Settings page in the app", () => {
  const call = async (fn: (a: never) => unknown, path: string, fields?: Record<string, string | string[]>) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields ?? {})) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await fn(args(new Request(`https://app.test${path}`, fields ? { method: "POST", body } : {})))) as any;
  };

  it("opens on the sign-in pages, and saves and resets them", async () => {
    const page = await call(settingsPage.loader, "/app/settings");
    expect(page.view).toBe("pages");
    expect(page.pages.look).toEqual(DEFAULT_LOOK);
    expect(await call(settingsPage.action, "/app/settings", { intent: "pages_save", brandColor: "#ffe066" })).toMatchObject({ ok: false, errors: { brandColor: expect.any(String) } });
    expect(await call(settingsPage.action, "/app/settings", { intent: "pages_save", brandColor: "#1f3a5f", signInTitle: "Welcome back", panelPoint: ["One", "", "Three"] })).toMatchObject({ ok: true });
    expect((await call(settingsPage.loader, "/app/settings")).pages).toMatchObject({ look: { brandColor: "#1f3a5f", signInTitle: "Welcome back", panelPoints: ["One", "Three"] }, updatedBy: "team@setustore.test" });
    expect(await call(settingsPage.action, "/app/settings", { intent: "pages_reset" })).toEqual({ intent: "pages_reset", ok: true, message: "The sign-in pages are back to the built-in look." });
    expect((await call(settingsPage.loader, "/app/settings")).pages.look).toEqual(DEFAULT_LOOK);
    expect(await call(settingsPage.action, "/app/settings", { intent: "nonsense" })).toMatchObject({ ok: false, error: "Unknown action" });
  });

  it("saves a draft of the terms, and publishes only with the confirmation ticked", async () => {
    expect(await call(settingsPage.action, "/app/settings", { intent: "terms_draft", title: "", body: TEXT })).toMatchObject({ ok: true });
    expect((await call(settingsPage.loader, "/app/settings?view=terms")).terms).toMatchObject({ current: null, draft: { body: TEXT, differs: true } });
    expect(await call(settingsPage.action, "/app/settings", { intent: "terms_publish", title: "", body: TEXT })).toEqual({ intent: "terms_publish", ok: false, error: "Tick the box to confirm, then publish." });
    expect(await currentTerms(db, shop)).toBeNull();
    expect(await call(settingsPage.action, "/app/settings", { intent: "terms_publish", title: "", body: TEXT, sure: "on" })).toMatchObject({ ok: true, message: expect.stringContaining("Version 1 is published") });
    const after = await call(settingsPage.loader, "/app/settings?view=terms&read=1");
    expect(after.terms.current).toMatchObject({ version: 1 });
    expect(after.reading).toMatchObject({ version: 1, body: TEXT });
    expect(after.terms.versions[0]).toMatchObject({ version: 1, publishedBy: "team@setustore.test", mustAccept: true, accepted: 0 });
    // Version 2 without "everyone must accept".
    expect(await call(settingsPage.action, "/app/settings", { intent: "terms_publish", title: "", body: `${TEXT}\n\nA typo fixed.`, sure: "on" })).toMatchObject({ ok: true });
    expect(await requiredVersion(db, shop)).toBe(1);
  });
});
