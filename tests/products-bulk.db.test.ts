import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, getIdentity, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { ADD_ROWS_MAX, BULK_MAX, addSeveral, addTokens, bulkDelete, bulkMove, cleanIds, loadGrid, saveGrid } from "../app/lib/products/bulk.server";
import { blankForm } from "../app/lib/products/form";
import { fillIndex } from "../app/lib/products/index.server";
import { configureProductAdmin, resetVendorReads } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import { saveMyProduct, type Me } from "../app/lib/products/vendor.server";
import { fakeProductStore } from "./helpers/fake-products";

/**
 * Step 6: many products in one go from the seller's list. Status changes and
 * deletes for ticked rows, the grid for names, prices and stock, and adding
 * several products. Shopify is a stand-in.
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
const editPage = await import("../app/routes/portal.products.edit");
const severalPage = await import("../app/routes/portal.products.add-several");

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

describe("the ticked rows: status and delete", () => {
  it("changes the status of every ticked product by the product page's rules; what does not fit is left and named", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const [one, two] = [await draft(a, "Cup One"), await draft(a, "Cup Two")];
    const theirs = await draft(u, "Urban Cup");

    expect(await bulkMove(db, store.graphql, a.me, [one, two, theirs], "requires_approval")).toEqual({ done: 2, left: [{ title: "A product that is no longer in your list", reason: expect.any(String) }] });
    expect([await statusOf(one), await statusOf(two), await statusOf(theirs)]).toEqual(["requires_approval", "requires_approval", "draft"]);
    // Waiting products can't be made Unlisted by the seller: both are left, each with the reason.
    const again = await bulkMove(db, store.graphql, a.me, [one, two], "unlisted");
    expect(again.done).toBe(0);
    expect(again.left.map((l) => l.title)).toEqual(["Cup One", "Cup Two"]);
    expect(await bulkMove(db, store.graphql, a.me, [one], "draft")).toEqual({ done: 1, left: [] });
    // View access changes nothing.
    expect(await bulkMove(db, store.graphql, viewer(a), [two], "draft")).toMatchObject({ done: 0, left: [{ reason: expect.stringContaining("view access") }] });
    expect(await statusOf(two)).toBe("requires_approval");

    expect(cleanIds(["abc123", "abc123", "../etc", 7, "x".repeat(70), "ok_id-9"])).toEqual(["abc123", "ok_id-9"]);
    expect(cleanIds(Array.from({ length: 80 }, (_, i) => `product${i}`))).toHaveLength(BULK_MAX);
  });

  it("deletes the ticked products: a never-approved one is gone, one that was on sale is archived and out of the list, another seller's is untouched", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const mine = await draft(a, "Cup One"), theirs = await draft(u, "Urban Cup");
    const { row, p } = await live(a, "Bell");
    const before = store.products.size;

    expect(await bulkDelete(db, store.graphql, a.me, [mine, row.id, theirs])).toMatchObject({ done: 2, left: [{ title: "A product that is no longer in your list" }] });
    expect(store.products.size).toBe(before - 1); // the draft is gone from the store
    expect(p.status).toBe("ARCHIVED");
    expect(await db.marketplaceProduct.count({ where: { shop, vendorId: a.vendor.id, deletedAt: null } })).toBe(0);
    expect(await statusOf(theirs)).toBe("draft");
  });
});

describe("edit selected: the grid", () => {
  it("shows the ticked products variant by variant and saves names, prices, MSRP and stock without taking a live product off sale", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const cup = await draft(a, "Cup One");
    const { row: bell, p } = await live(a, "Bell");
    const theirs = await draft(u, "Urban Cup");

    const grid = await loadGrid(db, store.graphql, a.me, [cup, bell.id, theirs]);
    expect(grid.map((g) => [g.title, g.status, g.locked, g.variants.length])).toEqual([["Cup One", "draft", null, 1], ["Bell", "active", null, 2]]);
    expect(grid[1].variants.map((v) => [v.name, v.sku, v.price, v.quantity])).toEqual([["S", "Bell-S", "200.00", "4"], ["M", "Bell-M", "220.00", "6"]]);
    const [s, m] = grid[1].variants, c = grid[0].variants[0];

    const saved = await saveGrid(db, store.graphql, a.me, form([
      ["id", cup], [`version.${cup}`, String(grid[0].version)], [`title.${cup}`, "Cup One, glazed"], [`v.${cup}`, c.id], [`price.${c.id}`, "120"], [`mrp.${c.id}`, "150"], [`qty.${c.id}`, "9"],
      ["id", bell.id], [`version.${bell.id}`, String(grid[1].version)], [`title.${bell.id}`, "Bell"], [`v.${bell.id}`, s.id], [`v.${bell.id}`, m.id],
      [`price.${s.id}`, "210"], [`mrp.${s.id}`, ""], [`qty.${s.id}`, "4"], [`price.${m.id}`, "220.00"], [`mrp.${m.id}`, ""], [`qty.${m.id}`, "0"],
      ["id", theirs], [`title.${theirs}`, "Taken over"],
    ]));
    expect(saved).toEqual([{ id: cup, title: "Cup One, glazed", ok: true, unchanged: undefined, message: "Saved" }, { id: bell.id, title: "Bell", ok: true, unchanged: undefined, message: "Saved" }]);
    expect([await statusOf(cup), await statusOf(bell.id), await statusOf(theirs)]).toEqual(["draft", "active", "draft"]);
    expect(p.status).toBe("ACTIVE"); // still on sale
    expect(p.variants.map((v) => [v.price, v.quantity])).toEqual([["210.00", 4], ["220.00", 0]]);
    const cupNow = [...store.products.values()].find((x) => x.title === "Cup One, glazed")!;
    expect(cupNow.variants.map((v) => [v.price, v.compareAtPrice, v.quantity])).toEqual([["120.00", "150.00", 9]]);
    expect([...store.products.values()].find((x) => x.vendor === "Urban Store")!.title).toBe("Urban Cup");

    // The same grid again changes nothing; a price that is not a number is refused for that product only.
    const now = await loadGrid(db, store.graphql, a.me, [cup, bell.id]);
    const writes = store.calls.length;
    const second = await saveGrid(db, store.graphql, a.me, form([
      ["id", cup], [`version.${cup}`, String(now[0].version)], [`title.${cup}`, "Cup One, glazed"], [`v.${cup}`, c.id], [`price.${c.id}`, "cheap"], [`mrp.${c.id}`, "150.00"], [`qty.${c.id}`, "9"],
      ["id", bell.id], [`version.${bell.id}`, String(now[1].version)], [`title.${bell.id}`, "Bell"], [`v.${bell.id}`, s.id], [`price.${s.id}`, "210.00"], [`mrp.${s.id}`, ""], [`qty.${s.id}`, "4"],
    ]));
    expect(second[0]).toMatchObject({ id: cup, ok: false });
    expect(second[1]).toMatchObject({ id: bell.id, ok: true, unchanged: true, message: "No change" });
    expect(store.calls.slice(writes).map((c) => c.op).filter((op) => /^SetuProductSet$|Update|Adjust|InventorySet|Publish|Delete/.test(op))).toEqual([]);
    expect(await saveGrid(db, store.graphql, viewer(a), form([["id", cup], [`title.${cup}`, "No"]]))).toEqual([{ id: "", title: "", ok: false, message: expect.stringContaining("view access") }]);
  });
});

describe("add several", () => {
  it("makes one product from each filled-in line, skips empty lines, reports a line it can't save, and makes nothing twice", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const tokens = addTokens();
    expect(tokens).toHaveLength(ADD_ROWS_MAX);
    const lines = () => form([
      ["token.0", tokens[0]], ["title.0", "Clay Lamp"], ["sku.0", "CL-1"], ["price.0", "60"], ["mrp.0", "80"], ["qty.0", "12"],
      ["token.1", tokens[1]], ["title.1", ""], ["price.1", ""],                           // empty: skipped
      ["token.2", tokens[2]], ["title.2", ""], ["price.2", "40"],                         // a price but no name
      ["token.3", tokens[3]], ["title.3", "Brass Bell"], ["price.3", "250"], ["qty.3", ""],
      ["token.4", "not-a-token"], ["title.4", "Odd One"], ["price.4", "10"],
    ]);
    const out = await addSeveral(db, store.graphql, a.me, lines(), "draft");
    expect(out.map((r) => [r.n, r.ok, r.title])).toEqual([[0, true, "Clay Lamp"], [2, false, ""], [3, true, "Brass Bell"], [4, false, "Odd One"]]);
    expect(out[3].message).toContain("did not arrive whole");
    const mine = () => [...store.products.values()].filter((p) => p.vendor === "Ashnur");
    expect(mine().map((p) => [p.title, p.status, p.variants[0].sku, p.variants[0].price, p.variants[0].compareAtPrice, p.variants[0].quantity]).sort())
      .toEqual([["Brass Bell", "DRAFT", null, "250.00", null, 0], ["Clay Lamp", "DRAFT", "CL-1", "60.00", "80.00", 12]]);
    expect(await statusOf(out[0].id!)).toBe("draft");

    // The page sent a second time: the same tokens, so no second copy of anything.
    await addSeveral(db, store.graphql, a.me, lines(), "draft");
    expect(mine()).toHaveLength(2);
    // "Save & submit" sends the new product for approval.
    const more = addTokens();
    const sent = await addSeveral(db, store.graphql, a.me, form([["token.0", more[0]], ["title.0", "Iron Hook"], ["price.0", "30"]]), "submit");
    expect(await statusOf(sent[0].id!)).toBe("requires_approval");
    expect(await addSeveral(db, store.graphql, viewer(a), form([["token.0", more[1]], ["title.0", "No"], ["price.0", "1"]]), "draft")).toMatchObject([{ ok: false, message: expect.stringContaining("view access") }]);
    expect(mine()).toHaveLength(3);
  });
});

describe("the pages", () => {
  it("the list's action works on one row or the ticked rows, asks before deleting, and the pages show the bar, the menus and the grids", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const one = await draft(a, "Cup One"), two = await draft(a, "Cup Two");
    const post = async (page: { action: unknown }, path: string, f: FormData) => (page.action as (x: unknown) => Promise<unknown>)({ request: new Request(`https://portal.test${path}`, { method: "POST", headers: { Cookie: a.cookie }, body: f }), params: {}, context: {} });
    const get = async (page: { loader: unknown }, path: string) => (page.loader as (x: unknown) => Promise<unknown>)({ request: new Request(`https://portal.test${path}`, { headers: { Cookie: a.cookie } }), params: {}, context: {} });

    expect(await post(listPage, "/portal/products?index", form([["one", `move-requires_approval:${one}`]]))).toEqual({ notice: { ok: true, text: "1 product sent for approval.", left: [] } });
    expect(await statusOf(one)).toBe("requires_approval");
    expect(await post(listPage, "/portal/products?index", form([["intent", "move-draft"]]))).toMatchObject({ notice: { ok: false, text: "Tick the products first." } });
    await expect(post(listPage, "/portal/products?index", form([["intent", "move-archived"], ["id", one]]))).rejects.toMatchObject({ status: 400 });
    // Deleting asks first, and only the answer deletes.
    const ask = await post(listPage, "/portal/products?index", form([["intent", "delete-ask"], ["id", one], ["id", two]]));
    expect(ask).toEqual({ ask: [{ id: one, title: "Cup One" }, { id: two, title: "Cup Two" }] });
    expect(await db.marketplaceProduct.count({ where: { shop, deletedAt: null } })).toBe(2);

    who.data = await get(listPage, "/portal/products");
    who.action = ask;
    let html = renderToStaticMarkup(createElement(listPage.default));
    for (const part of ["Delete 2 products?", "Keep them", "Add several", "Actions for Cup One", `value="move-draft:${one}"`, `value="move-requires_approval:${two}"`, `value="delete-ask:${two}"`, 'id="products-bulk"', 'id="products-row"']) expect(html).toContain(part);

    expect(await post(listPage, "/portal/products?index", form([["intent", "delete"], ["id", two]]))).toEqual({ notice: { ok: true, text: "1 product deleted.", left: [] } });
    who.action = { notice: { ok: true, text: "1 product moved to Draft.", left: [{ title: "Cup Two", reason: "It is archived." }] } };
    html = renderToStaticMarkup(createElement(listPage.default));
    for (const part of ["1 product moved to Draft.", "1 product was left as it is:", "It is archived."]) expect(html).toContain(part);

    who.data = await get(editPage, `/portal/products/edit?id=${one}&id=nothing-of-mine`);
    who.action = { saved: [{ id: one, title: "Cup One", ok: false, message: "Enter a price." }] };
    html = renderToStaticMarkup(createElement(editPage.default));
    for (const part of ["Edit 1 product", "need no approval", "1 product could not be opened", `name="title.${one}"`, "Price (₹)", "MSRP (₹)", "Save all", "Not saved. Enter a price.", "1 product was not saved"]) expect(html).toContain(part);

    who.data = await get(severalPage, "/portal/products/add-several");
    who.action = { rows: [{ n: 0, ok: true, id: one, title: "Clay Lamp", message: "Saved as a draft." }, { n: 1, ok: false, title: "", message: "Enter a title." }] };
    html = renderToStaticMarkup(createElement(severalPage.default));
    for (const part of ["Add several products", "One line makes one product", "Clay Lamp: Saved as a draft.", "Open it to add pictures and details", "Not saved. Enter a title.", "Save all as drafts", "Save &amp; submit all for approval", 'name="token.7"', "1 product saved."]) expect(html).toContain(part);
    expect(html).not.toContain('name="title.0"'); // the saved line can't be sent again
  });
});
