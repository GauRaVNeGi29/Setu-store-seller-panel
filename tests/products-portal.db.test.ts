import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, createInviteLink, getIdentity, resetPassword, signIn, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { addStaff, type Me } from "../app/lib/vendors/team.server";
import { EXPORT_COLUMNS, SHOPIFY_COLUMNS, cell, csvHeader, parseCsv, productRows, toCsv } from "../app/lib/products/csv";
import { fillIndex, indexOverview } from "../app/lib/products/index.server";
import { configureProductAdmin, listMyProducts, resetVendorReads, vendorReadSettled } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import type { ProductContent } from "../app/lib/products/rules";
import { RINGS, fakeProductStore } from "./helpers/fake-products";

/**
 * Vendor products, step 2: the vendor's product list in the seller panel and
 * the CSV export, through the real page loaders with real sign-in cookies.
 * Shop = PORTAL_SHOP from vitest.config.ts.
 */

const who = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode; preventScrollReset?: boolean }) => { delete rest.preventScrollReset; return h("a", { href: to, ...rest }, children); };
  const form = ({ children, ...rest }: { children?: ReactNode; preventScrollReset?: boolean }) => { delete rest.preventScrollReset; return h("form", rest, children); };
  return { ...(await original<typeof import("react-router")>()), useLoaderData: () => who.data, useActionData: () => undefined, useNavigation: () => ({ state: "idle" }), useSubmit: () => () => {}, useRevalidator: () => ({ state: "idle", revalidate() {} }), Link: link, Form: form };
});
const listPage = await import("../app/routes/portal.products._index");
const exportPage = await import("../app/routes/portal.products.export");
const dashboard = await import("../app/routes/portal._index");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const otherShop = "someone-else.myshopify.com";
const PW = "Strong-test-password-1";
const ctx = { shop };
let store = fakeProductStore();
configureProductCalls({ pauseMs: 1 });

async function cleanup() {
  for (const s of [shop, otherShop]) {
    await db.portalSession.deleteMany({ where: { vendorUser: { shop: s } } });
    await db.vendorUser.deleteMany({ where: { shop: s } });
    await db.vendor.deleteMany({ where: { shop: s } });
    await db.loginAttempt.deleteMany({ where: { shop: s } });
    await db.auditLog.deleteMany({ where: { shop: s } });
  }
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

const cookieOf = (token: string) => `${COOKIE_NAME}=${encodeURIComponent(token)}`;
async function owner(vendorName: string, email: string) {
  const vendor = await enableVendor(db, shop, vendorName, "test");
  await addVendorUser(db, shop, vendor.id, email, "Owner", "test");
  const r = await signUp(db, { name: "Owner", email, password: PW, phone: "+91 98765 43210" }, ctx);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  const id = await getIdentity(db, shop, r.token);
  if (!id?.vendor) throw new Error("not active");
  return { vendor, cookie: cookieOf(r.token), me: { shop, user: id.user, vendor: id.vendor } as Me };
}

type Fn = (a: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
async function get(mod: { loader: unknown }, path: string, cookie = "") {
  try {
    return { data: await (mod.loader as Fn)({ request: new Request("https://portal.test" + path, { headers: cookie ? { Cookie: cookie } : {} }), params: {}, context: {} }), status: 200, location: null };
  } catch (e) {
    if (e instanceof Response) return { data: e, status: e.status, location: e.headers.get("Location") };
    throw e;
  }
}
type List = Awaited<ReturnType<typeof listMyProducts>> & { reading: boolean };
const titles = (l: List) => l.products.map((p) => p.title);
/** The file a download gives, as a header and one object per row. */
async function download(path: string, cookie: string) {
  const r = await get(exportPage, path, cookie);
  const res = r.data as Response;
  const [header, ...lines] = parseCsv(await res.text());
  return { res, header, rows: lines.map((l) => Object.fromEntries(header.map((h, i) => [h, l[i] ?? ""]))) };
}

/** Two vendors' products in the store and in the index. */
async function world() {
  const ashnur = await owner("Ashnur", "nusrat@ashnur.example");
  const urban = await owner("Urban Store", "owner@urban.example");
  const tiers = [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }];
  const candle = store.seed(
    { title: "Ribbed Pillar Candle", vendor: "Ashnur", productType: "Pillar Candle", tags: ["Candles", "B2B"], descriptionHtml: '<p>Hand poured, "slow" burn.</p>', options: tiers, category: RINGS,
      seo: { title: "Ribbed candle", description: null },
      media: [{ id: "gid://shopify/MediaImage/1", alt: "Green candle", url: "https://cdn.example/candle-1.jpg", type: "IMAGE" }, { id: "gid://shopify/MediaImage/2", alt: null, url: "https://cdn.example/candle-2.jpg", type: "IMAGE" }, { id: "gid://shopify/MediaImage/3", alt: "Box", url: "https://cdn.example/candle-3.jpg", type: "IMAGE" }] },
    [
      { sku: "ASH-PIL-01", barcode: "8901234567890", price: "330.00", compareAtPrice: "400.00", quantity: 40, mediaId: "gid://shopify/MediaImage/2", item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "340600", cost: "150.00", weight: { value: 0.25, unit: "KILOGRAMS" } } },
      { sku: "ASH-PIL-01-B", price: "300.00", quantity: 60, inventoryPolicy: "CONTINUE", item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "340600", cost: null, weight: { value: 250, unit: "GRAMS" } } },
    ],
  );
  const diffuser = store.seed({ title: "Reed Diffuser, 100 ml", vendor: "Ashnur", status: "DRAFT" }, [{ sku: "ASH-DIF-01", price: "450.00", quantity: 5 }]);
  const tray = store.seed({ title: "=Brass Tray 50%_off", vendor: "Ashnur", status: "DRAFT" }, [{ sku: "ASH-TRAY", price: "1200.00", quantity: null, item: { tracked: false, requiresShipping: true, countryCodeOfOrigin: null, harmonizedSystemCode: null, cost: null, weight: null } }]);
  const soap = store.seed({ title: "Neem Soap", vendor: "Ashnur", status: "UNLISTED" }, [{ sku: "ASH-SOAP", price: "90.00", quantity: 0 }]);
  const ring = store.seed({ title: "Statement Ring", vendor: "Urban Store" }, [{ sku: "URB-RING", price: "999.00" }]);
  await fillIndex(db, store.graphql, shop, "test");
  const row = (title: string) => db.marketplaceProduct.findFirstOrThrow({ where: { shop, title } });
  return { ashnur, urban, candle, diffuser, tray, soap, ring, row };
}

describe("CSV in Shopify's product layout", () => {
  const content: ProductContent = {
    title: "Ribbed Pillar Candle", descriptionHtml: "<p>Hand poured.</p>", productType: "Pillar Candle", categoryId: RINGS, categoryName: "Home & Garden > Decor > Candles", tags: ["Candles", "B2B"], handle: "ribbed-pillar-candle",
    seoTitle: "Ribbed candle", seoDescription: null,
    options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }],
    media: [{ id: "m1", url: "https://cdn.example/1.jpg", alt: "Green", kind: "IMAGE" }, { id: "m2", url: "https://cdn.example/2.jpg", alt: null, kind: "IMAGE" }, { id: "m3", url: "https://cdn.example/3.jpg", alt: null, kind: "IMAGE" }, { id: "v1", url: "https://cdn.example/film.mp4", alt: null, kind: "VIDEO" }],
    variants: [
      { options: ["5-49 units"], sku: "ASH-PIL-01", barcode: "8901234567890", price: "330.00", compareAtPrice: "400.00", cost: "150.00", quantity: 40, hsCode: "340600", countryOfOrigin: "IN", weight: 0.25, weightUnit: "KILOGRAMS", mediaId: "m2" },
      { options: ["50-99 units"], sku: "ASH-PIL-02", price: "300.00", quantity: 60, inventoryPolicy: "CONTINUE", taxable: false, tracked: false, requiresShipping: false, weight: 8, weightUnit: "OUNCES" },
    ],
    metafields: [],
  };
  const meta = { vendor: "Ashnur", shopifyStatus: "DRAFT" as const, published: false, marketStatus: "disapproved" as const, reason: "Photos are too dark." };

  it("uses Shopify's current column names, in Shopify's order, then four columns of its own", () => {
    expect(SHOPIFY_COLUMNS.slice(0, 13)).toEqual(["Title", "URL handle", "Description", "Vendor", "Product category", "Type", "Tags", "Published on online store", "Status", "SKU", "Barcodes", "Option1 name", "Option1 value"]);
    for (const c of ["Price", "Compare-at price", "Cost per item", "Charge tax", "Inventory tracker", "Inventory quantity", "Continue selling when out of stock", "Weight value (grams)", "Weight unit for display", "Requires shipping", "Fulfillment service", "Product image URL", "Image position", "Image alt text", "Variant image URL", "Gift card", "SEO title", "SEO description"]) expect(SHOPIFY_COLUMNS).toContain(c);
    expect(EXPORT_COLUMNS.slice(-4)).toEqual(["HS code", "Country of origin", "Marketplace status", "Disapproval reason"]);
    expect(new Set(EXPORT_COLUMNS).size).toBe(EXPORT_COLUMNS.length);
    expect(csvHeader().charCodeAt(0)).toBe(0xfeff); // Excel reads the file as UTF-8
    expect(parseCsv(csvHeader())[0]).toEqual([...EXPORT_COLUMNS]);
  });

  it("one row per variant: the first carries the product, the rest only what differs; pictures ride along and overflow onto rows of their own", () => {
    const rows = productRows(content, meta);
    expect(rows).toHaveLength(3); // two variants, and a third picture
    expect(rows[0]).toMatchObject({
      Title: "Ribbed Pillar Candle", "URL handle": "ribbed-pillar-candle", Description: "<p>Hand poured.</p>", Vendor: "Ashnur", "Product category": "Home & Garden > Decor > Candles", Type: "Pillar Candle",
      Tags: "Candles, B2B", "Published on online store": "false", Status: "draft", SKU: "ASH-PIL-01", Barcodes: "8901234567890",
      "Option1 name": "Order Quantity", "Option1 value": "5-49 units", Price: "330.00", "Compare-at price": "400.00", "Cost per item": "150.00", "Charge tax": "true",
      "Inventory tracker": "shopify", "Inventory quantity": "40", "Continue selling when out of stock": "deny", "Weight value (grams)": "250", "Weight unit for display": "kg",
      "Requires shipping": "true", "Fulfillment service": "manual", "Product image URL": "https://cdn.example/1.jpg", "Image position": "1", "Image alt text": "Green",
      "Variant image URL": "https://cdn.example/2.jpg", "Gift card": "false", "SEO title": "Ribbed candle", "HS code": "340600", "Country of origin": "IN",
      "Marketplace status": "Disapproved", "Disapproval reason": "Photos are too dark.",
    });
    expect(rows[1]).toMatchObject({
      "URL handle": "ribbed-pillar-candle", "Option1 value": "50-99 units", SKU: "ASH-PIL-02", Price: "300.00", "Charge tax": "false", "Inventory tracker": "", "Inventory quantity": "",
      "Continue selling when out of stock": "continue", "Weight value (grams)": "226.796", "Weight unit for display": "oz", "Requires shipping": "false", "Product image URL": "https://cdn.example/2.jpg", "Image position": "2",
    });
    expect(rows[1].Title).toBeUndefined();
    expect(rows[1]["Option1 name"]).toBeUndefined();
    expect(rows[1]["Marketplace status"]).toBeUndefined();
    expect(rows[2]).toEqual({ "URL handle": "ribbed-pillar-candle", "Product image URL": "https://cdn.example/3.jpg", "Image position": "3", "Image alt text": "" });
    expect(JSON.stringify(rows)).not.toContain("film.mp4"); // the picture columns take pictures only
    // A reason is written only while the product is disapproved.
    expect(productRows(content, { ...meta, marketStatus: "draft" })[0]["Disapproval reason"]).toBe("");
  });

  it("cells with commas, quotes and line breaks are quoted, and read back unchanged", () => {
    const tricky = { ...content, title: 'Candle, "ribbed"', descriptionHtml: "<p>Line one</p>\r\n<p>Line two, with a comma</p>", tags: ["a", "b"] };
    const [header, first] = parseCsv(toCsv(productRows(tricky, meta)));
    const at = (name: string) => first[header.indexOf(name)];
    expect(at("Title")).toBe('Candle, "ribbed"');
    expect(at("Description")).toBe("<p>Line one</p>\r\n<p>Line two, with a comma</p>");
    expect(at("Tags")).toBe("a, b");
    expect(toCsv(productRows(tricky, meta)).split("\r\n").length).toBeGreaterThan(4);
  });

  it("words that a spreadsheet would run as a formula are made plain text; numbers are left alone", () => {
    expect(cell("=HYPERLINK(\"https://evil.example\",\"x\")", true)).toBe("\"'=HYPERLINK(\"\"https://evil.example\"\",\"\"x\"\")\"");
    for (const start of ["=", "+", "-", "@", "\t", "\r"]) expect(cell(`${start}cmd`, true).replace(/^"/, "")[0]).toBe("'");
    expect(cell("-5.00", false)).toBe("-5.00");
    expect(cell("Plain title", true)).toBe("Plain title");
    const rows = productRows({ ...content, title: "@SUM(A1)", variants: [{ ...content.variants[0], sku: "+1-800", price: "330.00" }] }, { ...meta, reason: "=1+1" });
    const [header, first] = parseCsv(toCsv(rows));
    expect(first[header.indexOf("Title")]).toBe("'@SUM(A1)");
    expect(first[header.indexOf("SKU")]).toBe("'+1-800");
    expect(first[header.indexOf("Disapproval reason")]).toBe("'=1+1");
    expect(first[header.indexOf("Price")]).toBe("330.00");
  });
});

describe("the vendor's product list", () => {
  it("lists only the signed-in vendor's products, with a count on every tab", async () => {
    const w = await world();
    const d = (await get(listPage, "/portal/products", w.ashnur.cookie)).data as List;
    expect(titles(d).sort()).toEqual(["=Brass Tray 50%_off", "Neem Soap", "Reed Diffuser, 100 ml", "Ribbed Pillar Candle"]);
    expect(d.counts).toEqual({ all: 4, active: 1, draft: 2, unlisted: 1, requires_approval: 0, disapproved: 0, archived: 0 });
    expect(d.total).toBe(4);
    const candle = d.products.find((p) => p.title === "Ribbed Pillar Candle")!;
    expect(candle).toMatchObject({ status: "active", sku: "2 SKUs", priceMin: "300.00", priceMax: "330.00", stock: 100, variants: 2, imageUrl: "https://cdn.example/candle-1.jpg", reason: null, notSaved: null });
    expect(d.products.find((p) => p.title === "Reed Diffuser, 100 ml")).toMatchObject({ status: "draft", sku: "ASH-DIF-01", priceMin: "450.00", priceMax: "450.00", stock: 5 });
    expect(JSON.stringify(d)).not.toMatch(/Statement Ring|URB-RING|Urban/);

    const u = (await get(listPage, "/portal/products", w.urban.cookie)).data as List;
    expect(titles(u)).toEqual(["Statement Ring"]);
    expect(u.counts.all).toBe(1);
  });

  it("tabs, search and sort work together; the counts follow the search", async () => {
    const w = await world();
    const page = async (qs: string) => (await get(listPage, `/portal/products${qs}`, w.ashnur.cookie)).data as List;
    expect(titles(await page("?status=draft")).sort()).toEqual(["=Brass Tray 50%_off", "Reed Diffuser, 100 ml"]);
    expect(titles(await page("?status=unlisted"))).toEqual(["Neem Soap"]);
    expect(titles(await page("?status=archived"))).toEqual([]);
    expect((await page("?status=nonsense")).tab).toBe("all");

    const bySku = await page("?q=ASH-DIF");
    expect(titles(bySku)).toEqual(["Reed Diffuser, 100 ml"]);
    expect(bySku.counts).toMatchObject({ all: 1, draft: 1, active: 0 });
    expect(titles(await page("?q=8901234567890"))).toEqual(["Ribbed Pillar Candle"]); // barcode
    expect(titles(await page("?q=  PILLAR  "))).toEqual(["Ribbed Pillar Candle"]);
    expect(titles(await page("?q=urb-ring"))).toEqual([]); // another vendor's SKU finds nothing
    // % and _ are letters here, not wildcards.
    expect(titles(await page("?q=%25"))).toEqual(["=Brass Tray 50%_off"]);
    expect(titles(await page("?q=_"))).toEqual(["=Brass Tray 50%_off"]);
    expect(titles(await page("?status=active&q=diffuser"))).toEqual([]);

    expect(titles(await page("?sort=title"))).toEqual(["=Brass Tray 50%_off", "Neem Soap", "Reed Diffuser, 100 ml", "Ribbed Pillar Candle"]);
    expect(titles(await page("?sort=price_low"))).toEqual(["Neem Soap", "Ribbed Pillar Candle", "Reed Diffuser, 100 ml", "=Brass Tray 50%_off"]);
    expect(titles(await page("?sort=price_high"))[0]).toBe("=Brass Tray 50%_off");
    expect(titles(await page("?sort=stock_high"))[0]).toBe("Ribbed Pillar Candle");
    // Products whose stock isn't tracked have no figure and sort last either way.
    expect(titles(await page("?sort=stock_low"))).toEqual(["Neem Soap", "Reed Diffuser, 100 ml", "Ribbed Pillar Candle", "=Brass Tray 50%_off"]);
    expect(titles(await page("?sort=stock_high")).at(-1)).toBe("=Brass Tray 50%_off");
    expect((await page("?sort=drop%20table")).sort).toBe("updated");
  });

  it("25 to a page; a page number past the end shows the last page", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    for (let i = 1; i <= 27; i++) store.seed({ title: `Candle ${String(i).padStart(2, "0")}`, vendor: "Ashnur" });
    await fillIndex(db, store.graphql, shop, "test");
    const page = async (qs: string) => (await get(listPage, `/portal/products${qs}`, a.cookie)).data as List;
    const one = await page("?sort=title");
    expect(one).toMatchObject({ total: 27, pages: 2, page: 1 });
    expect(one.products).toHaveLength(25);
    const two = await page("?sort=title&page=2");
    expect(titles(two)).toEqual(["Candle 26", "Candle 27"]);
    expect((await page("?sort=title&page=99")).page).toBe(2);
    expect((await page("?page=-3")).page).toBe(1);
    expect((await page("?page=abc")).page).toBe(1);
  });

  it("shows the team's latest reason on a disapproved product, hides products the vendor deleted, and flags a change that did not reach the store", async () => {
    const w = await world();
    const diffuser = await w.row("Reed Diffuser, 100 ml");
    await db.marketplaceProduct.update({ where: { id: diffuser.id }, data: { status: "disapproved" } });
    const sub = { shop, productId: diffuser.id, submittedBy: "nusrat@ashnur.example", changes: [], copy: {} };
    await db.productSubmission.create({ data: { ...sub, number: 1, kind: "new", decision: "disapproved", reason: "Add a photo of the box.", decidedAt: new Date(), decidedBy: "team@setustore.test" } });
    await db.productSubmission.create({ data: { ...sub, number: 2, kind: "resubmission", decision: "disapproved", reason: "Photos are too dark.", decidedAt: new Date(), decidedBy: "team@setustore.test" } });
    await db.marketplaceProduct.update({ where: { id: (await w.row("Neem Soap")).id }, data: { deletedAt: new Date(), deletedBy: "nusrat@ashnur.example" } });
    await db.marketplaceProduct.update({ where: { id: (await w.row("Ribbed Pillar Candle")).id }, data: { syncState: "failed", syncError: "Shopify did not answer." } });

    const d = (await get(listPage, "/portal/products", w.ashnur.cookie)).data as List;
    expect(titles(d)).not.toContain("Neem Soap");
    expect(d.counts).toMatchObject({ all: 3, unlisted: 0, disapproved: 1, draft: 1 });
    expect(d.products.find((p) => p.title === "Reed Diffuser, 100 ml")).toMatchObject({ status: "disapproved", reason: "Photos are too dark." });
    expect(d.products.find((p) => p.title === "Ribbed Pillar Candle")?.notSaved).toBe("Shopify did not answer.");
    expect(d.products.find((p) => p.title === "=Brass Tray 50%_off")).toMatchObject({ reason: null, stock: null }); // not tracked: no stock figure

    who.data = d;
    const html = renderToStaticMarkup(createElement(listPage.default));
    expect(html).toContain("Why this product was disapproved");
    expect(html).toContain("Photos are too dark.");
    expect(html).not.toContain("Add a photo of the box.");
    expect(html).toContain("Shopify did not answer.");
    expect(html).toContain('action="/portal/products/export"');
    expect(html).toMatch(/name="id"[^>]*value="[a-z0-9]+"/);
    expect(html).toContain("Requires approval");
    expect(html).toContain("Export all as CSV");
    expect(html).not.toMatch(/Statement Ring|Urban/);

    // The dashboard points at the list.
    const dash = (await get(dashboard, "/portal", w.ashnur.cookie)).data as { products: unknown };
    expect(dash.products).toEqual({ total: 3, waiting: 0, disapproved: 1 });
  });

  it("signed out, or with a forged cookie, both pages go to sign-in", async () => {
    await world();
    for (const cookie of ["", `${COOKIE_NAME}=forged-token-value-1234567890abcdefghijk`]) {
      for (const [mod, path] of [[listPage, "/portal/products"], [exportPage, "/portal/products/export"]] as const) {
        const r = await get(mod, path, cookie);
        expect(r.status).toBe(302);
        expect(r.location).toBe("/portal/login");
      }
    }
    expect(store.callsOf("SetuProduct")).toHaveLength(0);
  });

  it("a vendor with nothing listed yet has its products read from the store once, in the background", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    store.seed({ title: "Ribbed Pillar Candle", vendor: "Ashnur" });
    store.seed({ title: "Statement Ring", vendor: "Urban Store" });

    const first = (await get(listPage, "/portal/products", a.cookie)).data as List;
    expect(first).toMatchObject({ reading: true, total: 0 });
    who.data = first;
    expect(renderToStaticMarkup(createElement(listPage.default))).toContain("Reading your products from Setu Store");
    await vendorReadSettled(a.vendor.id);

    const second = (await get(listPage, "/portal/products", a.cookie)).data as List;
    expect(second.reading).toBe(false);
    expect(titles(second)).toEqual(["Ribbed Pillar Candle"]);
    // Only this vendor was read, and it is not recorded as a full read of the store.
    expect(await db.marketplaceProduct.count({ where: { shop, vendorId: u.vendor.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { shop, action: "product.vendor_read" } })).toBe(1);
    expect((await indexOverview(db, shop)).last).toBeNull();

    // A vendor who really has no products is not read again on every visit.
    await db.marketplaceProduct.deleteMany({ where: { shop, vendorId: a.vendor.id } });
    const calls = store.calls.length;
    const third = (await get(listPage, "/portal/products", a.cookie)).data as List;
    expect(third.reading).toBe(false);
    expect(store.calls.length).toBe(calls);
    who.data = third;
    expect(renderToStaticMarkup(createElement(listPage.default))).toContain("No products yet");
  });
});

describe("CSV export", () => {
  it("downloads every product of the vendor in Shopify's layout, and nothing of anyone else's", async () => {
    const w = await world();
    const { res, header, rows } = await download("/portal/products/export", w.ashnur.cookie);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="setu-store-products-ashnur-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(header).toEqual([...EXPORT_COLUMNS]);

    // By title: tray (1 row), soap (1), diffuser (1), candle (2 variants + a third picture).
    expect(rows.map((r) => r["URL handle"])).toEqual(["brass-tray-50-off", "neem-soap", "reed-diffuser-100-ml", "ribbed-pillar-candle", "ribbed-pillar-candle", "ribbed-pillar-candle"]);
    expect(rows[0]).toMatchObject({ Title: "'=Brass Tray 50%_off", Status: "draft", "Published on online store": "false", "Inventory tracker": "", "Inventory quantity": "", "Marketplace status": "Draft" });
    expect(rows[1]).toMatchObject({ Title: "Neem Soap", Status: "unlisted", "Marketplace status": "Unlisted", "Inventory quantity": "0" });
    expect(rows[3]).toMatchObject({
      Title: "Ribbed Pillar Candle", Vendor: "Ashnur", Description: '<p>Hand poured, "slow" burn.</p>', "Product category": "Apparel & Accessories > Jewelry > Rings", Type: "Pillar Candle", Tags: "Candles, B2B", Status: "active", "Published on online store": "true",
      "Option1 name": "Order Quantity", "Option1 value": "5-49 units", SKU: "ASH-PIL-01", Barcodes: "8901234567890", Price: "330.00", "Compare-at price": "400.00", "Cost per item": "150.00",
      "Inventory quantity": "40", "Weight value (grams)": "250", "Weight unit for display": "kg", "Product image URL": "https://cdn.example/candle-1.jpg", "Image alt text": "Green candle",
      "Variant image URL": "https://cdn.example/candle-2.jpg", "SEO title": "Ribbed candle", "HS code": "340600", "Country of origin": "IN", "Marketplace status": "Active",
    });
    expect(rows[4]).toMatchObject({ Title: "", "Option1 value": "50-99 units", SKU: "ASH-PIL-01-B", Price: "300.00", "Continue selling when out of stock": "continue", "Image position": "2" });
    expect(rows[5]).toMatchObject({ Title: "", SKU: "", "Product image URL": "https://cdn.example/candle-3.jpg", "Image position": "3", "Image alt text": "Box" });
    expect(JSON.stringify(rows)).not.toMatch(/Statement Ring|URB-RING|Urban/);

    const log = await db.auditLog.findFirstOrThrow({ where: { shop, action: "product.export" } });
    expect(log).toMatchObject({ actor: "portal:nusrat@ashnur.example", target: `vendor:${w.ashnur.vendor.id}`, detail: { products: 4, picked: false, status: "all" } });
  });

  it("exports the list in view, or only the rows ticked", async () => {
    const w = await world();
    expect((await download("/portal/products/export?status=draft", w.ashnur.cookie)).rows.map((r) => r.Title)).toEqual(["'=Brass Tray 50%_off", "Reed Diffuser, 100 ml"]);
    expect((await download("/portal/products/export?q=soap", w.ashnur.cookie)).rows.map((r) => r.Title)).toEqual(["Neem Soap"]);
    expect((await download("/portal/products/export?status=archived", w.ashnur.cookie)).rows).toEqual([]);

    const soap = await w.row("Neem Soap"), diffuser = await w.row("Reed Diffuser, 100 ml");
    const picked = await download(`/portal/products/export?id=${soap.id}&id=${diffuser.id}&status=active`, w.ashnur.cookie);
    expect(picked.rows.map((r) => r.Title)).toEqual(["Neem Soap", "Reed Diffuser, 100 ml"]); // ticks win over the tab
  });

  it("another vendor's product ids, another shop's, and made-up ids give an empty file", async () => {
    const w = await world();
    const ring = await w.row("Statement Ring");
    const soap = await w.row("Neem Soap");
    const calls = store.callsOf("SetuProduct").length;
    for (const qs of [`?id=${ring.id}`, "?id=doesnotexist", "?id=' OR 1=1 --", `?id=${ring.id}&id=${ring.id}`]) {
      const d = await download(`/portal/products/export${qs.replace(/ /g, "%20")}`, w.ashnur.cookie);
      // An id that is not an id at all falls back to "everything of mine"; a real id of someone else's matches nothing.
      if (qs.includes("OR")) expect(d.rows.every((r) => r.Vendor === "Ashnur" || r.Vendor === "")).toBe(true);
      else expect(d.rows).toEqual([]);
      expect(JSON.stringify(d.rows)).not.toMatch(/Statement Ring|URB-RING/);
    }
    // Mixed: only the vendor's own row comes back.
    expect((await download(`/portal/products/export?id=${ring.id}&id=${soap.id}`, w.ashnur.cookie)).rows.map((r) => r.Title)).toEqual(["Neem Soap"]);
    // No call was made to Shopify for the ring.
    const read = store.callsOf("SetuProduct").slice(calls).map((c) => JSON.stringify(c.variables));
    expect(read.some((v) => v.includes(w.ring.id))).toBe(false);

    // A product that is in the index under this vendor but now belongs to someone else in Shopify is left out.
    store.products.get(w.candle.id)!.vendor = "Urban Store";
    const d = await download("/portal/products/export", w.ashnur.cookie);
    expect(d.rows.map((r) => r["URL handle"])).not.toContain("ribbed-pillar-candle");
    expect(d.rows).toHaveLength(3);

    // Same vendor name in another shop: never in this portal.
    const other = await db.vendor.create({ data: { shop: otherShop, vendorName: "Ashnur", displayName: "Ashnur" } });
    await db.marketplaceProduct.create({ data: { shop: otherShop, vendorId: other.id, shopifyProductId: 999n, title: "Other shop candle", status: "active", shopifyStatus: "ACTIVE", searchText: "other shop candle" } });
    const l = (await get(listPage, "/portal/products", w.ashnur.cookie)).data as List;
    expect(titles(l)).not.toContain("Other shop candle");
  });

  it("staff with view access can see the list and export it", async () => {
    const w = await world();
    const added = await addStaff(db, w.ashnur.me, { email: "viewer@ashnur.example", name: "Viewer", access: "view" });
    if (!added.ok) throw new Error(added.error);
    expect(await resetPassword(db, await createInviteLink(db, added.userId, ctx), PW, ctx)).toEqual({ ok: true });
    const s = await signIn(db, "viewer@ashnur.example", PW, ctx);
    if (!s.ok) throw new Error("viewer can't sign in");
    const cookie = cookieOf(s.token);
    expect(((await get(listPage, "/portal/products", cookie)).data as List).total).toBe(4);
    expect((await download("/portal/products/export?status=active", cookie)).rows).toHaveLength(3);
    expect(await db.auditLog.count({ where: { shop, action: "product.export", actor: "portal:viewer@ashnur.example" } })).toBe(1);
  });

  it("a download that cannot be finished fails; it never ends early looking complete", async () => {
    const w = await world();
    // Shopify stops answering part-way through.
    store.fail("SetuProduct", "network", 12);
    const r = await get(exportPage, "/portal/products/export", w.ashnur.cookie);
    await expect((r.data as Response).text()).rejects.toThrow();

    // The store cannot be reached at all: a plain message, not a file.
    configureProductAdmin(async () => { throw new Error("no offline session"); });
    const none = await get(exportPage, "/portal/products/export", w.ashnur.cookie);
    expect(none.status).toBe(503);
    expect(await (none.data as Response).text()).toContain("could not read your products");
    expect((none.data as Response).headers.get("Content-Disposition")).toBeNull();
  });
});
