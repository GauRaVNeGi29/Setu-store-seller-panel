import { PrismaClient } from "@prisma/client";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, getIdentity, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { loadGrid, saveGrid } from "../app/lib/products/bulk.server";
import { confirmImport, importSettled, loadImport, startImport } from "../app/lib/products/import.server";
import { approveProduct, listTeamProducts } from "../app/lib/products/team.server";
import { parseCsv } from "../app/lib/products/csv";
import { blankForm } from "../app/lib/products/form";
import { fillIndex } from "../app/lib/products/index.server";
import { configureProductAdmin, resetVendorReads, exportCsv, exportTargets } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import { saveMyProduct, type Me } from "../app/lib/products/vendor.server";
import { fakeProductStore } from "./helpers/fake-products";

/**
 * Step 7: the plan's acceptance tests that had no test of their own yet
 * (2, 7, 11) and the bulk-edit wording of 13. The others are named in their
 * own files: 1, 4, 5, 6, 9, 12 in products-team, 3 and 10 in products-import
 * ("test 8" and "test 13 (round trip)" there, from an earlier numbering),
 * 8 in products-form, products-portal and products-import. Shopify is a
 * stand-in; the run on the dev store is separate.
 */

const who = vi.hoisted(() => ({ data: null as unknown, action: undefined as unknown }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  // Only what a plain element understands is passed on (the router's own props, such as preventScrollReset, are not).
  const link = ({ to, children, className }: { to: string; children?: ReactNode; className?: string }) => h("a", { href: to, className }, children);
  const form = ({ children, id, method, action, className }: { children?: ReactNode; id?: string; method?: string; action?: string; className?: string }) => h("form", { id, method, action, className }, children);
  return { ...(await original<typeof import("react-router")>()), useLoaderData: () => who.data, useActionData: () => who.action, useNavigation: () => ({ state: "idle" }), useRevalidator: () => ({ state: "idle", revalidate() {} }), useSubmit: () => () => {}, Link: link, Form: form };
});
const listPage = await import("../app/routes/portal.products._index");
const productPage = await import("../app/routes/portal.products.$productId");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const PW = "Strong-test-password-1";
let store = fakeProductStore();
configureProductCalls({ pauseMs: 1 });

async function cleanup() {
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(async () => {
  await cleanup();
  store = fakeProductStore();
  configureProductAdmin(async () => store.graphql);
  resetChannelCache();
  resetVendorReads();
});
afterAll(async () => {
  configureProductAdmin(null);
  await cleanup();
  await db.$disconnect();
});

async function owner(vendorName: string, email: string) {
  const vendor = await enableVendor(db, shop, vendorName, "test");
  await addVendorUser(db, shop, vendor.id, email, "Owner", "test");
  const r = await signUp(db, { name: "Owner", email, password: PW, phone: "+91 98765 43210" }, { shop });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  const id = await getIdentity(db, shop, r.token);
  return { vendor, cookie: `${COOKIE_NAME}=${encodeURIComponent(r.token)}`, me: { shop, user: id!.user, vendor: id!.vendor! } as Me };
}
type Owner = Awaited<ReturnType<typeof owner>>;
const viewer = (a: Owner): Me => ({ ...a.me, user: { ...a.me.user, role: "member", access: "view" } } as unknown as Me);

/** A draft made through the product page's save, with one variant. */
async function draft(a: Owner, title: string, price = "100", quantity = "5") {
  const b = blankForm();
  const r = await saveMyProduct(db, store.graphql, a.me, { id: null, token: [...title].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(32, "0").slice(0, 32), intent: "draft", form: { ...b, title, variants: [{ ...b.variants[0], price, quantity, sku: `SKU-${title}` }] } });
  if (!r.ok) throw new Error(r.error);
  return r.id;
}
/** A product that is on sale in the store, read into the seller's list as Active. */
async function live(a: Owner, title: string) {
  const p = store.seed({ title, vendor: a.vendor.vendorName, status: "ACTIVE", options: [{ name: "Size", values: ["S", "M"] }] }, [{ sku: `${title}-S`, price: "200.00", options: [{ name: "Size", value: "S" }], quantity: 4 }, { sku: `${title}-M`, price: "220.00", options: [{ name: "Size", value: "M" }], quantity: 6 }]);
  await fillIndex(db, store.graphql, shop, "test");
  const row = await db.marketplaceProduct.findFirstOrThrow({ where: { shop, title } });
  return { row, p };
}
const statusOf = async (id: string) => (await db.marketplaceProduct.findUniqueOrThrow({ where: { id } })).status;
const form = (pairs: [string, string][]) => { const f = new FormData(); for (const [k, v] of pairs) f.append(k, v); return f; };

const TEAM = "admin:team@setustore.test";
const csvFile = (rows: Record<string, string>[]) => {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const q = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return Buffer.from([cols.join(","), ...rows.map((r) => cols.map((c) => q(r[c] ?? "")).join(","))].join("\r\n") + "\r\n", "utf8");
};
async function importFile(a: Owner, rows: Record<string, string>[]) {
  const up = await startImport(db, a.me, { name: "products.csv", bytes: csvFile(rows) });
  if (!up.ok) throw new Error(up.error);
  await importSettled(up.jobId);
  expect(await confirmImport(db, a.me, up.jobId)).toEqual({ ok: true });
  await importSettled(up.jobId);
  return (await loadImport(db, { shop, vendorId: a.vendor.id }, up.jobId))!;
}
const mine = (a: Owner) => [...store.products.values()].filter((p) => p.vendor === a.vendor.vendorName);

describe("acceptance", () => {
  it("test 2: importing 20 products makes 20 Draft products in the store, all waiting for approval and all in the team's list", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const done = await importFile(a, Array.from({ length: 20 }, (_, i) => ({ Title: `Cup ${String(i + 1).padStart(2, "0")}`, "URL handle": `cup-${i + 1}`, SKU: `CUP-${i + 1}`, Price: "100", Status: "active" })));
    expect(done).toMatchObject({ state: "done", created: 20, failed: 0 });
    expect(mine(a)).toHaveLength(20);
    expect(mine(a).every((p) => p.status === "DRAFT" && p.published.size === 0)).toBe(true); // nothing is on sale before approval
    const rows = await db.marketplaceProduct.findMany({ where: { shop, vendorId: a.vendor.id } });
    expect(rows.map((r) => r.status)).toEqual(Array(20).fill("requires_approval"));
    expect(await db.productSubmission.count({ where: { shop, decision: "waiting", productId: { in: rows.map((r) => r.id) } } })).toBe(20);
    const waiting = JSON.stringify(await listTeamProducts(db, shop, { tab: "waiting" }));
    for (let i = 1; i <= 20; i++) expect(waiting).toContain(`Cup ${String(i).padStart(2, "0")}`);
  });

  it("test 7: a vendor can't approve or publish by a direct request: unknown statuses are refused, and approval fields slipped into a save change nothing", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const id = await draft(a, "Cup One");
    const post = async (pairs: [string, string][]) => (productPage.action as (x: unknown) => Promise<unknown>)({ request: new Request(`https://portal.test/portal/products/${id}`, { method: "POST", headers: { Cookie: a.cookie }, body: form(pairs) }), params: { productId: id }, context: {} });
    for (const to of ["active", "approved", "archived", "disapproved", "ACTIVE"]) await expect(post([["intent", "move"], ["to", to]])).rejects.toMatchObject({ status: 400 });
    await expect(post([["intent", "approve"]])).rejects.toMatchObject({ status: 400 });
    expect(await statusOf(id)).toBe("draft");

    // A save with every approval-looking field a vendor might add: it is saved as any submission is, Draft in the store and waiting.
    const loaded = (await loadGrid(db, store.graphql, a.me, [id]))[0];
    const b = blankForm();
    const sneaky = { ...b, title: "Cup One", variants: [{ ...b.variants[0], id: loaded.variants[0].id, price: "100", quantity: "5", quantityWas: "5", sku: "SKU-Cup One" }], status: "ACTIVE", marketplaceStatus: "active", approved: true, everApproved: true, published: true, vendor: "Urban Store", decision: "approved" };
    const saved = await saveMyProduct(db, store.graphql, a.me, { id, version: loaded.version, intent: "submit", form: sneaky });
    expect(saved).toMatchObject({ ok: true, status: "requires_approval" });
    const inStore = mine(a)[0];
    expect([inStore.status, inStore.published.size, inStore.vendor]).toEqual(["DRAFT", 0, "Ashnur"]);
    const row = await db.marketplaceProduct.findUniqueOrThrow({ where: { id } });
    expect([row.status, row.everApproved]).toEqual(["requires_approval", false]);
    // The same through the bulk routes and the grid: no status field exists there, and the status stays what the rules make it.
    await saveGrid(db, store.graphql, a.me, form([["id", id], [`version.${id}`, String(row.version)], [`title.${id}`, "Cup One"], [`status.${id}`, "active"], [`approved.${id}`, "1"]]));
    expect(await statusOf(id)).toBe("requires_approval");
    expect(mine(a)[0].status).toBe("DRAFT");
  });

  it("test 11: a product with 2 options, 12 variants and 6 pictures keeps every variant and picture through import, edit, approval and export", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const sizes = ["S", "M", "L", "XL"], finishes = ["Gold", "Antique", "Polished"];
    const lines = sizes.flatMap((s) => finishes.map((f) => ({ s, f })));
    await importFile(a, lines.map(({ s, f }, i) => ({
      "URL handle": "brass-bell", Title: i === 0 ? "Brass Bell" : "", Status: i === 0 ? "active" : "", "Option1 name": i === 0 ? "Size" : "", "Option1 value": s, "Option2 name": i === 0 ? "Finish" : "", "Option2 value": f,
      SKU: `BELL-${s}-${f}`, Price: String(200 + i), "Inventory quantity": String(i), "Product image URL": i < 6 ? `https://pics.ashnur.example/bell-${i + 1}.jpg` : "", "Image position": i < 6 ? String(i + 1) : "",
    })));
    const bell = () => mine(a)[0];
    expect([bell().options.map((o) => [o.name, o.values.length]), bell().variants.length, bell().media.length]).toEqual([[["Size", 4], ["Finish", 3]], 12, 6]);
    const variantIds = bell().variants.map((v) => v.id), pictureIds = bell().media.map((m) => m.id);
    const skuOf = () => Object.fromEntries(bell().variants.map((v) => [v.id, `${v.sku}|${v.options.map((o) => o.value).join("/")}`]));
    const skus = skuOf();
    const row = await db.marketplaceProduct.findFirstOrThrow({ where: { shop, vendorId: a.vendor.id } });
    const same = () => { expect(bell().variants.map((v) => v.id)).toEqual(variantIds); expect(bell().media.map((m) => m.id)).toEqual(pictureIds); expect(skuOf()).toEqual(skus); };

    // Approved and on sale.
    expect(await approveProduct(db, store.graphql, shop, row.id, TEAM)).toMatchObject({ ok: true });
    expect(bell().status).toBe("ACTIVE"); same();
    // A price edit in the bulk editor (stays on sale), then a tag edit (goes for approval), then approval again.
    let grid = (await loadGrid(db, store.graphql, a.me, [row.id]))[0];
    expect(grid.variants).toHaveLength(12);
    expect(await saveGrid(db, store.graphql, a.me, form([["id", row.id], [`version.${row.id}`, String(grid.version)], ...grid.variants.flatMap((v): [string, string][] => [[`v.${row.id}`, v.id], [`price.${v.id}`, "250"]])]))).toMatchObject([{ ok: true }]);
    expect([bell().status, await statusOf(row.id), bell().variants.every((v) => v.price === "250.00")]).toEqual(["ACTIVE", "active", true]); same();
    grid = (await loadGrid(db, store.graphql, a.me, [row.id]))[0];
    expect(await saveGrid(db, store.graphql, a.me, form([["id", row.id], [`version.${row.id}`, String(grid.version)], [`tags.${row.id}`, "brass, bell"]]))).toMatchObject([{ ok: true }]);
    expect([bell().status, await statusOf(row.id), bell().tags]).toEqual(["DRAFT", "requires_approval", ["brass", "bell"]]); same(); // test 13: a tag change sends an Active product for approval
    expect(await approveProduct(db, store.graphql, shop, row.id, TEAM)).toMatchObject({ ok: true });
    expect([bell().status, await statusOf(row.id)]).toEqual(["ACTIVE", "active"]); same();

    // The export: 12 variant lines with their SKUs and options, and the 6 pictures.
    const scope = { shop, vendorId: a.vendor.id };
    let csv = "";
    for await (const chunk of exportCsv(db, store.graphql, { ...scope, vendorName: a.vendor.vendorName }, await exportTargets(db, scope, {}))) csv += chunk;
    const [header, ...out] = parseCsv(csv.replace(/^\uFEFF/, ""));
    const col = (name: string) => header.indexOf(name);
    expect(out.filter((r) => r[col("SKU")]).map((r) => `${r[col("SKU")]}|${r[col("Option1 value")]}/${r[col("Option2 value")]}`).sort()).toEqual(Object.values(skus).sort());
    expect(new Set(out.map((r) => r[col("Product image URL")]).filter(Boolean)).size).toBe(6);
  });
});
