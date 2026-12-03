import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { readIds, runEach } from "../app/lib/admin/bulk.server";

/**
 * Acting on several selected rows at once, on every list that has it:
 * Vendors (status, store listings, delete), Sign-ups (approve, decline),
 * Reviews (hide, show), Mail log (send again), product pairs (approve, reject).
 * Shop = PORTAL_SHOP from vitest.config.ts.
 */

const shop = "seller-panel-dev.myshopify.com";
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: "team@setustore.test" } } }, admin: { graphql: async () => { throw new Error("no store in tests"); } } }) },
  // The store can't be reached here: store listing updates report that, and nothing else depends on it.
  unauthenticated: { admin: async () => { throw new Error("Shopify can't be reached"); } },
}));
const pages = {
  vendors: await import("../app/routes/app.vendors"),
  signups: await import("../app/routes/app.signups"),
  reviews: await import("../app/routes/app.reviews"),
  mail: await import("../app/routes/app.mail"),
  pairs: await import("../app/routes/app.sync_.matches"),
};

const db = new PrismaClient();
const ADMIN = "admin:team@setustore.test";

async function cleanup() {
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.termsVersion.deleteMany({ where: { shop } });
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

type Answer = { ok: boolean; message?: string; error?: string };
const post = async (page: keyof typeof pages, fields: Record<string, string>): Promise<Answer> =>
  (await (pages[page].action as (a: unknown) => Promise<Answer>)({ request: new Request(`https://app.test/app/${page}`, { method: "POST", body: new URLSearchParams(fields) }), params: {}, context: {} }));
const ids = (...list: string[]) => JSON.stringify(list);

async function vendor(name: string, owner: string) {
  const v = await enableVendor(db, shop, name, "test");
  await addVendorUser(db, shop, v.id, owner, "Owner", ADMIN);
  await db.vendorUser.updateMany({ where: { shop, email: owner }, data: { status: "active" } }); // as if they had set their password
  return v;
}

describe("the shared pieces", () => {
  it("reads the selected ids safely", () => {
    const form = (v: string) => { const f = new FormData(); f.set("ids", v); return f; };
    expect(readIds(form('["a","b","a",""]'))).toEqual(["a", "b"]);
    expect(readIds(form("not json"))).toEqual([]);
    expect(readIds(form('{"a":1}'))).toEqual([]);
    expect(readIds(form(JSON.stringify(Array.from({ length: 600 }, (_, i) => `id${i}`))))).toHaveLength(500);
  });

  it("does each one, then says how many were done and which weren't, by name", async () => {
    const r = await runEach(["1", "2", "3"], async (id) => (id === "2" ? { ok: false, error: "already gone" } : { ok: true }), (n) => `${n} done`, (id) => `Row ${id}`);
    expect(r).toMatchObject({ ok: false, done: 2, failed: 1, message: "2 done" });
    expect(r.error).toBe("2 done. Not done (1): Row 2: already gone");
    expect(await runEach([], async () => ({ ok: true }), (n) => `${n}`)).toMatchObject({ ok: false, error: "Select at least one first." });
  });
});

describe("Vendors: selected vendors", () => {
  it("get one status together, and each one's owners hear about it", async () => {
    const a = await vendor("Urban Store", "a@urban.example");
    const b = await vendor("Kesar Crafts", "b@kesar.example");
    const c = await vendor("Noor Silver", "c@noor.example");
    expect(await post("vendors", { intent: "vendors_status", status: "paused", ids: ids(a.id, b.id) })).toMatchObject({ ok: true, message: "2 vendors set to Paused" });
    const st = Object.fromEntries((await db.vendor.findMany({ where: { shop } })).map((v) => [v.vendorName, v.status]));
    expect(st).toEqual({ "Urban Store": "paused", "Kesar Crafts": "paused", "Noor Silver": "active" });
    expect(await db.mailMessage.count({ where: { shop, template: "vendor_paused" } })).toBe(2);
    expect(await post("vendors", { intent: "vendors_status", status: "pending", ids: ids(a.id, b.id, c.id) })).toMatchObject({ ok: true, message: "3 vendors set to Needs approval" });
    expect(await post("vendors", { intent: "vendors_status", status: "closed", ids: ids(a.id) })).toMatchObject({ ok: false, error: "Choose Active, Needs approval or Paused." });
  });

  it("are deleted together only after typing “delete N vendors”", async () => {
    const a = await vendor("Urban Store", "a@urban.example");
    const b = await vendor("Kesar Crafts", "b@kesar.example");
    const keep = await vendor("Noor Silver", "c@noor.example");
    const wrong = await post("vendors", { intent: "vendors_delete", confirm: "delete 3 vendors", ids: ids(a.id, b.id) });
    expect(wrong).toMatchObject({ ok: false, error: "To delete, type “delete 2 vendors” exactly." });
    expect(await db.vendor.count({ where: { shop } })).toBe(3);

    expect(await post("vendors", { intent: "vendors_delete", confirm: "  Delete 2  Vendors ", ids: ids(a.id, b.id) })).toMatchObject({ ok: true, message: "2 vendors deleted" });
    expect((await db.vendor.findMany({ where: { shop } })).map((v) => v.id)).toEqual([keep.id]);
    expect(await db.vendorUser.count({ where: { shop } })).toBe(1);
    expect(await db.auditLog.count({ where: { shop, action: "vendor.deleted" } })).toBe(2);
  });

  it("say which store listings couldn't be updated, by vendor name", async () => {
    const a = await vendor("Urban Store", "a@urban.example");
    const r = await post("vendors", { intent: "vendors_listing", ids: ids(a.id, "gone") });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Not done (2): Urban Store:");
    expect(r.error).toContain("A vendor that no longer exists: no longer exists");
  });
});

describe("Sign-ups: selected sign-ups", () => {
  const signup = async (email: string) => {
    const r = await signUp(db, { name: email.split("@")[0], email, password: "Strong-test-password-1", phone: "+91 90000 11111" }, { shop });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return (await db.vendorUser.findFirstOrThrow({ where: { shop, email } })).id;
  };

  it("are approved together, each under the vendor name in its card; one without a name is left waiting", async () => {
    const x = await signup("x@one.example");
    const y = await signup("y@two.example");
    const z = await signup("z@three.example");
    const r = await post("signups", { intent: "signups_approve", ids: ids(x, y, z), names: JSON.stringify({ [x]: "Urban Store", [y]: "Kesar Crafts", [z]: " " }) });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("2 sign-ups approved – they can now see their orders. Not done (1): z: no vendor name given in its card");
    const users = await db.vendorUser.findMany({ where: { shop }, include: { vendor: true }, orderBy: { email: "asc" } });
    expect(users.map((u) => [u.email, u.status, u.vendor?.vendorName ?? null])).toEqual([
      ["x@one.example", "active", "Urban Store"], ["y@two.example", "active", "Kesar Crafts"], ["z@three.example", "pending", null],
    ]);
  });

  it("are declined together", async () => {
    const x = await signup("x@one.example");
    const y = await signup("y@two.example");
    expect(await post("signups", { intent: "signups_reject", ids: ids(x, y) })).toMatchObject({ ok: true, message: "2 sign-ups declined" });
    expect(await db.vendorUser.count({ where: { shop, status: "rejected" } })).toBe(2);
  });
});

describe("Reviews: selected reviews", () => {
  it("are hidden with one reason, and shown again, together", async () => {
    const v = await vendor("Urban Store", "a@urban.example");
    const review = (customerId: number) => db.vendorReview.create({ data: { shop, vendorId: v.id, customerId: BigInt(customerId), orderId: 1n, orderName: "#1003", authorName: "Meera", rating: 2, comment: "x" } });
    const [r1, r2, r3] = [await review(1), await review(2), await review(3)];
    expect(await post("reviews", { intent: "reviews_hide", ids: ids(r1.id, r2.id) })).toMatchObject({ ok: false, error: "Say why you're hiding these reviews. The vendors see the reason." });
    const hid = await post("reviews", { intent: "reviews_hide", reason: "Spam", ids: ids(r1.id, r2.id) });
    expect(hid).toMatchObject({ ok: true, message: "2 reviews hidden" });
    expect(hid.error).toContain("The rating on a store listing didn't update"); // once for the seller, not per review
    const status = async () => (await db.vendorReview.findMany({ where: { shop }, orderBy: { customerId: "asc" } })).map((r) => [r.status, r.hiddenReason]);
    expect(await status()).toEqual([["hidden", "Spam"], ["hidden", "Spam"], ["published", null]]);
    expect(await post("reviews", { intent: "reviews_show", ids: ids(r1.id, r2.id, r3.id) })).toMatchObject({ ok: true, message: "3 reviews shown again" });
    expect(await status()).toEqual([["published", null], ["published", null], ["published", null]]);
  });
});

describe("Mail log: selected mails", () => {
  it("go back in the queue together; a reset-link mail can't and says why", async () => {
    const mail = (template: string, status: "failed" | "bounced") => db.mailMessage.create({ data: { shop, audience: "seller", toEmail: "a@urban.example", template, subject: "s", body: "b", status, attempts: 5 } });
    const a = await mail("order_new", "failed");
    const b = await mail("commission_set", "bounced");
    const c = await mail("password_reset", "failed");
    const r = await post("mail", { intent: "mails_send_again", ids: ids(a.id, b.id, c.id) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^2 mails put back in the queue\. They go out within a minute\. Not done \(1\): .*one-time link/);
    expect((await db.mailMessage.findUniqueOrThrow({ where: { id: a.id } })).status).not.toBe("failed");
    expect((await db.mailMessage.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("failed");
  });
});

describe("Product pairs: selected pairs", () => {
  it("are approved or rejected together; a pair already decided says so", async () => {
    const v = await vendor("Urban Store", "a@urban.example");
    const pair = (n: number) => db.variantMapping.create({ data: { shop, vendorId: v.id, vendorVariantId: BigInt(n), vendorInventoryItemId: BigInt(n), vendorTitle: `Ring ${n}`, setuVariantId: BigInt(100 + n), setuInventoryItemId: BigInt(100 + n), setuTitle: `Ring ${n}`, matchMethod: "fuzzy", confidence: 70 } });
    const [p1, p2, p3] = [await pair(1), await pair(2), await pair(3)];
    expect(await post("pairs", { intent: "pairs_approve", ids: ids(p1.id, p2.id) })).toMatchObject({ ok: true, message: "2 pairs approved." });
    const r = await post("pairs", { intent: "pairs_reject", ids: ids(p2.id, p3.id) });
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("1 pair rejected.");
    expect(r.error).toContain("already decided");
    expect((await db.variantMapping.findMany({ where: { shop }, orderBy: { vendorVariantId: "asc" } })).map((m) => m.status)).toEqual(["approved", "approved", "rejected"]);
  });
});
