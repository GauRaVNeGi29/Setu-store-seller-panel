import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, createTeamHandoff, getIdentity, requestPasswordReset, signIn, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor, setVendorStatus } from "../app/lib/vendors/vendors.server";
import { deleteVendor, vendorFootprint } from "../app/lib/vendors/delete.server";
import { setCommissionRate } from "../app/lib/commission/commission.server";
import { vendorCounts, flagsOf } from "../app/lib/admin/vendors.server";
import { dashboard } from "../app/lib/admin/dashboard.server";
import { saveOrder } from "../app/lib/orders/sync.server";
import type { ShopifyOrder } from "../app/lib/orders/map";
import fixture from "./fixtures/dev-orders-2026-11-20.json";

/**
 * Vendor status (Active, Needs approval, Paused) and deleting a vendor with
 * everything that belongs to it. Shop = PORTAL_SHOP from vitest.config.ts.
 */

type Call = { query: string; variables: Record<string, unknown> };
const shopify = {
  calls: [] as Call[],
  /** What the store has: the seller entry by handle, and whether Shopify refuses deletes. */
  entries: new Map<string, { id: string; fields: { key: string; value: string | null }[] }>(),
  refuse: false,
};
/** A stand-in for the store's Admin API, answering only what removing a seller page asks. */
const graphql = (async (query: string, opts?: { variables?: Record<string, unknown> }) => {
  const variables = opts?.variables ?? {};
  shopify.calls.push({ query, variables });
  const json = (data: unknown) => new Response(JSON.stringify({ data }));
  if (query.includes("metaobjectByHandle")) {
    const handle = (variables.handle as { handle: string }).handle;
    return json({ metaobjectByHandle: shopify.entries.get(handle) ?? null });
  }
  if (query.includes("metaobjectDelete")) {
    if (shopify.refuse) return json({ metaobjectDelete: { deletedId: null, userErrors: [{ field: ["id"], message: "Access denied", code: "ACCESS_DENIED" }] } });
    for (const [h, e] of shopify.entries) if (e.id === variables.id) shopify.entries.delete(h);
    return json({ metaobjectDelete: { deletedId: variables.id, userErrors: [] } });
  }
  if (query.includes("fileDelete")) return json({ fileDelete: { deletedFileIds: variables.fileIds, userErrors: [] } });
  if (query.includes("metaobjects(")) return json({ metaobjects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } });
  throw new Error(`unexpected query: ${query.slice(0, 80)}`);
}) as never;

const who = { email: "team@setustore.test" };
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: who.email } } }, admin: { graphql } }) },
}));
const vendorsPage = await import("../app/routes/app.vendors");
const vendorPage = await import("../app/routes/app.vendor");
const portalLayout = await import("../app/routes/portal");
const pendingPage = await import("../app/routes/portal_.pending");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const ADMIN = "admin:team@setustore.test";
const PW = "Strong-test-password-1";

async function cleanup() {
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.syncWebhookEvent.deleteMany({ where: { shop } });
  await db.termsAcceptance.deleteMany({ where: { shop } });
  await db.termsVersion.deleteMany({ where: { shop } });
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.vendorOrderLine.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(async () => {
  await cleanup();
  shopify.calls = [];
  shopify.entries = new Map();
  shopify.refuse = false;
});
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const person = (email: string) => ({ name: "Asha", email, password: PW, phone: "+91 98765 43210" });
const cookie = (token: string) => `${COOKIE_NAME}=${encodeURIComponent(token)}`;
const args = (request: Request) => ({ request, params: {}, context: {} }) as never;
const run = async (fn: (a: never) => unknown, request: Request) => {
  try { return await fn(args(request)); } catch (e) { return e; }
};
const location = (r: unknown) => (r instanceof Response ? r.headers.get("Location") : null);
const portal = (path: string, c: string) => new Request(`https://portal.test${path}`, { headers: { Cookie: c } });
const appPost = (fields: Record<string, string>) => new Request("https://app.test/app/vendors", { method: "POST", body: new URLSearchParams(fields) });

/** A vendor with an owner who has signed in. */
async function vendorWithOwner(vendorName: string, email: string) {
  const v = await enableVendor(db, shop, vendorName, "test");
  await addVendorUser(db, shop, v.id, email, "Asha", ADMIN);
  // Once fullVendor() has published seller terms, everyone registering accepts them.
  const terms = await db.termsVersion.findFirst({ where: { shop }, orderBy: { version: "desc" } });
  const r = await signUp(db, { ...person(email), ...(terms ? { termsVersion: String(terms.version) } : {}) }, { shop });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  const user = await db.vendorUser.findFirstOrThrow({ where: { shop, email } });
  return { id: v.id, userId: user.id, token: r.token };
}

/** Everything a well-used vendor has, created the way the app creates it or directly. */
async function fullVendor() {
  const o = await vendorWithOwner("Urban Store", "owner@urban.example");
  await addVendorUser(db, shop, o.id, "packer@urban.example", "Packer", ADMIN, { role: "staff", access: "view" }); // invited, no password yet
  await requestPasswordReset(db, "owner@urban.example", { shop });
  await signIn(db, "owner@urban.example", "wrong-password", { shop });
  await setCommissionRate(db, shop, o.id, "12", ADMIN);
  const logo = await db.vendorFile.create({ data: { shop, vendorId: o.id, kind: "logo", fileName: "logo.png", mimeType: "image/png", size: 3, sha256: "x", data: Buffer.from([1, 2, 3]), shopifyFileId: "gid://shopify/MediaImage/11" } });
  await db.vendorFile.create({ data: { shop, vendorId: o.id, kind: "gst", fileName: "gst.pdf", mimeType: "application/pdf", size: 3, sha256: "y", data: Buffer.from([4, 5, 6]) } });
  await db.vendor.update({ where: { id: o.id }, data: { logoFileId: logo.id, storeEntryHandle: "urban-store", companyName: "Urban Store LLP" } });
  const review = await db.vendorReview.create({ data: { shop, vendorId: o.id, customerId: 501n, orderId: 1n, orderName: "#1001", rating: 5, comment: "Lovely", authorName: "Meera", status: "published" } });
  await db.vendorReviewItem.create({ data: { reviewId: review.id, productId: 9n, title: "Pillar candle" } });
  await db.vendorChangeRequest.create({ data: { shop, vendorId: o.id, requestedById: o.userId, changes: { city: { from: null, to: "Ludhiana" } } } });
  const app = await db.vendorSyncApp.create({ data: { shop, vendorId: o.id, vendorDomain: "urban-own.myshopify.com", clientId: "cid", clientSecretEnc: "v1:a:b:c", clientSecretHint: "abcd", status: "installed" } });
  await db.syncOAuthState.create({ data: { tokenHash: `h-${o.id}`, appId: app.id, expiresAt: new Date(Date.now() + 60000) } });
  await db.variantMapping.create({ data: { shop, vendorId: o.id, vendorVariantId: 1n, vendorInventoryItemId: 2n, vendorTitle: "Ring", setuVariantId: 3n, setuInventoryItemId: 4n, setuTitle: "Ring", matchMethod: "sku", confidence: 100, status: "approved" } });
  await db.matchRun.create({ data: { shop, vendorId: o.id, vendorVariants: 1, setuVariants: 1, newSku: 1, newBarcode: 0, newFuzzy: 0, unmapped: [] } });
  const sr = await db.syncRun.create({ data: { shop, vendorId: o.id, mode: "dry", trigger: "test" } });
  await db.syncChange.create({ data: { runId: sr.id, shop, title: "Ring", setuInventoryItemId: 4n, oldQty: 1, newQty: 2 } });
  await db.syncWebhookEvent.create({ data: { id: `wh-${o.id}`, shop, vendorDomain: "urban-own.myshopify.com", topic: "inventory_levels/update" } });
  await db.termsVersion.create({ data: { shop, version: 1, title: "Seller terms", body: "x".repeat(300) } });
  await db.termsAcceptance.create({ data: { shop, vendorUserId: o.userId, version: 1, via: "sign-in" } });
  await db.mailMessage.create({ data: { shop, template: "vendor_paused", audience: "seller", toEmail: "owner@urban.example", vendorId: o.id, subject: "s", body: "b", status: "sent" } });
  await db.mailMessage.create({ data: { shop, template: "password_reset", audience: "seller", toEmail: "owner@urban.example", subject: "s", body: "b", status: "sent" } });
  for (const order of structuredClone(fixture.orders) as ShopifyOrder[]) await saveOrder(db, shop, order, "test");
  return o;
}

describe("status: Active, Needs approval, Paused", () => {
  it("Needs approval: people still sign in, but see only that the account is under review", async () => {
    const o = await vendorWithOwner("Urban Store", "owner@urban.example");
    expect(await setVendorStatus(db, shop, o.id, "pending", ADMIN)).toEqual({ ok: true });
    const me = await getIdentity(db, shop, o.token);
    expect(me).toMatchObject({ user: { status: "pending" }, vendor: null, reviewBrand: "Urban Store" });
    expect(location(await run(portalLayout.loader, portal("/portal/orders", cookie(o.token))))).toBe("/portal/pending");
    const page = (await pendingPage.loader(args(portal("/portal/pending", cookie(o.token))))) as { brand: string };
    expect(page.brand).toBe("Urban Store");
    // A new sign-in works too, and lands on the same page.
    expect(await signIn(db, "owner@urban.example", PW, { shop })).toMatchObject({ ok: true, status: "pending" });
    // The team can't open its portal while it is under review.
    expect(await createTeamHandoff(db, shop, o.id, ADMIN)).toMatchObject({ ok: false, error: expect.stringContaining("needs approval") });
    expect((await db.mailMessage.findFirstOrThrow({ where: { shop, template: "vendor_review" } })).subject).toBe("Urban Store's seller account is under review");

    // Approved: everything is back, with no new sign-in needed.
    await setVendorStatus(db, shop, o.id, "active", ADMIN);
    expect(await getIdentity(db, shop, o.token)).toMatchObject({ user: { status: "active" }, vendor: { vendorName: "Urban Store" }, reviewBrand: null });
    expect(await db.mailMessage.count({ where: { shop, template: "vendor_active" } })).toBe(1);
  });

  it("Paused: nobody signs in and everyone is signed out; the same status again changes nothing", async () => {
    const o = await vendorWithOwner("Urban Store", "owner@urban.example");
    await setVendorStatus(db, shop, o.id, "pending", ADMIN);
    await setVendorStatus(db, shop, o.id, "paused", ADMIN);
    expect(await getIdentity(db, shop, o.token)).toBeNull();
    expect(await signIn(db, "owner@urban.example", PW, { shop })).toMatchObject({ ok: false });
    expect(await setVendorStatus(db, shop, o.id, "paused", ADMIN)).toEqual({ ok: true });
    expect((await db.mailMessage.findMany({ where: { shop }, orderBy: { createdAt: "asc" } })).map((m) => m.template)).toEqual(["person_added", "vendor_review", "vendor_paused"]);
    expect((await db.auditLog.findMany({ where: { shop, action: { startsWith: "vendor." } }, orderBy: { at: "asc" } })).map((a) => a.action)).toEqual(["vendor.enabled", "vendor.pending", "vendor.paused"]);
    expect(await setVendorStatus(db, shop, o.id, "closed" as never, ADMIN)).toMatchObject({ ok: false, error: expect.stringContaining("Choose") });
  });

  it("a vendor that needs approval is flagged for the team and counted on the dashboard", async () => {
    const a = await vendorWithOwner("Urban Store", "owner@urban.example");
    const b = await vendorWithOwner("Ashnur", "owner@ashnur.example");
    await setVendorStatus(db, shop, a.id, "pending", ADMIN);
    await setVendorStatus(db, shop, b.id, "paused", ADMIN);
    const { vendors, counts } = await vendorCounts(db, shop);
    expect(flagsOf(vendors.find((v) => v.vendorName === "Urban Store")!)).toContain("Vendor needs approval");
    expect(counts.attention).toBeGreaterThanOrEqual(1);
    const d = await dashboard(db, shop);
    expect(d.numbers.vendors).toMatchObject({ total: 2, active: 0, review: 1, paused: 1 });
    expect(d.alerts.find((x) => x.key === "vendor_review")).toMatchObject({ text: "1 vendor needs approval" });
  });
});

describe("deleting a vendor", () => {
  it("shows what would go before anything is deleted", async () => {
    const o = await fullVendor();
    expect(await vendorFootprint(db, shop, o.id)).toEqual({
      brand: "Urban Store", vendorName: "Urban Store", people: 2, activePeople: 2, files: 2, reviews: 1, commissionRates: 1, changeRequests: 1,
      productPairs: 1, syncApp: true, mails: expect.any(Number), storePage: true, orderLines: expect.any(Number),
    });
    expect((await vendorFootprint(db, shop, o.id))!.orderLines).toBeGreaterThan(0);
    expect(await vendorFootprint(db, shop, "nope")).toBeNull();
  });

  it("nothing is deleted unless the name is typed exactly", async () => {
    const o = await fullVendor();
    for (const confirm of ["", "urban store", "Urban", "Urban Store!"]) {
      expect(await deleteVendor(db, graphql, shop, o.id, { confirm, removeStorePage: false, tellPeople: false }, ADMIN), confirm)
        .toEqual({ ok: false, error: "To delete, type the vendor's name exactly as shown: Urban Store" });
    }
    expect(await db.vendor.count({ where: { shop } })).toBe(1);
    expect(await db.vendorUser.count({ where: { shop } })).toBe(2);
  });

  it("removes the vendor, every account of its people and all its data; keeps Setu Store's orders and other vendors", async () => {
    const o = await fullVendor();
    const other = await vendorWithOwner("Ashnur", "owner@ashnur.example");
    const signup = await signUp(db, { ...person("waiting@new.example"), termsVersion: "1" }, { shop }); // not linked to any vendor
    expect(signup.ok).toBe(true);
    const linesBefore = await db.vendorOrderLine.count({ where: { shop } });
    const otherBefore = { users: await db.vendorUser.count({ where: { vendorId: other.id } }), mails: await db.mailMessage.count({ where: { vendorId: other.id } }) };

    const r = await deleteVendor(db, graphql, shop, o.id, { confirm: "  Urban Store ", removeStorePage: false, tellPeople: false }, ADMIN);
    expect(r).toEqual({ ok: true, brand: "Urban Store", people: 2, storePage: "not_asked", images: 0, mailed: 0 });

    const emails = ["owner@urban.example", "packer@urban.example"];
    const left = {
      vendor: await db.vendor.count({ where: { id: o.id } }),
      users: await db.vendorUser.count({ where: { shop, email: { in: emails } } }),
      sessions: await db.portalSession.count({ where: { vendorUserId: o.userId } }),
      resets: await db.passwordReset.count({ where: { vendorUserId: o.userId } }),
      files: await db.vendorFile.count({ where: { vendorId: o.id } }),
      commission: await db.vendorCommission.count({ where: { vendorId: o.id } }),
      reviews: await db.vendorReview.count({ where: { vendorId: o.id } }),
      reviewItems: await db.vendorReviewItem.count({ where: { productId: 9n, review: { shop } } }),
      changes: await db.vendorChangeRequest.count({ where: { vendorId: o.id } }),
      syncApp: await db.vendorSyncApp.count({ where: { vendorId: o.id } }),
      oauth: await db.syncOAuthState.count({ where: { tokenHash: `h-${o.id}` } }),
      pairs: await db.variantMapping.count({ where: { vendorId: o.id } }),
      matchRuns: await db.matchRun.count({ where: { vendorId: o.id } }),
      syncRuns: await db.syncRun.count({ where: { vendorId: o.id } }),
      syncChanges: await db.syncChange.count({ where: { shop, title: "Ring" } }),
      webhookEvents: await db.syncWebhookEvent.count({ where: { vendorDomain: "urban-own.myshopify.com" } }),
      terms: await db.termsAcceptance.count({ where: { vendorUserId: o.userId } }),
      mails: await db.mailMessage.count({ where: { shop, OR: [{ vendorId: o.id }, { toEmail: { in: emails } }] } }),
      logins: await db.loginAttempt.count({ where: { shop, email: { in: emails } } }),
      activity: await db.auditLog.count({ where: { shop, OR: [{ actor: { in: emails.map((e) => `portal:${e}`) } }, { target: `user:${o.userId}` }, { target: `vendor:${o.id}`, action: { not: "vendor.deleted" } }] } }),
    };
    expect(left).toEqual(Object.fromEntries(Object.keys(left).map((k) => [k, 0])));

    // The old session no longer opens anything.
    expect(await getIdentity(db, shop, o.token)).toBeNull();
    // Setu Store's own copy of the orders stays, so the vendor name shows under "Without portal access".
    expect(await db.vendorOrderLine.count({ where: { shop } })).toBe(linesBefore);
    expect((await vendorCounts(db, shop)).noAccess.map((v) => v.vendorName)).toContain("Urban Store");
    // Nobody else is touched.
    expect(await db.vendorUser.count({ where: { vendorId: other.id } })).toBe(otherBefore.users);
    expect(await db.mailMessage.count({ where: { vendorId: other.id } })).toBe(otherBefore.mails);
    expect(await db.vendorUser.count({ where: { shop, email: "waiting@new.example" } })).toBe(1);
    expect(await db.termsVersion.count({ where: { shop } })).toBe(1);
    // One record that it happened, by whom, without anyone's email.
    const record = await db.auditLog.findFirstOrThrow({ where: { shop, action: "vendor.deleted" } });
    expect(record).toMatchObject({ actor: ADMIN, target: `vendor:${o.id}`, detail: { vendorName: "Urban Store", brand: "Urban Store", people: 2, storePage: "not_asked" } });
    expect(JSON.stringify(record.detail)).not.toMatch(/@/);
    expect(shopify.calls).toHaveLength(0);
  });

  it("can mail the people who could sign in that their account was closed", async () => {
    const o = await fullVendor();
    await db.vendorUser.updateMany({ where: { email: "packer@urban.example" }, data: { status: "disabled" } });
    const r = await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: false, tellPeople: true }, ADMIN);
    expect(r).toMatchObject({ ok: true, mailed: 1 });
    const sent = await db.mailMessage.findMany({ where: { shop, template: "account_closed" } });
    expect(sent.map((m) => [m.toEmail, m.vendorId, m.subject])).toEqual([["owner@urban.example", null, "Urban Store's Setu Store seller account has been closed"]]);
  });

  it("takes the seller page off the store, with the images the app copied there", async () => {
    const o = await fullVendor();
    shopify.entries.set("urban-store", { id: "gid://shopify/Metaobject/7", fields: [{ key: "vendor_name", value: "Urban Store" }, { key: "webkul_seller_id", value: "" }] });
    const r = await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: true, tellPeople: false }, ADMIN);
    expect(r).toMatchObject({ ok: true, storePage: "removed", images: 1 });
    expect(shopify.entries.size).toBe(0);
    const del = shopify.calls.find((c) => c.query.includes("fileDelete"));
    expect(del?.variables).toEqual({ fileIds: ["gid://shopify/MediaImage/11"] });
    // Never products, collections or orders.
    expect(shopify.calls.map((c) => c.query).join(" ")).not.toMatch(/productDelete|collectionDelete|orderDelete|productUpdate/);
  });

  it("keeps a seller page the Webkul app still uses", async () => {
    const o = await fullVendor();
    shopify.entries.set("urban-store", { id: "gid://shopify/Metaobject/7", fields: [{ key: "vendor_name", value: "Urban Store" }, { key: "webkul_seller_id", value: "4417" }] });
    const r = await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: true, tellPeople: false }, ADMIN);
    expect(r).toMatchObject({ ok: true, storePage: "kept_webkul", images: 0 });
    expect(shopify.entries.size).toBe(1);
    expect(shopify.calls.some((c) => /metaobjectDelete|fileDelete/.test(c.query))).toBe(false);
    expect(await db.vendor.count({ where: { id: o.id } })).toBe(0);
  });

  it("if the store refuses, nothing in the app is deleted, so the team can try again", async () => {
    const o = await fullVendor();
    shopify.entries.set("urban-store", { id: "gid://shopify/Metaobject/7", fields: [] });
    shopify.refuse = true;
    const r = await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: true, tellPeople: true }, ADMIN);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("nothing was deleted") });
    expect(r.ok ? "" : r.error).toContain("Access denied");
    expect(await db.vendor.count({ where: { id: o.id } })).toBe(1);
    expect(await db.vendorUser.count({ where: { vendorId: o.id } })).toBe(2);
    expect(await db.mailMessage.count({ where: { template: "account_closed" } })).toBe(0);
    expect(await deleteVendor(db, null, shop, o.id, { confirm: "Urban Store", removeStorePage: true, tellPeople: false }, ADMIN)).toMatchObject({ ok: false });
    expect(await db.vendor.count({ where: { id: o.id } })).toBe(1);
  });

  it("a vendor already deleted, or one from another shop, can't be deleted again", async () => {
    const o = await vendorWithOwner("Urban Store", "owner@urban.example");
    expect(await deleteVendor(db, graphql, "other.myshopify.com", o.id, { confirm: "Urban Store", removeStorePage: false, tellPeople: false }, ADMIN)).toMatchObject({ ok: false });
    expect(await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: false, tellPeople: false }, ADMIN)).toMatchObject({ ok: true });
    expect(await deleteVendor(db, graphql, shop, o.id, { confirm: "Urban Store", removeStorePage: false, tellPeople: false }, ADMIN)).toMatchObject({ ok: false, error: expect.stringContaining("no longer exists") });
  });
});

describe("from the app's pages", () => {
  it("the Vendors list changes status and deletes through Manage", async () => {
    const o = await fullVendor();
    const post = async (fields: Record<string, string>) => (await vendorsPage.action(args(appPost(fields)))) as Record<string, unknown>;
    expect(await post({ intent: "vendor_status", vendorId: o.id, status: "pending" })).toMatchObject({ ok: true, message: "Status set to Needs approval" });
    expect((await db.vendor.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("pending");
    expect(await post({ intent: "vendor_status", vendorId: o.id, status: "deleted" })).toMatchObject({ ok: false });
    expect(await post({ intent: "vendor_footprint", vendorId: o.id })).toMatchObject({ ok: true, footprint: { brand: "Urban Store", people: 2 } });
    expect(await post({ intent: "vendor_delete", vendorId: o.id, confirm: "Urban" })).toMatchObject({ ok: false });
    shopify.entries.set("urban-store", { id: "gid://shopify/Metaobject/7", fields: [] });
    expect(await post({ intent: "vendor_delete", vendorId: o.id, confirm: "Urban Store", removeStorePage: "on", tellPeople: "on" }))
      .toMatchObject({ ok: true, deleted: true, message: "Urban Store deleted." });
    expect(await db.vendor.count({ where: { id: o.id } })).toBe(0);
    expect(await db.mailMessage.count({ where: { template: "account_closed" } })).toBe(2);
    expect((await db.auditLog.findFirstOrThrow({ where: { action: "vendor.deleted" } })).actor).toBe(ADMIN);
  });

  it("a vendor's own page does the same, and still accepts the old pause and reactivate", async () => {
    const o = await vendorWithOwner("Urban Store", "owner@urban.example");
    const post = async (fields: Record<string, string>) =>
      (await vendorPage.action(args(new Request("https://app.test/app/vendor?name=Urban%20Store", { method: "POST", body: new URLSearchParams({ name: "Urban Store", ...fields }) })))) as Record<string, unknown>;
    expect(await post({ intent: "pause" })).toMatchObject({ ok: true });
    expect(await post({ intent: "review" })).toMatchObject({ ok: true });
    expect((await db.vendor.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("pending");
    expect(await post({ intent: "vendor_delete", vendorId: o.id, confirm: "Urban Store" })).toMatchObject({ ok: true, deleted: true });
    expect(await db.vendor.count({ where: { shop } })).toBe(0);
  });
});
