import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, getIdentity, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { ADD_ROWS_MAX, BULK_MAX, addSeveral, addTokens, bulkDelete, bulkMove, cleanIds, loadGrid, saveGrid } from "../app/lib/products/bulk.server";
import { blankForm } from "../app/lib/products/form";
import { GRID_DEFAULT, filled, gridColumns } from "../app/lib/products/grid";
import { listMyProducts } from "../app/lib/products/portal.server";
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
    expect(cleanIds(Array.from({ length: 180 }, (_, i) => `product${i}`))).toHaveLength(BULK_MAX);
    expect(BULK_MAX).toBe(100); // a whole page of the list at its largest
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
    expect(saved).toEqual([{ id: cup, title: "Cup One, glazed", ok: true, unchanged: undefined, message: "Saved as a draft." }, { id: bell.id, title: "Bell", ok: true, unchanged: undefined, message: "Saved. Your changes are live." }]);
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

describe("edit selected: added columns, one value for a column, and the list's page size", () => {
  it("an added column is saved like on the product's page: a draft stays a draft, a live product goes for approval; columns not on the page are left alone", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const cup = await draft(a, "Cup One");
    const { row: bell, p } = await live(a, "Bell");
    const grid = await loadGrid(db, store.graphql, a.me, [cup, bell.id]);
    expect(grid[1]).toMatchObject({ productType: "", tags: "", hsCode: "", countryOfOrigin: "" });
    expect(grid[1].variants[0]).toMatchObject({ sku: "Bell-S", barcode: "" });
    const c = grid[0].variants[0], [s, m] = grid[1].variants;

    // The draft: tags, HS code, country, barcode. Only these columns are on the page; price and stock are not posted.
    const first = await saveGrid(db, store.graphql, a.me, form([
      ["id", cup], [`version.${cup}`, String(grid[0].version)], [`title.${cup}`, "Cup One"], [`tags.${cup}`, "clay, handmade , clay"], [`hs.${cup}`, "691200"], [`country.${cup}`, "in"],
      [`v.${cup}`, c.id], [`barcode.${c.id}`, "8901234500011"],
    ]));
    expect(first).toMatchObject([{ id: cup, ok: true }]);
    expect(first[0].unchanged).toBeFalsy();
    const cupNow = [...store.products.values()].find((x) => x.title === "Cup One")!;
    expect(cupNow.tags).toEqual(["clay", "handmade"]);
    expect(cupNow.variants[0]).toMatchObject({ barcode: "8901234500011", price: "100.00", quantity: 5, item: { harmonizedSystemCode: "691200", countryCodeOfOrigin: "IN" } });
    expect(await statusOf(cup)).toBe("draft");

    // The live product: a new SKU on one variant. That needs approval, so it comes off sale and waits; the price beside it is saved too.
    const second = await saveGrid(db, store.graphql, a.me, form([
      ["id", bell.id], [`version.${bell.id}`, String(grid[1].version)], [`title.${bell.id}`, "Bell"], [`v.${bell.id}`, s.id], [`v.${bell.id}`, m.id],
      [`sku.${s.id}`, "BELL-SMALL"], [`sku.${m.id}`, "Bell-M"], [`price.${s.id}`, "205"], [`price.${m.id}`, "220.00"],
    ]));
    expect(second).toMatchObject([{ id: bell.id, ok: true }]);
    expect(await statusOf(bell.id)).toBe("requires_approval");
    expect(p.status).toBe("DRAFT");
    expect(p.variants.map((v) => [v.sku, v.price, v.quantity])).toEqual([["BELL-SMALL", "205.00", 4], ["Bell-M", "220.00", 6]]);
    // A product type that is not on the team's list is refused for that product.
    await db.portalSetting.upsert({ where: { shop }, create: { shop, productTypes: ["Decor", "Kitchen"] }, update: { productTypes: ["Decor", "Kitchen"] } });
    const now = await loadGrid(db, store.graphql, a.me, [cup]);
    const third = await saveGrid(db, store.graphql, a.me, form([["id", cup], [`version.${cup}`, String(now[0].version)], [`type.${cup}`, "Made up"]]));
    expect(third).toMatchObject([{ id: cup, ok: false, message: expect.stringContaining("product type") }]);
    expect(await saveGrid(db, store.graphql, a.me, form([["id", cup], [`version.${cup}`, String(now[0].version)], [`type.${cup}`, "Kitchen"]]))).toMatchObject([{ ok: true }]);
    expect([...store.products.values()].find((x) => x.title === "Cup One")!.productType).toBe("Kitchen");
    await db.portalSetting.deleteMany({ where: { shop } });

    // The yes/no answers and the search listing: an unticked box says "0", a ticked one "0" then "1" (the last counts).
    const again = await loadGrid(db, store.graphql, a.me, [cup]);
    expect(again[0]).toMatchObject({ tracked: true, continueSelling: false, taxable: true, requiresShipping: true, seoTitle: "", imageUrl: null });
    expect(await saveGrid(db, store.graphql, a.me, form([
      ["id", cup], [`version.${cup}`, String(again[0].version)], [`seot.${cup}`, "Clay cup, hand thrown"], [`seod.${cup}`, "A cup."],
      [`oversell.${cup}`, "0"], [`oversell.${cup}`, "1"], [`tax.${cup}`, "0"], [`ship.${cup}`, "0"], [`ship.${cup}`, "1"],
    ]))).toMatchObject([{ id: cup, ok: true }]);
    const cupLast = [...store.products.values()].find((x) => x.title === "Cup One")!;
    expect(cupLast.seo).toEqual({ title: "Clay cup, hand thrown", description: "A cup." });
    expect(cupLast.variants[0]).toMatchObject({ inventoryPolicy: "CONTINUE", taxable: false, price: "100.00", item: { requiresShipping: true, tracked: true } });
    expect((await loadGrid(db, store.graphql, a.me, [cup]))[0]).toMatchObject({ continueSelling: true, taxable: false, requiresShipping: true, seoTitle: "Clay cup, hand thrown" });
  });

  it("columns come from the list of known ones; one value fills a column, and a percentage moves prices", () => {
    expect(gridColumns(null)).toEqual(GRID_DEFAULT);
    expect(gridColumns("qty.sku.bogus.type.oversell")).toEqual(["type", "oversell", "sku", "qty"]); // the grid's own order; unknown names dropped
    expect(gridColumns("")).toEqual([]);
    expect([filled("price", "200.00", "499"), filled("price", "200.00", "+10%"), filled("mrp", "99.50", "-5 %"), filled("price", "", "+10%"), filled("price", "call", "+10%")]).toEqual(["499", "220.00", "94.53", "", "call"]);
    expect([filled("sku", "A-1", "+10%"), filled("tags", "old", "new, tags"), filled("qty", "4", "25")]).toEqual(["+10%", "new, tags", "25"]);
  });

  it("the list shows 25, 50 or 100 products to a page, as the seller chooses and the page remembers", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await db.marketplaceProduct.createMany({ data: Array.from({ length: 120 }, (_, i) => ({ shop, vendorId: a.vendor.id, title: `Cup ${String(i + 1).padStart(3, "0")}`, status: "draft" as const })) });
    const scope = { shop, vendorId: a.vendor.id };
    expect((await listMyProducts(db, scope)).products).toHaveLength(25);
    expect(await listMyProducts(db, scope, { per: 100 })).toMatchObject({ pageSize: 100, pages: 2, total: 120 });
    expect((await listMyProducts(db, scope, { per: 100, page: 2 })).products).toHaveLength(20);
    expect((await listMyProducts(db, scope, { per: 5000 })).pageSize).toBe(25); // anything but 25, 50 or 100 is the default
    const get = async (path: string, cookie = "") => (listPage.loader as (x: unknown) => Promise<{ pageSize: number; products: unknown[] }>)({ request: new Request(`https://portal.test${path}`, { headers: { Cookie: `${a.cookie}${cookie}` } }), params: {}, context: {} });
    expect((await get("/portal/products?per=50")).products).toHaveLength(50);
    expect((await get("/portal/products", "; vp_per=100")).products).toHaveLength(100);
    expect((await get("/portal/products?per=25", "; vp_per=100")).pageSize).toBe(25); // the address wins over what was remembered
    who.data = await get("/portal/products", "; vp_per=100");
    who.action = undefined;
    const html = renderToStaticMarkup(createElement(listPage.default));
    for (const part of ['name="per"', "100 a page", "Page 1 of 2", "per=100&amp;page=2"]) expect(html).toContain(part);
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
    for (const part of ["Editing 1 product", `name="title.${one}"`, "Product title", "Status", "Price", "MSRP", "INR", ">Save<", "Not saved. Enter a price.", "1 not saved",
      "Columns", "Saved at once", "Needs approval", "Same value for every line", "Apply to all", "Country of origin", "Continue selling when out of stock", 'data-col="price"', "vp-sheet-bar"]) expect(html).toContain(part);
    // No notes on the page: the sheet, its bar and the fill line are all there is.
    for (const gone of ["need no approval", "For pictures", "a change needs approval", "You added a column"]) expect(html).not.toContain(gone);
    expect(html).not.toContain('data-col="sku"'); // not chosen, so not on the page and not saved
    // With the columns this person chose before (remembered in a cookie), the page arrives with them and says what a change means.
    who.data = await (editPage.loader as (x: unknown) => Promise<unknown>)({ request: new Request(`https://portal.test/portal/products/edit?id=${one}`, { headers: { Cookie: `${a.cookie}; vp_gridcols=sku.tags.price` } }), params: {}, context: {} });
    who.action = undefined;
    html = renderToStaticMarkup(createElement(editPage.default));
    for (const part of ['data-col="sku"', 'data-col="tags"', 'data-col="price"']) expect(html).toContain(part);
    expect(html).not.toContain('data-col="qty"');
    who.action = { saved: [] };
    expect(renderToStaticMarkup(createElement(editPage.default))).toContain("Nothing to change");
    who.data = { ...(who.data as object), asked: 3 };
    who.action = undefined;
    expect(renderToStaticMarkup(createElement(editPage.default))).toContain("2 products could not be opened");

    who.data = await get(severalPage, "/portal/products/add-several");
    who.action = { rows: [{ n: 0, ok: true, id: one, title: "Clay Lamp", message: "Saved as a draft." }, { n: 1, ok: false, title: "", message: "Enter a title." }] };
    html = renderToStaticMarkup(createElement(severalPage.default));
    for (const part of ["Add several products", "One line makes one product", "Clay Lamp: Saved as a draft.", "Open it to add pictures and details", "Not saved. Enter a title.", "Save all as drafts", "Save &amp; submit all for approval", 'name="token.7"', "1 product saved."]) expect(html).toContain(part);
    expect(html).not.toContain('name="title.0"'); // the saved line can't be sent again
  });
});
