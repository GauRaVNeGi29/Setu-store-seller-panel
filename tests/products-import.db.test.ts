import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { zipSync, strToU8 } from "fflate";
import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, createInviteLink, getIdentity, resetPassword, signIn } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { addStaff } from "../app/lib/vendors/team.server";
import { EXPORT_COLUMNS, parseCsv } from "../app/lib/products/csv";
import { fillIndex } from "../app/lib/products/index.server";
import { type ImportMode, IMPORT_MAX_BYTES, IMPORT_MAX_PRODUCTS, configureImport, confirmImport, errorReport, importSettled, importTemplate, importTemplateXlsx, listImports, loadImport, readImportFile, restartImport, resumeImports, startImport, stopImport } from "../app/lib/products/import.server";
import { configureProductAdmin, exportCsv, exportTargets, productAdmin, resetVendorReads } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import { approveProduct } from "../app/lib/products/team.server";
import { readXlsx, writeXlsx } from "../app/lib/products/xlsx.server";
import type { Me } from "../app/lib/products/vendor.server";
import { ONLINE, RINGS, fakeProductStore } from "./helpers/fake-products";
import { joinInvited } from "./helpers/invited";

/**
 * Vendor products, step 5: CSV import. A file goes through the same save as
 * the product form, so nothing is imported as Active, the Vendor column is
 * ignored, and a product is matched among the vendor's own only. Shopify is
 * a stand-in. Shop = PORTAL_SHOP from vitest.config.ts.
 */

const who = vi.hoisted(() => ({ data: null as unknown, action: undefined as unknown }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode; preventScrollReset?: boolean }) => { delete rest.preventScrollReset; return h("a", { href: to, ...rest }, children); };
  const form = ({ children, ...rest }: { children?: ReactNode }) => h("form", rest, children);
  return { ...(await original<typeof import("react-router")>()), useLoaderData: () => who.data, useActionData: () => who.action, useNavigation: () => ({ state: "idle" }), useRevalidator: () => ({ state: "idle", revalidate() {} }), Link: link, Form: form };
});
const uploadPage = await import("../app/routes/portal.products.import._index");
const jobPage = await import("../app/routes/portal.products.import.$jobId");
const errorsPage = await import("../app/routes/portal.products.import.$jobId_.errors");
const templatePage = await import("../app/routes/portal.products.import.template");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const PW = "Strong-test-password-1";
let store = fakeProductStore();
configureProductCalls({ pauseMs: 1 });

async function cleanup() {
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.portalSession.deleteMany({ where: { vendorUser: { shop } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.loginAttempt.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.portalSetting.deleteMany({ where: { shop } });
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
  const r = await joinInvited(db, { name: "Owner", email, password: PW, phone: "+91 98765 43210" }, { shop });
  const id = await getIdentity(db, shop, r.token);
  return { vendor, cookie: cookieOf(r.token), me: { shop, user: id!.user, vendor: id!.vendor! } as Me, scope: { shop, vendorId: vendor.id } };
}
type Owner = Awaited<ReturnType<typeof owner>>;

/** A CSV file from a list of rows; the header is every column used, in first-use order. */
function file(rows: Record<string, string>[], headers?: string[]) {
  const cols = headers ?? [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const q = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return Buffer.from([cols.map(q).join(","), ...rows.map((r) => cols.map((c) => q(r[c] ?? "")).join(","))].join("\r\n") + "\r\n", "utf8");
}
/** Uploads a file and waits for the check. */
async function upload(a: Owner, bytes: Buffer, name = "products.csv", mode?: ImportMode) {
  const r = await startImport(db, a.me, { name, bytes }, mode);
  if (!r.ok) throw new Error(r.error);
  await importSettled(r.jobId);
  return (await loadImport(db, a.scope, r.jobId))!;
}
/** Confirms a checked upload and waits for the import. */
async function run(a: Owner, jobId: string) {
  expect(await confirmImport(db, a.me, jobId)).toEqual({ ok: true });
  await importSettled(jobId);
  return (await loadImport(db, a.scope, jobId))!;
}
const sets = () => store.callsOf("SetuProductSet").length;
const byTitle = (title: string) => [...store.products.values()].find((p) => p.title === title)!;
const rowOf = (title: string) => db.marketplaceProduct.findFirstOrThrow({ where: { shop, title } });
/** The vendor's whole catalogue as the export writes it. */
async function exported(a: Owner) {
  let csv = "";
  for await (const chunk of exportCsv(db, store.graphql, { ...a.scope, vendorName: a.vendor.vendorName }, await exportTargets(db, a.scope, {}))) csv += chunk;
  return csv;
}
const edit = (csv: string, change: (rows: Record<string, string>[], header: string[]) => void, dropColumns: string[] = []) => {
  const [header, ...lines] = parseCsv(csv);
  const rows = lines.map((l) => Object.fromEntries(header.map((h, i) => [h, l[i] ?? ""])));
  change(rows, header);
  return file(rows, header.filter((h) => !dropColumns.includes(h)));
};

const diya = (over: Record<string, string> = {}) => ({
  Title: "Brass Diya, set of 4", "URL handle": "brass-diya-set-of-4", Description: "<p>Solid brass.</p><script>alert(1)</script>", Vendor: "Urban Store", Type: "Diya", Tags: "Brass, Diwali", "Published on online store": "true", Status: "active",
  SKU: "ASH-DIYA-4", Barcodes: "8901234500011", "Option1 name": "Order Quantity", "Option1 value": "5-49 units", Price: "240", "Compare-at price": "400", "Cost per item": "110", "Charge tax": "TRUE", "Inventory tracker": "shopify", "Inventory quantity": "120",
  "Continue selling when out of stock": "deny", "Weight value (grams)": "300", "Weight unit for display": "g", "Requires shipping": "true", "Product image URL": "https://pics.ashnur.example/diya-front.jpg", "Image position": "1", "Image alt text": "Four diyas",
  "HS code": "741999", "Country of origin": "IN", ...over,
});
const diyaTier2 = { "URL handle": "brass-diya-set-of-4", SKU: "ASH-DIYA-4", "Option1 value": "50-99 units", Price: "220", "Inventory quantity": "80", "Weight value (grams)": "300", "Product image URL": "https://pics.ashnur.example/diya-side.jpg", "Image position": "2" };
const lamp = (over: Record<string, string> = {}) => ({ Title: "Clay Lamp", "URL handle": "clay-lamp", Description: "<p>Hand thrown.</p>", Status: "draft", Price: "60", "Inventory tracker": "shopify", "Inventory quantity": "15", ...over });

describe("reading the file", () => {
  it("takes Shopify's current column names and its older ones, groups rows by URL handle, and says which columns are not read", () => {
    const now = readImportFile(file([diya(), diyaTier2, lamp(), { Title: "No Handle Here", Price: "10" }, { "Product image URL": "https://x.example/a.jpg" }]).toString());
    if (!now.ok) throw new Error(now.error);
    expect(now.groups.map((g) => [g.handle, g.derived, g.lines.map((l) => l.row)])).toEqual([["brass-diya-set-of-4", false, [2, 3]], ["clay-lamp", false, [4]], ["no-handle-here", true, [5, 6]]]);
    expect(now.notes).toEqual(["The Vendor column is not read. Every product in the file is yours.", "The Published column is not read. A product goes on sale when Setu Store approves it.", "The Cost per item column is not read."]);

    const older = readImportFile("Handle,Title,Body (HTML),Vendor,Type,Published,Option1 Name,Option1 Value,Variant SKU,Variant Grams,Variant Inventory Qty,Variant Price,Variant Compare At Price,Variant Barcode,Image Src,Google Shopping / Age Group,My Notes\r\nclay-lamp,Clay Lamp,<p>x</p>,Ashnur,Lamp,TRUE,Title,Default Title,L-1,200,5,60,,,https://x.example/l.jpg,adult,hello\r\n");
    if (!older.ok) throw new Error(older.error);
    expect([...older.cols.keys()].sort()).toEqual(["Barcodes", "Compare-at price", "Description", "Inventory quantity", "Option1 name", "Option1 value", "Price", "Product image URL", "SKU", "Title", "Type", "URL handle", "Vendor", "Weight value (grams)"].sort());
    expect(older.notes.at(-1)).toBe("These columns are not read: Google Shopping / Age Group, My Notes.");
  });

  it("refuses what can't be a product file, with a reason a person can act on", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const tryFile = async (bytes: Buffer) => { const r = await startImport(db, a.me, { name: "x.csv", bytes }); return r.ok ? (r.mapping ? "columns to match" : "accepted") : r.error; };
    expect(await tryFile(Buffer.alloc(0))).toBe("The file is empty.");
    // Read on its own, a file without the import's column names is not a product file…
    expect(readImportFile("Name,Amount\r\nA,1\r\n")).toMatchObject({ ok: false, needsMapping: true, error: expect.stringContaining("does not look like a product file") });
    // …so an upload of one waits for the seller to match its columns (tests/products-mapping.db.test.ts); nothing is checked or changed.
    expect(await tryFile(Buffer.from("Name,Amount\r\nA,1\r\n"))).toBe("columns to match");
    expect(await db.productImportRow.count({ where: { job: { shop } } })).toBe(0);
    expect(await tryFile(Buffer.from("Name,Amount\r\n"))).toContain("does not look like a product file");
    expect(await tryFile(Buffer.from("Title,Price\r\n"))).toBe("The file has a header row but no products.");
    expect(await tryFile(Buffer.from("Title,Price,Variant Price\r\nA,1,2\r\n"))).toBe("Two columns mean the same thing: “Price” and “Variant Price”. Keep one of them.");
    expect(await tryFile(Buffer.from("Barcode,Barcodes,Title\r\n1,2,A\r\n"))).toContain("Two columns mean the same thing");
    expect(await tryFile(Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), Buffer.alloc(100)]))).toContain("This Excel file could not be read");
    expect(await tryFile(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]))).toContain("older Excel file (.xls)");
    expect(await tryFile(Buffer.from([0x54, 0x69, 0x74, 0x6c, 0x65, 0x0a, 0xe9, 0xe8, 0x0a]))).toContain("not saved as UTF-8");
    expect(await tryFile(Buffer.concat([Buffer.from("Title\r\n"), Buffer.alloc(IMPORT_MAX_BYTES, "a")]))).toBe("The file is larger than 25 MB. Split it into smaller files.");
    expect(await tryFile(Buffer.from("Title,Price\r\n" + Array.from({ length: IMPORT_MAX_PRODUCTS + 1 }, (_, i) => `P${i},1`).join("\r\n")))).toContain("up to 5,000");
    // Only the upload that waits for its columns exists; none of the refused files left anything behind.
    expect((await db.productImportJob.findMany({ where: { shop } })).map((j) => j.state)).toEqual(["mapping"]);
    expect(sets()).toBe(0);
  });
});

describe("new products", () => {
  it("test 8: the preview changes nothing; after confirming, valid rows are created, invalid ones left out with the reason, and nothing is imported as Active", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const preview = await upload(a, file([
      diya(), diyaTier2,
      lamp(),
      { Title: "Bad Price Bowl", "URL handle": "bad-price-bowl", Price: "twelve", "Charge tax": "maybe", Status: "live" },
      { Title: "", "URL handle": "no-title", Price: "10" },
      lamp({ Title: "Clay Lamp again", "Inventory quantity": "3" }),
    ]));
    expect(preview).toMatchObject({ state: "ready", total: 5, valid: 2, invalid: 3, unchanged: 0, count: { new: 2, updates: 0 } });
    expect(store.products.size).toBe(0);
    expect(sets()).toBe(0);
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(0);
    expect(preview.rows.map((r) => [r.row, r.state, r.outcome])).toEqual([[2, "valid", "New product, sent for approval"], [4, "valid", "New product, saved as a draft"], [5, "invalid", null], [6, "invalid", null], [7, "invalid", null]]);
    expect(preview.rows[0].notices).toEqual(["The file says the Vendor is “Urban Store”. The product is saved as yours."]);
    expect(preview.rows[2].messages).toEqual([{ row: 5, column: "Status", message: "Enter active or draft." }, { row: 5, column: "Charge tax", message: "Enter true or false." }]);
    expect(preview.rows[3].messages).toEqual([{ row: 6, column: "Title", message: "Enter a title." }]);
    expect(preview.rows[4].messages[0]).toMatchObject({ row: 7, message: expect.stringContaining("already appears on row 4") });

    const done = await run(a, preview.id);
    expect(done).toMatchObject({ state: "done", created: 2, updated: 0, failed: 0, invalid: 3, imported: 2 });
    expect(store.products.size).toBe(2);
    const d = byTitle("Brass Diya, set of 4");
    expect(d).toMatchObject({ vendor: "Ashnur", status: "DRAFT", productType: "Diya", tags: ["Brass", "Diwali"], handle: "brass-diya-set-of-4", descriptionHtml: "<p>Solid brass.</p>" });
    expect([...d.published]).toEqual([]);
    expect(d.variants.map((v) => [v.price, v.compareAtPrice, v.sku, v.barcode, v.quantity, v.item.harmonizedSystemCode, v.item.countryCodeOfOrigin, v.item.cost, v.item.weight])).toEqual([
      ["240.00", "400.00", "ASH-DIYA-4", "8901234500011", 120, "741999", "IN", null, { value: 300, unit: "GRAMS" }],
      ["220.00", null, "ASH-DIYA-4", null, 80, "741999", "IN", null, { value: 300, unit: "GRAMS" }],
    ]);
    expect(d.media.map((m) => [m.alt, m.url.includes("diya-")])).toEqual([["Four diyas", true], ["", true]]);
    expect(await rowOf("Brass Diya, set of 4")).toMatchObject({ status: "requires_approval", source: "csv", vendorId: a.vendor.id, everApproved: false });
    expect(await rowOf("Clay Lamp")).toMatchObject({ status: "draft", source: "csv" });
    expect(byTitle("Clay Lamp").status).toBe("DRAFT");
    expect([...store.products.values()].some((p) => p.status === "ACTIVE")).toBe(false);
    expect(await db.productSubmission.count({ where: { shop, decision: "waiting" } })).toBe(1);
    expect((await db.auditLog.findMany({ where: { shop, action: "product.import" }, orderBy: { at: "asc" } })).map((l) => (l.detail as { step: string }).step)).toEqual(["uploaded", "started", "finished"]);

    // The error report: the rows that were left out, as uploaded, with the reason. Fixed, it uploads again.
    const report = (await errorReport(db, a.scope, preview.id))!;
    const [header, ...lines] = parseCsv(report.csv);
    expect(header.at(-1)).toBe("Error");
    expect(lines.map((l) => [l[header.indexOf("Title")], l.at(-1)])).toEqual([
      ["Bad Price Bowl", "Status: Enter active or draft. Charge tax: Enter true or false."], ["", "Title: Enter a title."], ["Clay Lamp again", expect.stringContaining("already appears on row 4")],
    ]);
    const fixed = await upload(a, edit(report.csv, (rows) => { rows[0].Price = "12"; rows[0]["Charge tax"] = "false"; rows[0].Status = "draft"; rows[1].Title = "Now Titled"; rows.pop(); }));
    expect(fixed).toMatchObject({ valid: 2, invalid: 0 });
    expect((await run(a, fixed.id)).created).toBe(2);
    expect(byTitle("Bad Price Bowl").variants[0]).toMatchObject({ price: "12.00", taxable: false });
  });

  it("the same file uploaded twice creates nothing the second time", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const bytes = file([diya(), diyaTier2, lamp(), { Title: "Handle From Title", Price: "25", Status: "draft" }]);
    await run(a, (await upload(a, bytes)).id);
    expect(store.products.size).toBe(3);
    const calls = sets();

    const again = await upload(a, bytes);
    expect(again).toMatchObject({ state: "done", valid: 0, invalid: 0, unchanged: 3 }); // nothing to confirm
    expect(again.rows.map((r) => r.state)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(await confirmImport(db, a.me, again.id)).toMatchObject({ ok: false });
    expect(store.products.size).toBe(3);
    expect(sets()).toBe(calls);
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(3);
  });

  it("an address another vendor uses makes a new product with its own address; the other vendor's product is never read or changed", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await owner("Urban Store", "owner@urban.example");
    const theirs = store.seed({ title: "Clay Lamp", vendor: "Urban Store", descriptionHtml: "<p>Urban's lamp.</p>" }, [{ sku: "URB-LAMP", price: "999.00" }]);
    await fillIndex(db, store.graphql, shop, "test");
    const reads = () => store.callsOf("SetuProduct").filter((c) => JSON.stringify(c.variables).includes(theirs.id)).length;
    const before = reads();

    const preview = await upload(a, file([lamp()]));
    expect(preview.rows[0]).toMatchObject({ state: "valid", outcome: "New product, saved as a draft", notices: ["The address “clay-lamp” is already in use on Setu Store, so this product gets a similar one."] });
    await run(a, preview.id);
    expect(reads()).toBe(before);
    expect(theirs).toMatchObject({ vendor: "Urban Store", descriptionHtml: "<p>Urban's lamp.</p>", handle: "clay-lamp" });
    expect(theirs.variants[0].price).toBe("999.00");
    const mine = [...store.products.values()].find((p) => p.vendor === "Ashnur")!;
    expect(mine).toMatchObject({ title: "Clay Lamp", handle: "clay-lamp-1" });

    // Uploaded again, the file's address still finds the product it made.
    const again = await upload(a, file([lamp({ Price: "65" })]));
    expect(again.rows[0]).toMatchObject({ state: "valid", outcome: "Update, saved as a draft", fields: ["Price of Default"] });
    await run(a, again.id);
    expect([...store.products.values()].filter((p) => p.vendor === "Ashnur")).toHaveLength(1);
    expect(mine.variants[0].price).toBe("65.00");
    expect(theirs.variants[0].price).toBe("999.00");
  });

  it("a category is given by its full name and found on Shopify's category tree, each level asked for once", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const preview = await upload(a, file([
      lamp({ "Product category": "Apparel & Accessories > Jewelry > Earrings" }),
      lamp({ Title: "Lamp Two", "URL handle": "lamp-two", "Product category": "apparel & accessories>jewelry > Earrings" }),
      lamp({ Title: "Lamp Three", "URL handle": "lamp-three", "Product category": "Home & Garden > Decor > Candles" }),
      lamp({ Title: "Lamp Four", "URL handle": "lamp-four", "Product category": "Jewelry > Unicorns" }),
    ]));
    expect(preview.rows.map((r) => r.state)).toEqual(["valid", "valid", "valid", "invalid"]);
    expect(preview.rows[3].messages).toEqual([{ row: 5, column: "Product category", message: expect.stringContaining("not one of Shopify's product categories") }]);
    expect(store.callsOf("SetuCategoryChildren").length).toBeLessThanOrEqual(5); // top level, two branches of two levels: not once per product
    await run(a, preview.id);
    expect([byTitle("Clay Lamp").category, byTitle("Lamp Two").category, byTitle("Lamp Three").category]).toEqual(["gid://shopify/TaxonomyCategory/aa-6-6", "gid://shopify/TaxonomyCategory/aa-6-6", "gid://shopify/TaxonomyCategory/hg-3-12"]);
    // Uploaded again, the category reads as it was written: no change.
    expect((await upload(a, file([lamp({ "Product category": "Apparel & Accessories > Jewelry > Earrings" })]))).rows[0].state).toBe("unchanged");
  });

  it("Shopify's older layout, a product without options, text guarded against formulas, and numbers a spreadsheet mangled", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const preview = await upload(a, Buffer.from(
      "Handle,Title,Body (HTML),Option1 Name,Option1 Value,Variant SKU,Variant Grams,Variant Inventory Tracker,Variant Inventory Qty,Variant Price,Variant Barcode,Image Src,Variant Weight Unit,Status\r\n"
      + "plain-tray,'=Brass Tray,<p>Flat.</p>,Title,Default Title,'+TRAY-1,1500,shopify,7,\"₹1,200.50\",8901234500028,https://pics.ashnur.example/tray.png,kg,draft\r\n"
      + "sci-bowl,Sci Bowl,,Title,Default Title,B-1,100,,,50,8.90123E+12,,,draft\r\n"));
    expect(preview.rows.map((r) => r.state)).toEqual(["valid", "invalid"]);
    expect(preview.rows[1].messages).toEqual([{ row: 3, column: "Barcodes", message: expect.stringContaining("Format the column as Text") }]);
    await run(a, preview.id);
    const tray = byTitle("=Brass Tray");
    expect(tray.options.map((o) => o.name)).not.toContain("Order Quantity");
    expect(tray.variants).toHaveLength(1);
    expect(tray.variants[0]).toMatchObject({ sku: "+TRAY-1", price: "1200.50", quantity: 7, barcode: "8901234500028" });
    expect(tray.variants[0].item.weight).toEqual({ value: 1.5, unit: "KILOGRAMS" });
  });
});

describe("Excel files", () => {
  const fixture = (name: string) => readFileSync(`tests/fixtures/${name}`);

  it("reads a workbook as rows of text: numbers whole, true/false, special characters, gaps between rows, and only the first visible sheet", async () => {
    const book = await readXlsx(fixture("products-openpyxl.xlsx"), 1000);
    if (!book.ok) throw new Error(book.error);
    expect(book.sheet).toBe("Products");
    const [header, one, two, gap, lamp] = book.records;
    const at = (row: string[], name: string) => row[header.indexOf(name)] ?? "";
    expect(header.slice(0, 4)).toEqual(["Title", "URL handle", "Description", "Vendor"]);
    expect(at(one, "Title")).toBe("Brass Diya, set of 4");
    expect(at(one, "Description")).toBe('<p>Solid brass & "antique" finish.</p>\n<p>Set of 4 < 300 g.</p>');
    expect([at(one, "SKU"), at(one, "Barcodes"), at(one, "Price"), at(one, "Compare-at price"), at(one, "Charge tax"), at(one, "Inventory quantity"), at(one, "HS code")]).toEqual(["00123", "8901234500011", "2034.93", "4069.85", "TRUE", "120", "741999"]);
    expect([at(two, "Title"), at(two, "URL handle"), at(two, "Option1 value"), at(two, "Price")]).toEqual(["", "brass-diya-set-of-4", "50-99 units", "2000"]); // 0.1 + 0.2 + 1999.7, without its binary tail
    expect(gap).toEqual([""]); // sheet row 4 is empty, and stays a row so the numbers match the sheet
    expect([at(lamp, "Title"), at(lamp, "Charge tax"), at(lamp, "Price")]).toEqual(["Clay Lamp – दीया", "FALSE", "60"]);
    expect(book.records).toHaveLength(5);

    // The same products saved by another spreadsheet program.
    const other = await readXlsx(fixture("products-libreoffice.xlsx"), 1000);
    if (!other.ok) throw new Error(other.error);
    const h2 = other.records[0];
    expect(h2).toEqual(header);
    expect(other.records[1][h2.indexOf("Title")]).toBe("Brass Diya, set of 4");
    expect(other.records[1][h2.indexOf("Description")]).toContain('"antique" finish.</p>');
    expect([other.records[1][h2.indexOf("Barcodes")], other.records[1][h2.indexOf("Price")], other.records[2][h2.indexOf("Price")]]).toEqual(["8901234500011", "2034.93", "2000"]);
    expect(other.records[3][h2.indexOf("Title")]).toBe("Clay Lamp – दीया");

    const hidden = await readXlsx(fixture("products-hidden-first-sheet.xlsx"), 1000);
    expect(hidden).toMatchObject({ ok: true, sheet: "Visible" });
    expect(hidden.ok && hidden.records[1][0]).toBe("Right Sheet Bowl");
  });

  it("an Excel workbook imports like a CSV file, with the sheet's own row numbers in the messages", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const preview = await upload(a, fixture("products-openpyxl.xlsx"), "products.xlsx");
    expect(preview.rows.map((r) => [r.row, r.title, r.state, r.outcome])).toEqual([[2, "Brass Diya, set of 4", "valid", "New product, sent for approval"], [5, "Clay Lamp – दीया", "valid", "New product, saved as a draft"]]);
    await run(a, preview.id);
    const d = byTitle("Brass Diya, set of 4");
    expect(d).toMatchObject({ vendor: "Ashnur", status: "DRAFT", descriptionHtml: '<p>Solid brass &amp; "antique" finish.</p>\n<p>Set of 4 &lt; 300 g.</p>' });
    expect(d.variants.map((v) => [v.sku, v.barcode, v.price, v.compareAtPrice, v.quantity, v.taxable, v.item.harmonizedSystemCode])).toEqual([["00123", "8901234500011", "2034.93", "4069.85", 120, true, "741999"], ["00123", null, "2000.00", null, 80, true, "741999"]]);
    expect(byTitle("Clay Lamp – दीया").variants[0]).toMatchObject({ price: "60.00", taxable: false, quantity: 15 });

    // The same workbook again: nothing to do.
    expect(await upload(a, fixture("products-openpyxl.xlsx"), "products.xlsx")).toMatchObject({ state: "done", unchanged: 2, valid: 0, invalid: 0 });
    // A problem is named by the row the vendor sees in Excel.
    const bad = await upload(a, Buffer.from(writeXlsx([["Title", "URL handle", "Price"], [], [], ["Bad Bowl", "bad-bowl", "lots"]])), "bad.xlsx");
    expect(bad.rows[0]).toMatchObject({ row: 4, state: "invalid", messages: [{ row: 4, column: "Price", message: "Enter a price like 325 or 325.50." }] });
    expect(parseCsv((await errorReport(db, a.scope, bad.id))!.csv)).toEqual([["Title", "URL handle", "Price", "Error"], ["Bad Bowl", "bad-bowl", "lots", "Price: Enter a price like 325 or 325.50."]]);
  });

  it("the Excel template is a workbook that passes the check; text stays text; what isn't a workbook is refused plainly", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const res = await templatePage.loader({ request: new Request("https://portal.test/portal/products/import/template?format=xlsx", { headers: { Cookie: a.cookie } }), params: {}, context: {} } as never) as Response;
    expect(res.headers.get("Content-Type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers.get("Content-Disposition")).toContain("setu-store-product-template.xlsx");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(bytes.equals(Buffer.from(importTemplateXlsx()))).toBe(true);
    expect((await upload(a, bytes, "template.xlsx")).rows[0]).toMatchObject({ state: "valid", title: "Example Brass Diya, set of 4", outcome: "New product, saved as a draft" });

    const tricky = [["Title", "SKU", "Note"], ["=SUM(A1) & <b>", "000123", "line one\nline two\ttabbed"], ["", "", ""], ["भारत ✓", "8901234500011", "'quoted'"]];
    const back = await readXlsx(writeXlsx(tricky), 100);
    expect(back.ok && back.records).toEqual([tricky[0], tricky[1], [""], tricky[3]]);

    const tryFile = async (b: Uint8Array) => { const r = await startImport(db, a.me, { name: "x.xlsx", bytes: Buffer.from(b) }); return r.ok ? "accepted" : r.error; };
    // A zip that is not a workbook (a Word document, say).
    expect(await tryFile(zipSync({ "word/document.xml": strToU8("<w:document/>") }))).toContain("This Excel file could not be read");
    // A sheet with a cell far beyond the row limit is refused before anything is built for it.
    const sparse = zipSync({ "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'), "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Title</t></is></c></row><row r="1048576"><c r="A1048576" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>') });
    expect(await tryFile(sparse)).toContain("more than 1,50,000 rows");
    // An empty workbook.
    expect(await tryFile(writeXlsx([]))).toBe("The file is empty.");
    expect(await tryFile(writeXlsx([["Name", "Amount"], ["A", "1"]]))).toBe("accepted"); // its own column names: it goes to the matching step
  });
});

describe("existing products", () => {
  /** Two products of Ashnur's on sale, one of Urban's, as made in Shopify admin. */
  async function catalogue() {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const candle = store.seed(
      { title: "Ribbed Pillar Candle", vendor: "Ashnur", productType: "Pillar Candle", tags: ["Candles", "B2B"], descriptionHtml: '<p>Hand poured, "slow" burn.</p><iframe src="https://www.youtube.com/embed/x"></iframe>', category: RINGS,
        options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }], seo: { title: "Ribbed candle", description: null },
        media: [{ id: "gid://shopify/MediaImage/1", alt: "Green candle", url: "https://cdn.shopify.example/candle-1.jpg", type: "IMAGE" }, { id: "gid://shopify/Video/9", alt: null, url: "https://youtu.be/dQw4w9WgXcQ", type: "EXTERNAL_VIDEO" }, { id: "gid://shopify/MediaImage/2", alt: null, url: "https://cdn.shopify.example/candle-2.jpg", type: "IMAGE" }] },
      [
        { sku: "ASH-PIL-01", barcode: "8901234567890", price: "330.00", compareAtPrice: "400.00", quantity: 40, mediaId: "gid://shopify/MediaImage/2", item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "340600", cost: "150.00", weight: { value: 0.2835, unit: "KILOGRAMS" } } },
        { sku: "ASH-PIL-01", price: "300.00", quantity: 60, inventoryPolicy: "CONTINUE", item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "340690", cost: null, weight: { value: 8, unit: "OUNCES" } } },
      ],
    );
    const tray = store.seed({ title: "=Brass Tray", vendor: "Ashnur", status: "DRAFT" }, [{ sku: "ASH-TRAY", price: "1200.00", quantity: null, item: { tracked: false, requiresShipping: true, countryCodeOfOrigin: null, harmonizedSystemCode: null, cost: null, weight: null } }]);
    const ring = store.seed({ title: "Statement Ring", vendor: "Urban Store" }, [{ sku: "URB-RING", price: "999.00" }]);
    await fillIndex(db, store.graphql, shop, "test");
    return { a, u, candle, tray, ring };
  }

  it("test 13 (round trip): the export, uploaded back without edits, reports every product unchanged and writes nothing", async () => {
    const { a } = await catalogue();
    const csv = await exported(a);
    expect(parseCsv(csv)[0]).toEqual([...EXPORT_COLUMNS]);
    const calls = store.calls.filter((c) => /ProductSet|ProductStatus|ProductDelete|Publish|ProductFields/.test(c.op)).length;
    const job = await upload(a, Buffer.from(csv, "utf8"));
    expect(job.rows.map((r) => [r.title, r.state, r.messages])).toEqual([["=Brass Tray", "unchanged", []], ["Ribbed Pillar Candle", "unchanged", []]]);
    expect(job).toMatchObject({ state: "done", unchanged: 2, valid: 0, invalid: 0 });
    expect(store.calls.filter((c) => /ProductSet|ProductStatus|ProductDelete|Publish|ProductFields/.test(c.op)).length).toBe(calls);
    expect(await db.productSubmission.count({ where: { shop } })).toBe(0);
  });

  it("an update follows the form's rules: price and stock go live at once, any other change takes the product off sale and waits for the team", async () => {
    const { a, candle } = await catalogue();
    const csv = await exported(a);

    const prices = await upload(a, edit(csv, (rows) => { const r = rows.find((x) => x.Title === "Ribbed Pillar Candle")!; r.Price = "345"; r["Inventory quantity"] = "44"; r.Title = "Ribbed Pillar Candle, tall"; }));
    expect(prices.rows.find((r) => r.state === "valid")).toMatchObject({ outcome: "Update, live at once", fields: expect.arrayContaining(["Title", "Price of 5-49 units"]) });
    expect(prices).toMatchObject({ valid: 1, unchanged: 1, count: { new: 0, updates: 1 } });
    expect(candle.variants[0].price).toBe("330.00"); // not before confirming
    const ran = await run(a, prices.id);
    expect(ran).toMatchObject({ updated: 1, created: 0 });
    expect(candle).toMatchObject({ status: "ACTIVE", title: "Ribbed Pillar Candle, tall" });
    expect(candle.variants.map((v) => [v.price, v.quantity])).toEqual([["345.00", 44], ["300.00", 60]]);
    expect(candle.variants.map((v) => [v.item.cost, v.item.harmonizedSystemCode, v.item.weight?.value])).toEqual([["150.00", "340600", 0.2835], [null, "340690", 8]]); // cost, each variant's own HS code and weight: untouched
    expect(candle.descriptionHtml).toContain("<iframe"); // an untouched description stays exactly as it was
    expect(candle.media.map((m) => m.type)).toEqual(["IMAGE", "EXTERNAL_VIDEO", "IMAGE"]);
    expect([...candle.published]).toEqual([ONLINE]);
    expect(await db.productSubmission.count({ where: { shop } })).toBe(0);

    const text = await upload(a, edit(await exported(a), (rows) => { const r = rows.find((x) => x.Title === "Ribbed Pillar Candle, tall")!; r.Description = "<p>Soy wax now.</p>"; r.Tags = ""; }));
    expect(text.rows.find((r) => r.state === "valid")).toMatchObject({ outcome: "Update, off sale until Setu Store approves it", fields: expect.arrayContaining(["Description", "Tags"]) });
    await run(a, text.id);
    expect(candle).toMatchObject({ status: "DRAFT", descriptionHtml: "<p>Soy wax now.</p>", tags: [] }); // an empty cell clears the value
    expect(await rowOf("Ribbed Pillar Candle, tall")).toMatchObject({ status: "requires_approval" });
    const sub = await db.productSubmission.findFirstOrThrow({ where: { shop } });
    expect(sub).toMatchObject({ kind: "edit", decision: "waiting", submittedBy: "nusrat@ashnur.example" });

    // While it waits, the export says draft (that is its Shopify status); uploading that back does not withdraw it.
    const waiting = await upload(a, Buffer.from(await exported(a), "utf8"));
    expect(waiting).toMatchObject({ unchanged: 2, valid: 0 });
    expect((await rowOf("Ribbed Pillar Candle, tall")).status).toBe("requires_approval");
  });

  it("a column that is not in the file leaves that data alone; variants keep their ids when their option values match", async () => {
    const { a, candle } = await catalogue();
    const csv = await exported(a);
    const ids = candle.variants.map((v) => v.id);

    // Only the handle and the type: everything else stays, pictures and variants included.
    const slim = await upload(a, file([{ "URL handle": "ribbed-pillar-candle", Type: "Candle" }]));
    expect(slim.rows[0]).toMatchObject({ state: "valid", fields: ["Product type"] });
    await run(a, slim.id);
    expect(candle).toMatchObject({ productType: "Candle", tags: ["Candles", "B2B"], title: "Ribbed Pillar Candle" });
    expect(candle.variants.map((v) => v.id)).toEqual(ids);
    expect(candle.media).toHaveLength(3);
    await approveProduct(db, store.graphql, shop, (await rowOf("Ribbed Pillar Candle")).id, "admin:team@setustore.test");

    // One tier renamed: that variant is made new, the other keeps its id, and the preview says so.
    const renamed = await upload(a, edit(await exported(a), (rows) => { rows.find((x) => x["Option1 value"] === "50-99 units")!["Option1 value"] = "50+ units"; }, ["Tags"]));
    const row = renamed.rows.find((r) => r.state === "valid")!;
    expect(row.notices).toEqual([expect.stringContaining("1 variant is not in the file and will be removed: 50-99 units"), "1 new variant is added."]);
    await run(a, renamed.id);
    expect(candle.variants[0].id).toBe(ids[0]);
    expect(candle.variants[1].id).not.toBe(ids[1]);
    expect(candle.tags).toEqual(["Candles", "B2B"]); // the Tags column was not in the file
    void csv;
  });

  it("pictures: a new address is added, one already on the product is recognised by its file name, one left out is removed", async () => {
    const { a, candle } = await catalogue();
    const job = await upload(a, edit(await exported(a), (rows) => {
      const lines = rows.filter((x) => x["URL handle"] === "ribbed-pillar-candle");
      lines[0]["Product image URL"] = "https://pics.ashnur.example/uploads/candle-1.jpg"; // the same file name as the first picture
      lines[1]["Product image URL"] = "https://pics.ashnur.example/candle-new.jpg"; lines[1]["Image alt text"] = "New angle";
    }));
    expect(job.rows.find((r) => r.state === "valid")?.fields).toEqual(expect.arrayContaining([expect.stringMatching(/Media|Picture/i)]));
    await run(a, job.id);
    expect(candle.media.map((m) => [m.id === "gid://shopify/MediaImage/1", m.type, m.alt || null])).toEqual([[true, "IMAGE", "Green candle"], [false, "IMAGE", "New angle"], [false, "EXTERNAL_VIDEO", null]]);
    expect(candle.media[1].url).toContain("candle-new.jpg");
    expect(candle.variants[0].mediaId).toBeNull(); // its picture is no longer on the product

    const bad = await upload(a, file([{ "URL handle": "ribbed-pillar-candle", "Product image URL": "http://pics.ashnur.example/plain-http.jpg" }, { "URL handle": "ribbed-pillar-candle", "Product image URL": "https://127.0.0.1/x.jpg" }]));
    expect(bad.rows[0]).toMatchObject({ state: "invalid", messages: [{ row: 2, column: "Product image URL", message: expect.stringContaining("https://") }, { row: 3, column: "Product image URL", message: expect.stringContaining("https://") }] });
  });
});

describe("products the vendor already has: overwrite or add as new", () => {
  const cup = (letter: string, over: Record<string, string> = {}) => ({ Title: `Cup ${letter}`, "URL handle": `cup-${letter.toLowerCase()}`, SKU: `CUP-${letter}`, Price: "10", Status: "draft", ...over });
  const mine = (a: Owner) => [...store.products.values()].filter((p) => p.vendor === a.vendor.vendorName);

  it("overwrite (the default): a product is matched by its URL handle, then by its SKU; it keeps its address and no duplicate is made", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await run(a, (await upload(a, file([cup("A"), cup("B")]))).id);
    expect(mine(a)).toHaveLength(2);

    const preview = await upload(a, file([
      cup("A", { "URL handle": "cup-a-renamed", Price: "12" }),          // another address, the same SKU
      { Title: "Cup B, new name", SKU: "CUP-B", Price: "10", Status: "draft" }, // no address at all, the same SKU
      cup("C"),                                                           // not one of the vendor's: new
    ]));
    expect(preview).toMatchObject({ mode: "overwrite", state: "ready", count: { new: 1, updates: 2 }, invalid: 0 });
    expect(preview.rows.map((r) => [r.title, r.outcome])).toEqual([["Cup A", "Update, saved as a draft"], ["Cup B, new name", "Update, saved as a draft"], ["Cup C", "New product, saved as a draft"]]);
    expect(preview.rows[0].notices).toEqual(["Matched to your product “Cup A” by the SKU “CUP-A”. It keeps its address “cup-a”."]);
    expect(preview.rows[1].notices).toEqual(["Matched to your product “Cup B” by the SKU “CUP-B”."]);
    expect(mine(a)).toHaveLength(2); // the check changed nothing

    expect(await run(a, preview.id)).toMatchObject({ state: "done", created: 1, updated: 2, failed: 0 });
    expect(mine(a).map((p) => [p.title, p.handle, p.variants[0].price]).sort()).toEqual([["Cup A", "cup-a", "12.00"], ["Cup B, new name", "cup-b", "10.00"], ["Cup C", "cup-c", "10.00"]]);
    // The same file once more: every product is found again, nothing is added.
    expect(await upload(a, file([cup("A", { "URL handle": "cup-a-renamed", Price: "12" }), { Title: "Cup B, new name", SKU: "CUP-B", Price: "10", Status: "draft" }, cup("C")]))).toMatchObject({ count: { new: 0, updates: 0 }, unchanged: 3 });
  });

  it("add as new: every product of the file becomes a new product, and nothing the vendor has is changed", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await run(a, (await upload(a, file([cup("A"), cup("B")]))).id);
    const before = JSON.stringify(mine(a));
    const writes = sets();

    const preview = await upload(a, file([cup("A", { Price: "99" }), cup("B", { Price: "99" })]), "again.csv", "add_new");
    expect(preview).toMatchObject({ mode: "add_new", state: "ready", count: { new: 2, updates: 0 }, unchanged: 0, invalid: 0 });
    expect(preview.rows[0].notices).toEqual(["You already have a product at the address “cup-a”. This one is added as a second product with a similar address."]);
    expect(JSON.stringify(mine(a))).toBe(before);
    expect(sets()).toBe(writes);

    expect(await run(a, preview.id)).toMatchObject({ state: "done", created: 2, updated: 0 });
    expect(mine(a).map((p) => [p.handle, p.variants[0].price]).sort()).toEqual([["cup-a", "10.00"], ["cup-a-1", "99.00"], ["cup-b", "10.00"], ["cup-b-1", "99.00"]]);
    expect((await listImports(db, a.scope))[0]).toMatchObject({ fileName: "again.csv", mode: "add_new" });

    // Now two of the vendor's products carry the SKU CUP-A. A row with another address can't say which one it means…
    const unsure = await upload(a, file([cup("A", { "URL handle": "some-other-address", Price: "5" })]));
    expect(unsure).toMatchObject({ invalid: 1, count: { new: 0, updates: 0 } });
    expect(unsure.rows[0].messages).toEqual([{ row: 2, column: "SKU", message: expect.stringMatching(/^The SKU “CUP-A” is on more than one of your products \(“Cup A”, “Cup A”\).*URL handle.*Add everything as new products/) }]);
    // …while the URL handle still does.
    const sure = await upload(a, file([cup("A", { Price: "5" })]));
    expect(sure.rows[0]).toMatchObject({ state: "valid", outcome: "Update, saved as a draft", notices: [] });
    await run(a, sure.id);
    expect(mine(a).map((p) => [p.handle, p.variants[0].price]).sort()).toEqual([["cup-a", "5.00"], ["cup-a-1", "99.00"], ["cup-b", "10.00"], ["cup-b-1", "99.00"]]);
  });

  it("two rows of one file never overwrite the same product, and two new products that share a SKU stay two products", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await run(a, (await upload(a, file([cup("A")]))).id);

    // Seven rows, so they are checked in more than one batch: the answer does not depend on which finishes first.
    const preview = await upload(a, file([
      cup("A", { "URL handle": "first-copy", Price: "11" }), cup("A", { "URL handle": "second-copy", Price: "12" }),
      cup("D"), cup("E"), cup("F"),
      cup("A", { Price: "13" }),                                         // the product's own address, but row 2 already has it
      cup("G", { SKU: "SHARED" }), cup("H", { SKU: "SHARED" }),           // new to the vendor, the same SKU on both
    ]));
    expect(preview.rows.map((r) => r.state)).toEqual(["valid", "invalid", "valid", "valid", "valid", "invalid", "valid", "valid"]);
    expect(preview.rows[1].messages[0]).toMatchObject({ row: 3, column: "SKU", message: expect.stringContaining("Row 2 of this file already overwrites your product “Cup A”") });
    expect(preview.rows[5].messages[0]).toMatchObject({ row: 7, column: "URL handle", message: expect.stringContaining("Row 2 of this file already overwrites your product “Cup A”") });
    expect(preview.count).toEqual({ new: 5, updates: 1 });

    expect(await run(a, preview.id)).toMatchObject({ state: "done", created: 5, updated: 1, failed: 0 });
    expect(mine(a).map((p) => [p.title, p.variants[0].sku, p.variants[0].price]).sort()).toEqual([
      ["Cup A", "CUP-A", "11.00"], ["Cup D", "CUP-D", "10.00"], ["Cup E", "CUP-E", "10.00"], ["Cup F", "CUP-F", "10.00"], ["Cup G", "SHARED", "10.00"], ["Cup H", "SHARED", "10.00"],
    ]);
  });

  it("a SKU never reaches into another vendor's products, nor into a product the vendor deleted", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await owner("Urban Store", "owner@urban.example");
    const theirs = store.seed({ title: "Urban Cup", vendor: "Urban Store" }, [{ sku: "CUP-A", price: "999.00" }]);
    await fillIndex(db, store.graphql, shop, "test");

    const preview = await upload(a, file([cup("A", { "URL handle": "my-cup" })]));
    expect(preview.rows[0]).toMatchObject({ state: "valid", outcome: "New product, saved as a draft", notices: [] });
    await run(a, preview.id);
    expect(theirs).toMatchObject({ title: "Urban Cup", vendor: "Urban Store" });
    expect(theirs.variants[0].price).toBe("999.00");
    expect(mine(a)).toHaveLength(1);

    // Deleted by the vendor: the same SKU makes a new product instead of bringing the deleted one back.
    const made = await rowOf("Cup A");
    await db.marketplaceProduct.update({ where: { id: made.id }, data: { deletedAt: new Date(), deletedBy: "test" } });
    expect((await upload(a, file([cup("A", { "URL handle": "my-cup-two" })]))).rows[0]).toMatchObject({ state: "valid", outcome: "New product, saved as a draft" });
  });

  it("the choice is made on the upload page and checked on the server", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const post = async (mode: string | null) => {
      const body = new FormData();
      body.set("file", new File([file([cup("A")])], "cups.csv", { type: "text/csv" }));
      if (mode !== null) body.set("mode", mode);
      try { return await uploadPage.action({ request: new Request("https://portal.test/portal/products/import", { method: "POST", headers: { Cookie: a.cookie }, body }), params: {}, context: {} } as never); } catch (e) { return (e as Response).headers.get("Location")!.split("/").pop()!; }
    };
    expect(await post("everything")).toEqual({ error: "Choose what to do with products you already have." });
    expect(await db.productImportJob.count({ where: { shop } })).toBe(0);
    const first = await post(null) as string; // an older page without the choice: the safe answer
    await importSettled(first);
    expect((await loadImport(db, a.scope, first))!.mode).toBe("overwrite");
    await run(a, first);
    const second = await post("add_new") as string;
    await importSettled(second);
    expect((await loadImport(db, a.scope, second))!).toMatchObject({ mode: "add_new", count: { new: 1, updates: 0 } });

    who.data = await uploadPage.loader({ request: new Request("https://portal.test/portal/products/import", { headers: { Cookie: a.cookie } }), params: {}, context: {} } as never);
    who.action = undefined;
    const page = renderToStaticMarkup(createElement(uploadPage.default));
    for (const part of ["Products in the file that you already have", "Overwrite my matching products", "Add everything as new products", 'name="mode" checked="" value="overwrite"', 'name="mode" value="add_new"', "Added as new products"]) expect(page).toContain(part);
    who.data = await jobPage.loader({ request: new Request(`https://portal.test/portal/products/import/${second}`, { headers: { Cookie: a.cookie } }), params: { jobId: second }, context: {} } as never);
    expect(renderToStaticMarkup(createElement(jobPage.default))).toContain("Uploaded with “Add everything as new products”");
  });
});

describe("the job", () => {
  it("carries on after a restart from where it was, without making anything twice; it can be stopped and started again", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const rows = Array.from({ length: 6 }, (_, i) => ({ Title: `Bowl ${i + 1}`, "URL handle": `bowl-${i + 1}`, Price: "10", Status: "draft" }));
    const preview = await upload(a, file(rows));
    expect(preview.valid).toBe(6);

    // The app stops after two products: the job says "running", four rows still wait, and nothing is working on it.
    await db.productImportJob.update({ where: { id: preview.id }, data: { state: "running", startedAt: new Date() } });
    await db.productImportRow.updateMany({ where: { jobId: preview.id, position: { gt: 2 } }, data: { state: "waiting" } });
    await db.productImportRow.updateMany({ where: { jobId: preview.id, position: { lte: 2 } }, data: { state: "created" } });
    await resumeImports(db, a.scope);
    await importSettled(preview.id);
    const done = (await loadImport(db, a.scope, preview.id))!;
    expect(done.state).toBe("done");
    expect(done.rows.map((r) => r.state)).toEqual(Array(6).fill("created"));
    expect([...store.products.values()].map((p) => p.title).sort()).toEqual(["Bowl 3", "Bowl 4", "Bowl 5", "Bowl 6"]);

    // Stopped before confirming, then checked again.
    const next = await upload(a, file([{ Title: "Bowl 7", "URL handle": "bowl-7", Price: "10", Status: "draft" }]));
    expect(await stopImport(db, a.me, next.id)).toEqual({ ok: true });
    expect((await loadImport(db, a.scope, next.id))!).toMatchObject({ state: "stopped", error: "You stopped this import." });
    expect(await confirmImport(db, a.me, next.id)).toMatchObject({ ok: false });
    expect(await restartImport(db, a.me, next.id)).toEqual({ ok: true });
    await importSettled(next.id);
    expect((await loadImport(db, a.scope, next.id))!.state).toBe("ready");

    // One import at a time for a vendor.
    await db.productImportJob.update({ where: { id: next.id }, data: { state: "running" } });
    expect(await startImport(db, a.me, { name: "x.csv", bytes: file([lamp()]) })).toMatchObject({ ok: false, error: expect.stringContaining("still running") });
    await db.productImportJob.update({ where: { id: next.id }, data: { state: "stopped" } });
  });

  it("takes a file of 5,000 products (each with variants), and counts products, not variants", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    expect(IMPORT_MAX_PRODUCTS).toBe(5000);
    const rows: Record<string, string>[] = [];
    for (let i = 1; i <= 5000; i++) {
      rows.push({ Title: `Bowl ${i}`, "URL handle": `bowl-${i}`, "Option1 name": "Order Quantity", "Option1 value": "5-49 units", Price: "10", Status: "draft" });
      rows.push({ "URL handle": `bowl-${i}`, "Option1 value": "50-99 units", Price: "9" });
      rows.push({ "URL handle": `bowl-${i}`, "Option1 value": "100+ units", Price: "8" });
    }
    const r = await startImport(db, a.me, { name: "five thousand.csv", bytes: file(rows) }); // 15,000 variant rows
    if (!r.ok) throw new Error(r.error);
    // The check of so many products takes minutes; here it is stopped once it has begun.
    expect(await stopImport(db, a.me, r.jobId)).toEqual({ ok: true });
    await importSettled(r.jobId);
    const job = (await loadImport(db, a.scope, r.jobId, { page: 100 }))!;
    expect(job).toMatchObject({ total: 5000, state: "stopped", pages: 100, page: 100 });
    expect(job.rows.at(-1)).toMatchObject({ position: 5000, row: 14999, title: "Bowl 5000" });
    expect(await db.productImportRow.count({ where: { jobId: r.jobId } })).toBe(5000);
    expect(store.products.size).toBe(0);
  }, 120_000);

  it("Shopify's daily limit on new variants stops the import where it is; it carries on another day without making anything twice", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const preview = await upload(a, file(Array.from({ length: 5 }, (_, i) => ({ Title: `Cup ${i + 1}`, "URL handle": `cup-${i + 1}`, Price: "10", Status: "draft" }))));
    store.fail("SetuProductSet", "variantLimit");
    expect(await confirmImport(db, a.me, preview.id)).toEqual({ ok: true });
    await importSettled(preview.id);
    const stopped = (await loadImport(db, a.scope, preview.id))!;
    expect(stopped).toMatchObject({ state: "stopped", failed: 0, error: expect.stringContaining("daily limit for new variants") });
    expect(stopped.created + stopped.waiting).toBe(5);
    expect(stopped.waiting).toBeGreaterThan(0);
    expect(store.products.size).toBe(stopped.created);
    // The product Shopify turned away is not left behind as a half-made line in the vendor's list.
    expect(await db.marketplaceProduct.count({ where: { shop, shopifyProductId: null } })).toBe(0);

    expect(await restartImport(db, a.me, preview.id)).toEqual({ ok: true });
    await importSettled(preview.id);
    expect((await loadImport(db, a.scope, preview.id))!).toMatchObject({ state: "done", created: 5, failed: 0, waiting: 0 });
    expect([...store.products.values()].map((p) => p.title).sort()).toEqual(["Cup 1", "Cup 2", "Cup 3", "Cup 4", "Cup 5"]);
  });

  it("when Setu Store can't reach Shopify the job stops with a plain message and can be started again", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    configureProductAdmin(async () => { throw new Error("no offline session"); });
    const r = await startImport(db, a.me, { name: "p.csv", bytes: file([lamp()]) });
    if (!r.ok) throw new Error(r.error);
    await importSettled(r.jobId);
    expect((await loadImport(db, a.scope, r.jobId))!).toMatchObject({ state: "stopped", error: expect.stringContaining("could not be reached") });
    configureProductAdmin(async () => store.graphql);
    expect(await restartImport(db, a.me, r.jobId)).toEqual({ ok: true });
    await importSettled(r.jobId);
    expect((await loadImport(db, a.scope, r.jobId))!).toMatchObject({ state: "ready", valid: 1 });

    // A product Shopify refuses during the import is reported on its own; the others go through.
    const two = await upload(a, file([lamp(), lamp({ Title: "Second Lamp", "URL handle": "second-lamp" })]));
    store.fail("SetuProductSet", "userError");
    const done = await run(a, two.id);
    expect(done).toMatchObject({ state: "done", created: 1, failed: 1 });
    // Products are imported side by side, so either of the two may be the one Shopify refused.
    expect(done.rows.map((x) => [x.state, x.messages[0]?.message ?? null]).sort()).toEqual([["created", null], ["failed", "Shopify did not accept the product: Shopify refused this"]]);
    expect(parseCsv((await errorReport(db, a.scope, two.id))!.csv).slice(1).map((l) => l.at(-1))).toEqual(["Shopify did not accept the product: Shopify refused this"]);
  });

  it("a long check outlives the app's access token: the token is renewed and no product is left out", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const cups = file(Array.from({ length: 12 }, (_, i) => ({ Title: `Cup ${i + 1}`, "URL handle": `cup-${i + 1}`, Price: "10", Status: "draft" })));
    // Each access token is good for five calls; after that Shopify answers 401, as it does for a token past its hour.
    let issued = 0;
    configureProductAdmin(async () => {
      issued++;
      let left = 5;
      return (async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (left-- <= 0) throw Object.assign(new Error("Received an error response (401 Unauthorized) from Shopify"), { response: { code: 401 } });
        return store.graphql(query, options);
      }) as typeof store.graphql;
    });
    const preview = await upload(a, cups);
    expect(preview).toMatchObject({ state: "ready", total: 12, valid: 12, invalid: 0 });
    expect(issued).toBeGreaterThan(1);
    expect(await run(a, preview.id)).toMatchObject({ state: "done", created: 12, failed: 0 });
    expect(store.products.size).toBe(12);

    // The client is also renewed by the clock, before Shopify has to refuse anything.
    issued = 0;
    configureProductAdmin(async () => { issued++; return store.graphql; }, { renewMs: 0 });
    const g = await productAdmin(shop);
    await g("query SetuProductHandle($handle: String!) { x }", { variables: { handle: "cup-1" } });
    await g("query SetuProductHandle($handle: String!) { x }", { variables: { handle: "cup-2" } });
    expect(issued).toBe(3);
    // A refusal that a new token does not cure is passed on, not retried for ever.
    configureProductAdmin(async () => (async () => { throw Object.assign(new Error("401"), { response: { code: 401 } }); }) as unknown as typeof store.graphql);
    await expect((await productAdmin(shop))("query X { x }")).rejects.toMatchObject({ response: { code: 401 } });
  });

  it("a product Shopify gives no answer for is tried again, never marked as wrong; if Shopify is gone the job stops and later carries on", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const cups = (n: number, from = 0) => file(Array.from({ length: n }, (_, i) => ({ Title: `Cup ${from + i + 1}`, "URL handle": `cup-${from + i + 1}`, Price: "10", Status: "draft", "Product category": "Home & Garden > Decor" })));
    configureImport({ retryMs: 1 });
    /** Shopify gives no answer about one product's address, for the first `times` askings. */
    const silentFor = (handle: string, times: number) => {
      let n = 0;
      configureProductAdmin(async () => (async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (/SetuProductHandle/.test(query) && options?.variables?.handle === handle && n++ < times) throw new Error("fetch failed");
        return store.graphql(query, options);
      }) as typeof store.graphql);
    };

    // One look-up fails three times over (all the tries of one call), and so does the first reading of the category tree.
    // Shopify answers otherwise, so the product gets a second go, and the category is asked for again.
    silentFor("cup-3", 3);
    store.fail("SetuCategoryChildren", "network", 3);
    expect(await upload(a, cups(7))).toMatchObject({ state: "ready", valid: 7, invalid: 0 });

    // Shopify stops answering part-way through the check.
    let answering = true, calls = 0;
    configureProductAdmin(async () => (async (query: string, options?: { variables?: Record<string, unknown> }) => {
      if (/SetuProductHandle/.test(query) && ++calls > 4) answering = false;
      if (!answering) throw new Error("fetch failed");
      return store.graphql(query, options);
    }) as typeof store.graphql);
    const r = await startImport(db, a.me, { name: "p.csv", bytes: cups(9, 100) });
    if (!r.ok) throw new Error(r.error);
    await importSettled(r.jobId);
    const stopped = (await loadImport(db, a.scope, r.jobId))!;
    expect(stopped).toMatchObject({ state: "stopped", invalid: 0, error: expect.stringContaining("lost its connection to Shopify") });
    expect(stopped.error).toContain("Check the file again");
    expect(stopped.valid).toBeGreaterThan(0);
    expect(stopped.valid + stopped.waiting).toBe(9);
    expect(await db.productImportRow.count({ where: { jobId: r.jobId, state: "invalid" } })).toBe(0);

    // Back again: the check takes up the products it had not reached, and the import makes each once.
    configureProductAdmin(async () => store.graphql);
    expect(await restartImport(db, a.me, r.jobId)).toEqual({ ok: true });
    await importSettled(r.jobId);
    expect((await loadImport(db, a.scope, r.jobId))!).toMatchObject({ state: "ready", valid: 9, invalid: 0, waiting: 0 });

    // The same during the import itself: nothing is marked as failed, and nothing is made twice.
    answering = true; calls = 0;
    configureProductAdmin(async () => (async (query: string, options?: { variables?: Record<string, unknown> }) => {
      if (/SetuProductSet/.test(query) && ++calls > 4) answering = false;
      if (!answering) throw new Error("fetch failed");
      return store.graphql(query, options);
    }) as typeof store.graphql);
    expect(await confirmImport(db, a.me, r.jobId)).toEqual({ ok: true });
    await importSettled(r.jobId);
    const half = (await loadImport(db, a.scope, r.jobId))!;
    expect(half).toMatchObject({ state: "stopped", failed: 0, error: expect.stringContaining("Carry on importing") });
    expect(half.created).toBeGreaterThan(0);
    expect(half.created + half.waiting).toBe(9);
    configureProductAdmin(async () => store.graphql);
    expect(await restartImport(db, a.me, r.jobId)).toEqual({ ok: true });
    await importSettled(r.jobId);
    expect((await loadImport(db, a.scope, r.jobId))!).toMatchObject({ state: "done", created: 9, failed: 0, waiting: 0 });
    expect([...store.products.values()].filter((p) => /^Cup 10\d$/.test(p.title)).map((p) => p.title).sort()).toEqual(Array.from({ length: 9 }, (_, i) => `Cup ${101 + i}`));

    // A product that alone gets no answer, three times over, while Shopify answers for the rest: it is reported, and the others go through.
    silentFor("cup-202", 1000);
    const one = await upload(a, cups(4, 200));
    expect(one).toMatchObject({ state: "ready", valid: 3, invalid: 1 });
    expect(one.rows.find((x) => x.state === "invalid")).toMatchObject({ title: "Cup 202", messages: [{ message: expect.stringMatching(/Shopify did not answer for this product after three tries/) }] });
    configureImport({});
  });

  it("reads the barcode column under the name Shopify's own export gives it", () => {
    const read = readImportFile("Handle,Title,Variant SKU,Variant Barcodes,Variant Price\r\nclay-lamp,Clay Lamp,CL-1,8901234500028,60\r\n");
    if (!read.ok) throw new Error(read.error);
    expect(read.cols.has("Barcodes")).toBe(true);
    expect(read.notes.join(" ")).not.toContain("Variant Barcodes");
  });

  it("test 7: only the vendor's own people with edit access can import, and an upload is the vendor's alone", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const job = await upload(a, file([lamp()]));

    // Another vendor: the upload does not exist for them.
    expect(await loadImport(db, u.scope, job.id)).toBeNull();
    expect(await errorReport(db, u.scope, job.id)).toBeNull();
    expect(await confirmImport(db, u.me, job.id)).toEqual({ ok: false, error: "This import was not found." });
    expect(await stopImport(db, u.me, job.id)).toMatchObject({ ok: false });
    expect(await listImports(db, u.scope)).toEqual([]);
    type Fn = (x: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
    const status = async (fn: unknown, path: string, cookie: string, params = {}, init: RequestInit = {}) => {
      try { await (fn as Fn)({ request: new Request("https://portal.test" + path, { ...init, headers: { Cookie: cookie } }), params, context: {} }); return 200; } catch (e) { if (e instanceof Response) return e.status; throw e; }
    };
    expect(await status(jobPage.loader, `/portal/products/import/${job.id}`, u.cookie, { jobId: job.id })).toBe(404);
    expect(await status(errorsPage.loader, `/portal/products/import/${job.id}/errors`, u.cookie, { jobId: job.id })).toBe(404);
    expect(await status(jobPage.loader, `/portal/products/import/${job.id}`, "", { jobId: job.id })).toBe(302);
    expect(await status(templatePage.loader, "/portal/products/import/template", "")).toBe(302);
    expect((await loadImport(db, a.scope, job.id))!.state).toBe("ready");

    // View access: can look, can't upload, confirm or stop.
    const added = await addStaff(db, a.me, { email: "viewer@ashnur.example", name: "Viewer", access: "view" });
    if (!added.ok) throw new Error(added.error);
    await resetPassword(db, await createInviteLink(db, added.userId, { shop }), PW, { shop });
    const s = await signIn(db, "viewer@ashnur.example", PW, { shop });
    if (!s.ok) throw new Error("viewer can't sign in");
    const id = await getIdentity(db, shop, s.token);
    const viewer = { shop, user: id!.user, vendor: id!.vendor! } as Me;
    expect(await startImport(db, viewer, { name: "x.csv", bytes: file([lamp()]) })).toMatchObject({ ok: false, error: expect.stringContaining("view access") });
    expect(await confirmImport(db, viewer, job.id)).toMatchObject({ ok: false, error: expect.stringContaining("view access") });
    expect(await status(jobPage.loader, `/portal/products/import/${job.id}`, cookieOf(s.token), { jobId: job.id })).toBe(200);

    // The uploader loses edit access while the import waits: it stops instead of running under their name.
    await db.vendorUser.update({ where: { id: a.me.user.id }, data: { status: "disabled" } }).catch(() => db.vendor.update({ where: { id: a.vendor.id }, data: { status: "paused" } }));
    await db.productImportJob.update({ where: { id: job.id }, data: { state: "running", startedAt: new Date() } });
    await db.productImportRow.updateMany({ where: { jobId: job.id }, data: { state: "waiting" } });
    await resumeImports(db, a.scope);
    await importSettled(job.id);
    expect((await loadImport(db, a.scope, job.id))!).toMatchObject({ state: "stopped", error: expect.stringContaining("can no longer change products") });
    expect(store.products.size).toBe(0);
  });

  it("the pages: upload through the real action, the preview page, and the template", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const body = new FormData();
    body.set("file", new File([file([diya(), diyaTier2, { Title: "", "URL handle": "x", Price: "1" }])], "my products.csv", { type: "text/csv" }));
    let location = "";
    try { await uploadPage.action({ request: new Request("https://portal.test/portal/products/import", { method: "POST", headers: { Cookie: a.cookie }, body }), params: {}, context: {} } as never); } catch (e) { location = (e as Response).headers.get("Location") ?? ""; }
    const jobId = location.split("/").pop()!;
    expect(location).toBe(`/portal/products/import/${jobId}`);
    await importSettled(jobId);

    who.data = await jobPage.loader({ request: new Request(`https://portal.test${location}`, { headers: { Cookie: a.cookie } }), params: { jobId }, context: {} } as never);
    const html = renderToStaticMarkup(createElement(jobPage.default));
    for (const part of ["my products.csv", "The file is checked. Nothing has been changed yet.", "Import 1 product", "New product, sent for approval", "Row 4, Title: Enter a title.", "Left out", "The Vendor column is not read.", "Error report"]) expect(html).toContain(part);

    // The page as plain HTML, to look at: .cache/portal-preview/product-import-preview.html
    mkdirSync(".cache/portal-preview", { recursive: true });
    writeFileSync(".cache/portal-preview/product-import-preview.html", `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${readFileSync("app/styles/portal.css", "utf8")}</style><body><main class="vp-main"><div class="vp-page">${html}</div></main>`);

    who.data = await uploadPage.loader({ request: new Request("https://portal.test/portal/products/import", { headers: { Cookie: a.cookie } }), params: {}, context: {} } as never);
    who.action = { error: "Choose a CSV or Excel file first." };
    const page = renderToStaticMarkup(createElement(uploadPage.default));
    for (const part of ["Import products from a CSV or Excel file", "Upload and check", "Template for Excel", "Template as CSV", "my products.csv", "Checked, waiting for you", "Choose a CSV or Excel file first.", ".xlsx", "Nothing is imported straight to Active"]) expect(page).toContain(part);

    // The template is itself a file that passes the check (its example pictures are placeholders).
    const template = await upload(a, Buffer.from(importTemplate(), "utf8"));
    expect(template.rows[0]).toMatchObject({ state: "valid", outcome: "New product, saved as a draft", title: "Example Brass Diya, set of 4" });
    const noFile = await uploadPage.action({ request: new Request("https://portal.test/portal/products/import", { method: "POST", headers: { Cookie: a.cookie }, body: new FormData() }), params: {}, context: {} } as never);
    expect(noFile).toEqual({ error: "Choose a CSV or Excel file first." });
  });
});
