import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentity, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { blankForm, variantsFor, type ProductForm } from "../app/lib/products/form";
import { fillIndex, indexSummary } from "../app/lib/products/index.server";
import { configureProductAdmin, listMyProducts } from "../app/lib/products/portal.server";
import { APP_NAMESPACE, STATUS_KEY, configureProductCalls, readSummary, resetChannelCache } from "../app/lib/products/shopify.server";
import {
  approveProduct, approveProducts, deleteForGood, disapproveProduct, listTeamProducts, loadTeamProduct, restoreDeleted, saveProductTypes, setTeamStatus, settleProblem, teamCounts,
} from "../app/lib/products/team.server";
import { deleteMyProduct, loadMyProduct, saveMyProduct, type Me } from "../app/lib/products/vendor.server";
import { dashboard } from "../app/lib/admin/dashboard.server";
import { ONLINE, POS, fakeProductStore } from "./helpers/fake-products";

/**
 * Vendor products, step 4: the team's side. Approval records a product as on
 * sale only after Shopify confirms it; a failure puts it back to Draft and
 * onto the Problems list; reasons and history are kept; nothing here can be
 * reached without a Shopify admin session (the pages sit under /app).
 * Shopify is a stand-in. Shop = PORTAL_SHOP from vitest.config.ts.
 */

const who = vi.hoisted(() => ({ store: null as unknown as { graphql: unknown }, data: null as unknown }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: "team@setustore.test" } } }, admin: { graphql: who.store.graphql } }) },
  unauthenticated: { admin: async () => { throw new Error("not used"); } },
}));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show() {} } }) }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode }) => h("a", { href: to, ...rest }, children);
  const form = ({ children, ...rest }: { children?: ReactNode }) => h("form", rest, children);
  return { ...(await original<typeof import("react-router")>()), useLoaderData: () => who.data, useFetcher: () => ({ state: "idle", data: undefined, formData: undefined, Form: form, submit() {} }), Link: link, Form: form };
});
const listPage = await import("../app/routes/app.products");
const reviewPage = await import("../app/routes/app.products_.$id");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const TEAM = "admin:team@setustore.test";
let store = fakeProductStore();
configureProductCalls({ pauseMs: 1 });

async function cleanup() {
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.shopSetting.deleteMany({ where: { shop } });
  await db.portalSetting.deleteMany({ where: { shop } });
}
beforeEach(async () => {
  await cleanup();
  store = fakeProductStore();
  who.store = store;
  configureProductAdmin(async () => store.graphql);
  resetChannelCache();
  await db.shopSetting.create({ data: { shop, adminEmails: ["approvals@setustore.test"] } });
});
afterAll(async () => {
  configureProductAdmin(null);
  await cleanup();
  await db.$disconnect();
});

async function owner(vendorName: string, email: string) {
  const vendor = await enableVendor(db, shop, vendorName, "test");
  await addVendorUser(db, shop, vendor.id, email, "Owner", "test");
  const r = await signUp(db, { name: "Owner", email, password: "Strong-test-password-1", phone: "+91 98765 43210" }, { shop });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  const id = await getIdentity(db, shop, r.token);
  return { vendor, me: { shop, user: id!.user, vendor: id!.vendor! } as Me };
}
let n = 0;
const token = () => `team${String(++n).padStart(4, "0")}abcdefghijklmnopqrst`;
function candle(over: Partial<ProductForm> = {}): ProductForm {
  const options = [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }];
  const base = blankForm();
  return { ...base, title: "Ribbed Pillar Candle", descriptionHtml: "<p>Hand poured.</p>", descriptionTouched: true, productType: "Pillar Candle", hsCode: "340600",
    options, variants: variantsFor(options, base.variants).map((v, i) => ({ ...v, price: i === 0 ? "330" : "300", sku: "ASH-PIL-01", quantity: "50" })), ...over };
}
/** A vendor sends a new product for approval. */
async function submitted(me: Me, over: Partial<ProductForm> = {}) {
  const id = token();
  const r = await saveMyProduct(db, store.graphql, me, { id: null, token: id, form: candle(over), intent: "submit" });
  if (!r.ok) throw new Error(r.error);
  return id;
}
const rowOf = (id: string) => db.marketplaceProduct.findUniqueOrThrow({ where: { id } });
const inStore = async (id: string) => store.products.get(`gid://shopify/Product/${(await rowOf(id)).shopifyProductId}`)!;
const subs = (productId: string) => db.productSubmission.findMany({ where: { productId }, orderBy: { number: "asc" } });
const mails = async (template: string) => (await db.mailMessage.findMany({ where: { shop, template }, orderBy: { createdAt: "asc" } })).map((m) => ({ to: m.toEmail, subject: m.subject, body: m.body }));
const actions = async () => (await db.auditLog.findMany({ where: { shop, action: { startsWith: "product." } }, orderBy: { at: "asc" } })).map((l) => l.action);

type Fn = (a: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
const call = async (fn: unknown, request: Request, params: Record<string, string> = {}) => {
  try { return { data: (await (fn as Fn)({ request, params, context: {} })) as Record<string, unknown>, status: 200 }; } catch (e) { if (e instanceof Response) return { data: {} as Record<string, unknown>, status: e.status }; throw e; }
};
const post = (path: string, fields: Record<string, string>) => new Request("https://app.test" + path, { method: "POST", body: new URLSearchParams(fields) });

describe("approval", () => {
  it("test 1: a new product goes live only after Shopify confirms the status and the channels", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    expect((await inStore(id)).status).toBe("DRAFT");
    expect([...(await inStore(id)).published]).toEqual([]);
    expect(await teamCounts(db, shop)).toEqual({ waiting: 1, disapproved: 0, problems: 0, deleted: 0 });
    // One mail to the team for what is waiting; a second product in the same hour does not send another.
    await submitted(a.me, { title: "Second Candle" });
    expect(await mails("admin_products_waiting")).toMatchObject([{ to: "approvals@setustore.test", subject: "1 product is waiting for approval" }]);

    const r = await call(reviewPage.action, post(`/app/products/${id}`, { intent: "approve" }), { id });
    expect(r.data).toMatchObject({ ok: true, message: "“Ribbed Pillar Candle” is approved and on sale." });
    const p = await inStore(id);
    expect(p.status).toBe("ACTIVE");
    expect([...p.published].sort()).toEqual([ONLINE, POS].sort());
    expect(p.metafields.get(`${APP_NAMESPACE}.${STATUS_KEY}`)).toBe("active");
    const row = await rowOf(id);
    expect(row).toMatchObject({ status: "active", shopifyStatus: "ACTIVE", published: true, everApproved: true, approvedBy: TEAM, syncState: "in_step" });
    expect((row.approvedCopy as { title: string }).title).toBe("Ribbed Pillar Candle");
    expect(row.approvedFingerprint).toMatch(/^[a-f0-9]{32}$/);
    expect(await subs(id)).toMatchObject([{ number: 1, decision: "approved", decidedBy: TEAM, waitingKey: null }]);
    expect(await mails("product_approved")).toMatchObject([{ to: "nusrat@ashnur.example", subject: "“Ribbed Pillar Candle” is approved and on sale" }]);
    expect((await actions()).filter((x) => x === "product.approved")).toHaveLength(1);
    // The vendor sees it as Active.
    expect((await listMyProducts(db, { shop, vendorId: a.vendor.id }, { tab: "active" })).products.map((x) => x.title)).toEqual(["Ribbed Pillar Candle"]);
    // Approving again is refused; nothing is recorded twice.
    expect(await approveProduct(db, store.graphql, shop, id, TEAM)).toEqual({ ok: false, error: "The product is already Active." });
  });

  it("test 12: when Shopify fails during approval the product is not recorded as approved, goes back to Draft, and is listed under Problems", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);

    // The publish step fails.
    store.fail("SetuProductPublish", "userError");
    const first = await approveProduct(db, store.graphql, shop, id, TEAM);
    expect(first).toMatchObject({ ok: false, error: expect.stringContaining("back to Draft in Shopify") });
    expect((await inStore(id)).status).toBe("DRAFT");
    expect(await rowOf(id)).toMatchObject({ status: "requires_approval", everApproved: false, approvedAt: null, syncState: "failed", syncError: expect.stringContaining("Approval did not go through") });
    expect(await subs(id)).toMatchObject([{ decision: "waiting" }]);
    expect(await mails("product_approved")).toEqual([]);
    expect((await actions())).not.toContain("product.approved");
    const problems = await listTeamProducts(db, shop, { tab: "problems" });
    expect(problems.products).toMatchObject([{ id, problem: expect.stringContaining("Approval did not go through") }]);
    expect((await dashboard(db, shop)).alerts.map((x) => x.key)).toEqual(expect.arrayContaining(["products_waiting", "products_problems"]));

    // The status step fails (Shopify cannot be reached at all).
    store.fail("SetuProductStatus", "network", 6);
    expect((await approveProduct(db, store.graphql, shop, id, TEAM)).ok).toBe(false);
    expect((await inStore(id)).status).toBe("DRAFT");
    expect((await rowOf(id)).status).toBe("requires_approval");

    // Shopify says Active but the channel did not take: still not approved.
    const real = store.graphql;
    const lying = (async (q: string, o?: { variables?: Record<string, unknown> }) => (/SetuProductPublish/.test(q) ? ({ json: async () => ({ data: { publishablePublish: { userErrors: [] } } }) } as Response) : real(q, o))) as typeof real;
    expect(await approveProduct(db, lying, shop, id, TEAM)).toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect((await inStore(id)).status).toBe("DRAFT");
    expect((await rowOf(id)).everApproved).toBe(false);

    // Read again clears the mark; then approval goes through.
    expect(await settleProblem(db, store.graphql, shop, id, TEAM)).toMatchObject({ ok: true });
    expect((await teamCounts(db, shop)).problems).toBe(0);
    expect((await approveProduct(db, store.graphql, shop, id, TEAM)).ok).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: "active", syncState: "in_step", syncError: null });
  });

  it("the product's Vendor in Shopify must be the owning vendor's, or approval is refused", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    (await inStore(id)).vendor = "Urban Store";
    const r = await approveProduct(db, store.graphql, shop, id, TEAM);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("Vendor is “Urban Store”, not “Ashnur”") });
    expect((await inStore(id)).status).toBe("DRAFT");
    expect(store.callsOf("SetuProductStatus")).toHaveLength(0);
    expect(await db.auditLog.count({ where: { shop, action: "product.refused" } })).toBe(1);
  });
});

describe("disapproval and sending again", () => {
  it("tests 5 and 6: the reason is kept on that submission and shown to the vendor; a second submission leaves the first as it was", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    const r = await call(reviewPage.action, post(`/app/products/${id}`, { intent: "disapprove", reason: "  The photos are too dark.  " }), { id });
    expect(r.data).toMatchObject({ ok: true });
    expect((await inStore(id)).status).toBe("DRAFT");
    expect(await rowOf(id)).toMatchObject({ status: "disapproved", everApproved: false });
    expect(await subs(id)).toMatchObject([{ number: 1, decision: "disapproved", reason: "The photos are too dark.", decidedBy: TEAM }]);
    expect(await mails("product_disapproved")).toMatchObject([{ to: "nusrat@ashnur.example", body: expect.stringContaining("Reason: The photos are too dark.") }]);
    // In the vendor's list and form.
    expect((await listMyProducts(db, { shop, vendorId: a.vendor.id })).products[0]).toMatchObject({ status: "disapproved", reason: "The photos are too dark." });
    const page = await loadMyProduct(db, store.graphql, a.me, id);
    expect(page.reason).toBe("The photos are too dark.");

    // The vendor changes it and sends it again.
    const f = structuredClone(page.form); f.descriptionHtml = "<p>Hand poured. New photos.</p>"; f.descriptionTouched = true;
    expect((await saveMyProduct(db, store.graphql, a.me, { id, version: page.version, form: f, intent: "submit" })).ok).toBe(true);
    const review = (await loadTeamProduct(db, store.graphql, shop, id))!;
    expect(review.history.map((h) => [h.number, h.kind, h.decision, h.reason])).toEqual([[2, "resubmission", "waiting", null], [1, "new", "disapproved", "The photos are too dark."]]);
    const list = await listTeamProducts(db, shop, { tab: "waiting" });
    expect(list.products).toMatchObject([{ id, note: "Sent again after disapproval (submission 2)" }]);

    // Disapproving without a reason is allowed.
    expect((await disapproveProduct(db, store.graphql, shop, id, TEAM, "")).ok).toBe(true);
    expect((await subs(id)).map((s) => [s.number, s.decision, s.reason])).toEqual([[1, "disapproved", "The photos are too dark."], [2, "disapproved", null]]);
  });

  it("test 4: an edit to a product on sale shows what changed; disapproved, the approved version can be restored", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    await approveProduct(db, store.graphql, shop, id, TEAM);
    const page = await loadMyProduct(db, store.graphql, a.me, id);
    const f = structuredClone(page.form); f.descriptionHtml = "<p>Now with palm wax.</p>"; f.descriptionTouched = true; f.variants[0].price = "350"; f.tags = ["New"];
    expect(await saveMyProduct(db, store.graphql, a.me, { id, version: page.version, form: f, intent: "submit" })).toMatchObject({ ok: true, status: "requires_approval" });
    expect((await inStore(id)).status).toBe("DRAFT"); // off sale at once

    const review = (await loadTeamProduct(db, store.graphql, shop, id))!;
    expect(review.status).toBe("requires_approval");
    expect(review.changes).toEqual(expect.arrayContaining([
      { field: "Description", from: "<p>Hand poured.</p>", to: "<p>Now with palm wax.</p>", reviewFree: false },
      expect.objectContaining({ field: "Price of 5-49 units", from: "330.00", to: "350.00", reviewFree: true }),
      expect.objectContaining({ field: "Tags" }),
    ]));
    expect(review.canRestore).toBe(true);
    expect((await listTeamProducts(db, shop)).products[0].note).toBe("Edit to a product that was on sale (submission 2)");

    expect((await disapproveProduct(db, store.graphql, shop, id, TEAM, "Palm wax is not allowed.")).ok).toBe(true);
    const restored = await call(reviewPage.action, post(`/app/products/${id}`, { intent: "restore_approved" }), { id });
    expect(restored.data).toMatchObject({ ok: true, message: "The last approved version of “Ribbed Pillar Candle” is back on sale." });
    const p = await inStore(id);
    expect(p).toMatchObject({ status: "ACTIVE", descriptionHtml: "<p>Hand poured.</p>", tags: [] });
    expect(p.variants.map((v) => v.price)).toEqual(["330.00", "300.00"]);
    expect(p.variants.map((v) => v.quantity)).toEqual([50, 50]); // stock is left alone
    expect([...p.published]).toContain(ONLINE);
    expect(await rowOf(id)).toMatchObject({ status: "active" });
    expect(((await loadTeamProduct(db, store.graphql, shop, id))!).changes).toEqual([]);

    // Approving an edit makes the edited version the approved one.
    const again = await loadMyProduct(db, store.graphql, a.me, id);
    const g = structuredClone(again.form); g.tags = ["Soy"];
    await saveMyProduct(db, store.graphql, a.me, { id, version: again.version, form: g, intent: "submit" });
    expect((await approveProduct(db, store.graphql, shop, id, TEAM)).ok).toBe(true);
    expect(((await rowOf(id)).approvedCopy as { tags: string[] }).tags).toEqual(["Soy"]);
  });
});

describe("status management", () => {
  it("test 9: the team sets Draft, Archived, Unlisted, Requires approval and Active, each with its Shopify status", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    const set = async (to: string) => (await call(reviewPage.action, post(`/app/products/${id}`, { intent: "status", to }), { id })).data;
    const state = async () => [(await rowOf(id)).status, (await inStore(id)).status, [...(await inStore(id)).published].includes(ONLINE)];

    expect(await set("draft")).toMatchObject({ ok: true });
    expect(await state()).toEqual(["draft", "DRAFT", false]);
    expect(await subs(id)).toMatchObject([{ decision: "withdrawn", decidedBy: TEAM }]);

    expect(await set("unlisted")).toMatchObject({ ok: true }); // counts as approval of what is there
    expect(await state()).toEqual(["unlisted", "UNLISTED", true]);
    expect((await rowOf(id)).everApproved).toBe(true);

    expect(await set("active")).toMatchObject({ ok: true });
    expect(await state()).toEqual(["active", "ACTIVE", true]);

    expect(await set("archived")).toMatchObject({ ok: true });
    expect((await state()).slice(0, 2)).toEqual(["archived", "ARCHIVED"]);
    // The vendor cannot touch an archived product.
    const page = await loadMyProduct(db, store.graphql, a.me, id);
    expect(page.canEdit).toBe(false);
    expect(await saveMyProduct(db, store.graphql, a.me, { id, version: page.version, form: page.form, intent: "submit" })).toMatchObject({ ok: false });

    expect(await set("requires_approval")).toMatchObject({ ok: true });
    expect((await state()).slice(0, 2)).toEqual(["requires_approval", "DRAFT"]);
    expect((await subs(id)).at(-1)).toMatchObject({ decision: "waiting", submittedBy: TEAM, kind: "status_request" });

    expect(await set("disapproved")).toMatchObject({ ok: true });
    expect((await state()).slice(0, 2)).toEqual(["disapproved", "DRAFT"]);
    expect(await set("disapproved")).toMatchObject({ ok: false, error: "The product is already Disapproved." });
    expect(await set("nonsense")).toMatchObject({ ok: false, error: "Choose a status." });
    expect(await setTeamStatus(db, store.graphql, "someone-else.myshopify.com", id, "active", TEAM)).toMatchObject({ ok: false, error: "This product was not found." });
  });

  it("a product made live in Shopify admin without approval is flagged, and can be put back to Draft", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me);
    const p = await inStore(id);
    p.status = "ACTIVE"; p.published.add(ONLINE);
    await indexSummary(db, shop, (await readSummary(store.graphql, shop, p.id))!, "webhook");
    expect(await rowOf(id)).toMatchObject({ status: "requires_approval", syncState: "out_of_step" });
    expect((await listTeamProducts(db, shop, { tab: "problems" })).products).toMatchObject([{ id, problem: expect.stringContaining("has not been approved") }]);

    expect(await settleProblem(db, store.graphql, shop, id, TEAM)).toMatchObject({ ok: false, error: expect.stringContaining("Approve it, or put it back to Draft") });
    expect((await call(listPage.action, post("/app/products", { intent: "problem_draft", id }))).data).toMatchObject({ ok: true });
    expect(p.status).toBe("DRAFT");
    expect(await rowOf(id)).toMatchObject({ status: "requires_approval", syncState: "in_step" });
  });

  it("a product the vendor deleted can be restored as a Draft or deleted for good, and nothing else", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const one = await submitted(a.me), two = await submitted(a.me, { title: "Second Candle" });
    for (const id of [one, two]) { await approveProduct(db, store.graphql, shop, id, TEAM); expect((await deleteMyProduct(db, store.graphql, a.me, id)).ok).toBe(true); }
    expect((await listTeamProducts(db, shop, { tab: "deleted" })).products.map((p) => [p.title, p.deleted?.by])).toEqual(expect.arrayContaining([["Ribbed Pillar Candle", "nusrat@ashnur.example"], ["Second Candle", "nusrat@ashnur.example"]]));
    expect(await approveProduct(db, store.graphql, shop, one, TEAM)).toMatchObject({ ok: false, error: expect.stringContaining("Restore it first") });

    expect((await restoreDeleted(db, store.graphql, shop, one, TEAM)).ok).toBe(true);
    expect(await rowOf(one)).toMatchObject({ status: "draft", deletedAt: null });
    expect((await inStore(one)).status).toBe("DRAFT");
    expect((await listMyProducts(db, { shop, vendorId: a.vendor.id })).products.map((p) => p.title)).toEqual(["Ribbed Pillar Candle"]);

    const gid = `gid://shopify/Product/${(await rowOf(two)).shopifyProductId}`;
    expect((await deleteForGood(db, store.graphql, shop, two, TEAM)).ok).toBe(true);
    expect(store.products.has(gid)).toBe(false);
    expect(await db.marketplaceProduct.count({ where: { id: two } })).toBe(0);
    // A product that is not vendor-deleted cannot be deleted from here.
    expect(await deleteForGood(db, store.graphql, shop, one, TEAM)).toMatchObject({ ok: false });
    expect(store.products.size).toBe(1);
  });
});

describe("the list, several at once, and settings", () => {
  it("tabs, search by vendor and words, and approving several: each on its own, the ones not done named with why", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const one = await submitted(a.me), two = await submitted(a.me, { title: "Second Candle" }), three = await submitted(u.me, { title: "Statement Ring" });
    (await inStore(two)).vendor = "Somebody Else";

    const page = await call(listPage.loader, new Request("https://app.test/app/products"));
    const d = page.data as { counts: Record<string, number>; list: Awaited<ReturnType<typeof listTeamProducts>> };
    expect(d.counts).toEqual({ waiting: 3, disapproved: 0, problems: 0, deleted: 0 });
    expect(d.list.products.map((p) => [p.title, p.vendor.name, p.note])).toEqual([["Ribbed Pillar Candle", "Ashnur", "New product"], ["Second Candle", "Ashnur", "New product"], ["Statement Ring", "Urban Store", "New product"]]);
    who.data = { ...d, vendors: [], reasons: [], reasonMax: 1000, statuses: [] };
    const html = renderToStaticMarkup(createElement(listPage.default));
    for (const part of ["Requires approval", "Disapproved", "Problems", "Deleted by vendor", "Find any product", "Statement Ring", "Urban Store", `/app/products/${one}`]) expect(html).toContain(part);

    expect((await listTeamProducts(db, shop, { tab: "all", vendorId: u.vendor.id })).products.map((p) => p.title)).toEqual(["Statement Ring"]);
    expect((await listTeamProducts(db, shop, { tab: "all", q: "second" })).products.map((p) => p.title)).toEqual(["Second Candle"]);
    expect((await listTeamProducts(db, "someone-else.myshopify.com", { tab: "all" })).total).toBe(0);

    const r = await call(listPage.action, post("/app/products", { intent: "products_approve", ids: JSON.stringify([one, two, three, "nope"]) }));
    expect(r.data).toMatchObject({ ok: false, done: 2, failed: 2 });
    expect(String(r.data.error)).toContain("2 products approved and on sale.");
    expect(String(r.data.error)).toContain("Second Candle: In Shopify this product's Vendor is “Somebody Else”");
    expect(String(r.data.error)).toContain("A product: This product was not found.");
    expect([(await rowOf(one)).status, (await rowOf(two)).status, (await rowOf(three)).status]).toEqual(["active", "requires_approval", "active"]);

    const dis = await call(listPage.action, post("/app/products", { intent: "products_disapprove", ids: JSON.stringify([two]), reason: "Wrong vendor." }));
    expect(dis.data).toMatchObject({ ok: true, done: 1 });
    expect((await listTeamProducts(db, shop, { tab: "disapproved" })).products).toMatchObject([{ id: two, reason: "Wrong vendor." }]);
    const st = await call(listPage.action, post("/app/products", { intent: "products_status", ids: JSON.stringify([one, three]), to: "draft" }));
    expect(st.data).toMatchObject({ ok: true, message: "2 products set to Draft." });
    expect(await approveProducts(db, store.graphql, shop, [], TEAM)).toMatchObject({ ok: false, error: "Select at least one first." });
  });

  it("the review page shows the product as it is in Shopify, and a product of another store is not found", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await submitted(a.me, { descriptionHtml: "<p>Hand poured.</p><script>alert(1)</script>" });
    const page = await call(reviewPage.loader, new Request(`https://app.test/app/products/${id}`), { id });
    const p = (page.data as { p: NonNullable<Awaited<ReturnType<typeof loadTeamProduct>>> }).p;
    expect(p).toMatchObject({ status: "requires_approval", vendor: { name: "Ashnur" }, vendorMismatch: false, inShopify: { status: "DRAFT", published: false, adminUrl: expect.stringContaining("admin.shopify.com/store/seller-panel-dev/products/") } });
    expect(p.content?.variants.map((v) => [v.options[0], v.price, v.sku, v.hsCode])).toEqual([["5-49 units", "330.00", "ASH-PIL-01", "340600"], ["50-99 units", "300.00", "ASH-PIL-01", "340600"]]);
    who.data = page.data;
    const html = renderToStaticMarkup(createElement(reviewPage.default));
    for (const part of ["Approve and put on sale", "Disapprove", "Or set the status", "Review history", "Hand poured.", "Order Quantity: 5-49 units, 50-99 units", "ASH-PIL-01", "Open in Shopify admin", "New product"]) expect(html).toContain(part);
    expect(html).not.toContain("<script>alert");
    mkdirSync(".cache/admin-preview", { recursive: true });
    writeFileSync(".cache/admin-preview/product-review.html", `<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;max-width:1000px;margin:24px auto">${html}`);
    expect(readFileSync(".cache/admin-preview/product-review.html", "utf8").length).toBeGreaterThan(1000);

    expect((await call(reviewPage.loader, new Request("https://app.test/app/products/nope"), { id: "nope" })).status).toBe(404);
    await db.marketplaceProduct.update({ where: { id }, data: { shop: "someone-else.myshopify.com" } }).catch(() => {});
    expect((await call(reviewPage.loader, new Request(`https://app.test/app/products/${id}`), { id })).status).toBe(404);
    expect((await call(reviewPage.action, post(`/app/products/${id}`, { intent: "approve" }), { id })).data).toMatchObject({ ok: false, error: "This product was not found." });
    await db.marketplaceProduct.deleteMany({ where: { id } });
  });

  it("the product-type list is the team's: saved in Settings, then the only types a vendor can choose", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    expect(await saveProductTypes(db, shop, " Pillar Candle \n\nDiya\npillar candle\nCushion   Cover", TEAM)).toMatchObject({ ok: true, message: expect.stringContaining("3 product types") });
    expect((await db.portalSetting.findUniqueOrThrow({ where: { shop } })).productTypes).toEqual(["Pillar Candle", "Diya", "Cushion Cover"]);
    expect(await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(), form: candle({ productType: "Anything" }), intent: "draft" })).toMatchObject({ ok: false, errors: { productType: "Choose a product type from the list." } });
    expect((await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(), form: candle({ productType: "Diya" }), intent: "draft" })).ok).toBe(true);
    // Products made in Shopify admin keep the type they have.
    store.seed({ title: "Old Lamp", vendor: "Ashnur", productType: "Lamp" });
    await fillIndex(db, store.graphql, shop, "test");
    const lamp = await db.marketplaceProduct.findFirstOrThrow({ where: { shop, title: "Old Lamp" } });
    const page = await loadMyProduct(db, store.graphql, a.me, lamp.id);
    const f = structuredClone(page.form); f.variants[0].price = "120";
    expect((await saveMyProduct(db, store.graphql, a.me, { id: lamp.id, version: page.version, form: f, intent: "submit" })).ok).toBe(true);
    expect(await saveProductTypes(db, shop, "", TEAM)).toMatchObject({ ok: true, message: expect.stringContaining("type the product type themselves") });
  });
});
