import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, getIdentity, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { confirmImport, importSettled, loadImport, startImport, stopImport } from "../app/lib/products/import.server";
import { applyMapping, checkMapping, modify, pictureUrls, valueProblem, type ColumnMap } from "../app/lib/products/mapping";
import { deletePreset, listPresets, loadMapping, remapImport, saveMapping, suggestMapping } from "../app/lib/products/mapping.server";
import { configureProductAdmin, resetVendorReads } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import type { Me } from "../app/lib/products/vendor.server";
import { writeXlsx } from "../app/lib/products/xlsx.server";
import { fakeProductStore } from "./helpers/fake-products";

/**
 * Product import, the matching step: a file with the seller's own column
 * names is matched to product fields, values can be changed on the way in,
 * and the result goes through the import as it is. Shopify is a stand-in.
 */

const who = vi.hoisted(() => ({ data: null as unknown, action: undefined as unknown }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode }) => h("a", { href: to, ...rest }, children);
  const form = ({ children, ...rest }: { children?: ReactNode }) => h("form", rest, children);
  return { ...(await original<typeof import("react-router")>()), useLoaderData: () => who.data, useActionData: () => who.action, useNavigation: () => ({ state: "idle" }), useRevalidator: () => ({ state: "idle", revalidate() {} }), Link: link, Form: form };
});
const uploadPage = await import("../app/routes/portal.products.import._index");
const jobPage = await import("../app/routes/portal.products.import.$jobId");
const mapPage = await import("../app/routes/portal.products.import.$jobId_.map");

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
  return { vendor, cookie: `${COOKIE_NAME}=${encodeURIComponent(r.token)}`, me: { shop, user: id!.user, vendor: id!.vendor! } as Me, scope: { shop, vendorId: vendor.id } };
}
type Owner = Awaited<ReturnType<typeof owner>>;
const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.map((v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")).join("\r\n") + "\r\n", "utf8");
/** The matching page's form: a field per column, by position, and the changes to its values. */
const formOf = (fields: Record<number, string>, extra: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [i, field] of Object.entries(fields)) f.set(`f${i}`, field);
  for (const [k, v] of Object.entries(extra)) f.set(k, v);
  return f;
};
const mine = (a: Owner) => [...store.products.values()].filter((p) => p.vendor === a.vendor.vendorName);

// A supplier's price list: its own column names, one row per variant, the name repeated, two picture columns, stock as words.
const SUPPLIER = [
  ["Item Name", "Details", "Code", "Colour", "MRP", "Wholesale Price", "Available", "Photo 1", "Photo 2", "Brand", "Remarks"],
  ["Brass Bell", "<p>Hand cast.</p>", "BB-01", "Gold", "₹1,200.00", "800", "Yes", "https://pics.supplier.example/bell-gold.jpg", "https://pics.supplier.example/bell-side.jpg", "Someone Else", "fast seller"],
  ["Brass Bell", "", "BB-02", "Antique", "₹1,200.00", "850", "No", "", "", "Someone Else", ""],
  ["Clay Cup", "<p>Thrown by hand.</p>", "CC-01", "", "150", "99.5", "12", "https://pics.supplier.example/cup.jpg", "", "Someone Else", ""],
];
const SUPPLIER_FIELDS = { 0: "Title", 1: "Description", 2: "SKU", 3: "Option1 value", 4: "Compare-at price", 5: "Price", 6: "Inventory quantity", 7: "Product image URL", 8: "Product image URL" };

describe("the rules (shared by the page and the server)", () => {
  it("changes values on the way in: text before and after, a percentage on prices, Yes/No to stock", () => {
    expect(modify(" BB-01 ", "text", { before: "SUP1-", after: "-X" })).toBe("SUP1-BB-01-X");
    expect(modify("", "text", { before: "SUP1-" })).toBe(""); // an empty cell stays empty
    expect(modify("₹1,200.00", "money")).toBe("1200.00");
    expect(modify("Rs. 800", "money", { percent: 10 })).toBe("880.00");
    expect(modify("99.5", "money", { percent: -5 })).toBe("94.53");
    expect(modify("call us", "money", { percent: 10 })).toBe("call us"); // left for the check to report
    expect([modify("Yes", "stock", { yesQty: 25 }), modify("out of stock", "stock", { yesQty: 25 }), modify("12", "stock", { yesQty: 25 }), modify("7.0", "stock"), modify("Yes", "stock")]).toEqual(["25", "0", "12", "7", "Yes"]);
    expect(modify("D00014 MK/1P", "handle")).toBe("d00014-mk-1p");
    expect(pictureUrls("https://a.example/1.jpg, https://a.example/2.jpg | https://a.example/3.jpg\nhttps://a.example/4.jpg")).toHaveLength(4);
    expect(pictureUrls("https://a.example/a,b.jpg")).toEqual(["https://a.example/a,b.jpg"]);

    expect([valueProblem("880.00", "money"), valueProblem("call us", "money"), valueProblem("Yes", "stock"), valueProblem("1.5", "stock"), valueProblem("http://a.example/1.jpg", "image"), valueProblem("", "money")])
      .toEqual([null, "This is not a number.", expect.stringContaining("Yes means"), "This is not a whole number.", expect.stringContaining("https://"), null]);
  });

  it("says what is wrong with a matching: no title, two columns on one field, options out of order", () => {
    const m = (fields: string[]): ColumnMap[] => fields.map((field, i) => ({ source: `Col ${i + 1}`, field }));
    expect(checkMapping(m(["Price", "SKU"])).errors).toEqual(["No column is matched to Title. Choose the column that holds the product name."]);
    expect(checkMapping(m(["Title", "Price", "Price"])).errors).toEqual(["“Col 2” and “Col 3” are both matched to Price. Keep one, and set the other to “Don't import”."]);
    expect(checkMapping(m(["Title", "Option2 value"])).errors[0]).toContain("Option 2 values but none to Option 1 values");
    expect(checkMapping(m(["Title", "Option1 name"])).errors[0]).toContain("Option 1 name but none to Option 1 values");
    expect(checkMapping(m(["Title", "Vendor"])).errors[0]).toContain("not a field a column can be matched to");
    expect(checkMapping(m(["Title", "Product image URL", "Product image URL", "Price", "SKU"]))).toEqual({ errors: [], warnings: [] });
    expect(checkMapping(m(["Title"])).warnings).toHaveLength(2); // no price, and nothing but the name to find products by
    expect(checkMapping(m(["URL handle", "Price"])).warnings[0]).toContain("can only update products you already have");
  });

  it("guesses a matching from the column names, and rewrites the file into the import's own columns", () => {
    const guess = suggestMapping(SUPPLIER[0]);
    expect(guess.map((c) => c.field)).toEqual(["Title", "Description", "SKU", "Option1 value", "Compare-at price", "Price", "Inventory quantity", "Product image URL", "Product image URL", "", ""]);
    expect(suggestMapping(["Handle", "Variant SKU", "Product Code", "Price", "Selling Price", "Vendor"]).map((c) => c.field)).toEqual(["URL handle", "SKU", "", "Price", "", ""]);

    const out = applyMapping(SUPPLIER, Object.entries(SUPPLIER_FIELDS).map(([i, field]) => ({ source: SUPPLIER[0][Number(i)], field, ...(field === "SKU" ? { mod: { before: "SUP1-" } } : field === "Inventory quantity" ? { mod: { yesQty: 25 } } : {}) })));
    expect(out[0]).toEqual(["Title", "Description", "SKU", "Price", "Compare-at price", "Inventory quantity", "Option1 value", "Product image URL", "Option1 name"]);
    expect(out[1]).toEqual(["Brass Bell", "<p>Hand cast.</p>", "SUP1-BB-01", "800", "1200.00", "25", "Gold", "https://pics.supplier.example/bell-gold.jpg | https://pics.supplier.example/bell-side.jpg", "Colour"]);
    // The second row repeats the name: with an option column matched it is a further variant, so the name is left out.
    expect(out[2]).toEqual(["", "", "SUP1-BB-02", "850", "1200.00", "0", "Antique", "", "Colour"]);
    expect(out[3].slice(0, 3)).toEqual(["Clay Cup", "<p>Thrown by hand.</p>", "SUP1-CC-01"]);
    expect(applyMapping([["A"], [""], ["x"]], [{ source: "A", field: "Title" }])).toEqual([["Title"], [""], ["x"]]); // rows keep their places
  });
});

describe("importing a file with the seller's own columns", () => {
  it("upload → match → check → import: the mapped file goes through the import as it is, with the changes applied", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const up = await startImport(db, a.me, { name: "supplier list.csv", bytes: csv(SUPPLIER) });
    expect(up).toMatchObject({ ok: true, mapping: true });
    const jobId = (up as { jobId: string }).jobId;
    // Waiting for its columns: nothing has been read into products, nothing is running, the store is untouched.
    expect(await db.productImportJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ state: "mapping", total: 0 });
    expect(await db.productImportRow.count({ where: { jobId } })).toBe(0);
    expect(store.calls).toHaveLength(0);

    const page = (await loadMapping(db, a.scope, jobId))!;
    expect(page).toMatchObject({ fileName: "supplier list.csv", rows: 3, headers: SUPPLIER[0], filledFrom: null, presets: [] });
    expect(page.sample[0][0]).toBe("Brass Bell");
    expect(page.columns.find((c) => c.source === "Wholesale Price")).toEqual({ source: "Wholesale Price", field: "Price" });

    const saved = await saveMapping(db, a.me, jobId, formOf(SUPPLIER_FIELDS, { before2: "SUP1-", percent5: "10", yes6: "25", saveAs: "Supplier price list" }));
    expect(saved).toEqual({ ok: true });
    await importSettled(jobId);
    const preview = (await loadImport(db, a.scope, jobId))!;
    expect(preview).toMatchObject({ state: "ready", total: 2, count: { new: 2, updates: 0 }, invalid: 0, mapped: true, canRemap: true });
    expect(preview.notes.join(" ")).toContain("These columns of your file are not imported: Brand, Remarks.");
    expect(preview.rows.map((r) => [r.row, r.title])).toEqual([[2, "Brass Bell"], [4, "Clay Cup"]]);
    expect(mine(a)).toHaveLength(0); // the check changed nothing

    expect(await confirmImport(db, a.me, jobId)).toEqual({ ok: true });
    await importSettled(jobId);
    expect((await loadImport(db, a.scope, jobId))!).toMatchObject({ state: "done", created: 2, failed: 0, canRemap: false });
    const bell = mine(a).find((p) => p.title === "Brass Bell")!, cup = mine(a).find((p) => p.title === "Clay Cup")!;
    expect(bell.vendor).toBe("Ashnur"); // never the file's "Brand"
    expect(bell.options).toMatchObject([{ name: "Colour", values: ["Gold", "Antique"] }]);
    expect(bell.variants.map((v) => [v.sku, v.price, v.compareAtPrice, v.quantity])).toEqual([["SUP1-BB-01", "880.00", "1200.00", 25], ["SUP1-BB-02", "935.00", "1200.00", 0]]);
    expect(bell.media).toHaveLength(2);
    expect(cup.variants.map((v) => [v.sku, v.price, v.quantity])).toEqual([["SUP1-CC-01", "109.45", 12]]);
    expect(cup.status).toBe("DRAFT"); // nothing is imported as Active: it waits for approval like any import
    // The kept file is gone once the import has started.
    expect(await db.productImportUpload.count({ where: { jobId } })).toBe(0);
  });

  it("a saved matching fills itself in for the next file with the same columns, can be used on another, and is the vendor's alone", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const first = await startImport(db, a.me, { name: "one.csv", bytes: csv(SUPPLIER) }) as { jobId: string };
    expect(await saveMapping(db, a.me, first.jobId, formOf(SUPPLIER_FIELDS, { before2: "SUP1-", yes6: "25", saveAs: "  Supplier   price list " }))).toEqual({ ok: true });
    await importSettled(first.jobId);
    expect((await listPresets(db, a.scope)).map((p) => p.name)).toEqual(["Supplier price list"]);
    expect(await listPresets(db, u.scope)).toEqual([]);

    // Next month's file, same columns (an Excel workbook this time): filled in, changes and all.
    const next = await startImport(db, a.me, { name: "two.xlsx", bytes: Buffer.from(writeXlsx([SUPPLIER[0], ["Iron Hook", "", "IH-01", "", "90", "60", "Yes", "", "", "", ""]])) }) as { jobId: string };
    const page = (await loadMapping(db, a.scope, next.jobId))!;
    expect(page.filledFrom).toBe("Supplier price list");
    expect(page.columns[2]).toEqual({ source: "Code", field: "SKU", mod: { before: "SUP1-" } });
    expect(page.columns[6]).toEqual({ source: "Available", field: "Inventory quantity", mod: { yesQty: 25 } });
    // The other vendor's upload of the same columns gets the guess, not this vendor's matching.
    const theirs = await startImport(db, u.me, { name: "theirs.csv", bytes: csv(SUPPLIER) }) as { jobId: string };
    expect((await loadMapping(db, u.scope, theirs.jobId))!).toMatchObject({ filledFrom: null, presets: [] });
    expect(await loadMapping(db, u.scope, next.jobId)).toBeNull();
    expect(await saveMapping(db, u.me, next.jobId, formOf(SUPPLIER_FIELDS))).toEqual({ ok: false, errors: ["This upload is not waiting for its columns to be matched."] });

    // Saving under the same name saves over it; deleting is for the vendor's own.
    expect(await saveMapping(db, a.me, next.jobId, formOf({ 0: "Title", 5: "Price" }, { saveAs: "Supplier price list" }))).toEqual({ ok: true });
    await importSettled(next.jobId);
    const [preset] = await listPresets(db, a.scope);
    expect(preset.columns.filter((c) => c.field).map((c) => c.field)).toEqual(["Title", "Price"]);
    expect(await deletePreset(db, u.me, preset.id)).toMatchObject({ ok: false });
    expect(await deletePreset(db, a.me, preset.id)).toEqual({ ok: true });
    expect(await listPresets(db, a.scope)).toEqual([]);
  });

  it("refuses a matching that can't work, on the server, and keeps the upload waiting", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const { jobId } = await startImport(db, a.me, { name: "s.csv", bytes: csv(SUPPLIER) }) as { jobId: string };
    const errorsOf = async (f: FormData) => { const r = await saveMapping(db, a.me, jobId, f); return r.ok ? [] : r.errors; };
    expect(await errorsOf(formOf({ 5: "Price" }))).toEqual(["No column is matched to Title. Choose the column that holds the product name."]);
    expect(await errorsOf(formOf({ 0: "Title", 4: "Price", 5: "Price" }))).toEqual([expect.stringContaining("“MRP” and “Wholesale Price” are both matched to Price")]);
    expect(await errorsOf(formOf({ 0: "Title", 9: "Vendor" }))).toEqual(["“Vendor” is not a field a column can be matched to."]);
    expect(await errorsOf(formOf({ 0: "Title", 5: "Price" }, { percent5: "ten" }))).toEqual([expect.stringContaining("enter a percentage between -99 and 1000")]);
    expect(await errorsOf(formOf({ 0: "Title", 6: "Inventory quantity" }, { yes6: "-4" }))).toEqual([expect.stringContaining("whole number")]);
    expect(await errorsOf(formOf({ 0: "Title", 2: "SKU" }, { before2: "x".repeat(41) }))).toEqual([expect.stringContaining("longer than 40 characters")]);
    // A change that does not belong to the field is not taken (a percentage on a SKU).
    expect(await db.productImportJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ state: "mapping", mapping: null });
    expect(await db.productImportRow.count({ where: { jobId } })).toBe(0);

    // Without options matched, two rows with one name are one product written twice: the import's own check says so.
    expect(await saveMapping(db, a.me, jobId, formOf({ 0: "Title", 5: "Price", 6: "Inventory quantity" }, { percent0: "50" }))).toEqual({ ok: true });
    await importSettled(jobId);
    const preview = (await loadImport(db, a.scope, jobId))!;
    expect(preview.rows.map((r) => r.state)).toEqual(["invalid", "invalid", "valid"]);
    expect(preview.rows[0].messages[0]).toMatchObject({ row: 2, column: "Inventory quantity" }); // "Yes" is not a number: "Yes means" was left empty
    expect(preview.rows[1].messages[0].message).toContain("already appears on row 2");
    expect((await db.productImportJob.findUniqueOrThrow({ where: { id: jobId } })).mapping).toEqual(expect.arrayContaining([{ source: "Item Name", field: "Title" }]));

    // So the seller goes back, matches the option column and the stock words, and the same upload passes.
    expect(await remapImport(db, a.me, jobId)).toEqual({ ok: true });
    expect((await loadMapping(db, a.scope, jobId))!.columns[5]).toEqual({ source: "Wholesale Price", field: "Price" }); // as last matched
    expect(await saveMapping(db, a.me, jobId, formOf(SUPPLIER_FIELDS, { yes6: "10" }))).toEqual({ ok: true });
    await importSettled(jobId);
    expect((await loadImport(db, a.scope, jobId))!).toMatchObject({ state: "ready", total: 2, invalid: 0, count: { new: 2, updates: 0 } });
  });

  it("a file in Shopify's own columns is checked straight away, and its columns can still be matched by hand before it is imported", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const up = await startImport(db, a.me, { name: "std.csv", bytes: csv([["Title", "URL handle", "Price", "Status", "Our Code"], ["Clay Lamp", "clay-lamp", "60", "draft", "CL-9"]]) });
    expect(up).toMatchObject({ ok: true });
    expect((up as { mapping?: boolean }).mapping).toBeUndefined();
    const jobId = (up as { jobId: string }).jobId;
    await importSettled(jobId);
    expect((await loadImport(db, a.scope, jobId))!).toMatchObject({ state: "ready", mapped: false, canRemap: true, notes: ["This column is not read: Our Code."] });
    expect(await loadMapping(db, a.scope, jobId)).toBeNull(); // not waiting for its columns

    expect(await remapImport(db, a.me, jobId)).toEqual({ ok: true });
    const page = (await loadMapping(db, a.scope, jobId))!;
    expect(page.columns.map((c) => c.field)).toEqual(["Title", "URL handle", "Price", "Status", ""]);
    expect(await saveMapping(db, a.me, jobId, formOf({ 0: "Title", 1: "URL handle", 2: "Price", 3: "Status", 4: "SKU" }))).toEqual({ ok: true });
    await importSettled(jobId);
    expect(await confirmImport(db, a.me, jobId)).toEqual({ ok: true });
    await importSettled(jobId);
    expect(mine(a).map((p) => [p.title, p.handle, p.variants[0].sku, p.variants[0].price])).toEqual([["Clay Lamp", "clay-lamp", "CL-9", "60.00"]]);
    // Once it has started there is no going back to the columns.
    expect(await remapImport(db, a.me, jobId)).toMatchObject({ ok: false });
  });

  it("the pages: the upload leads to the matching page, which shows the columns, the examples and the warnings; cancelling ends the upload", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const body = new FormData();
    body.set("file", new File([csv(SUPPLIER)], "supplier list.csv", { type: "text/csv" }));
    let location = "";
    try { await uploadPage.action({ request: new Request("https://portal.test/portal/products/import", { method: "POST", headers: { Cookie: a.cookie }, body }), params: {}, context: {} } as never); } catch (e) { location = (e as Response).headers.get("Location")!; }
    expect(location).toMatch(/^\/portal\/products\/import\/[a-z0-9]+\/map$/);
    const jobId = location.split("/").at(-2)!;
    const call = async (page: { loader: unknown; action: unknown }, kind: "loader" | "action", path: string, form?: FormData) => {
      try { return await (page[kind] as (x: unknown) => Promise<unknown>)({ request: new Request(`https://portal.test${path}`, { method: form ? "POST" : "GET", headers: { Cookie: a.cookie }, body: form }), params: { jobId }, context: {} }); } catch (e) { return (e as Response).headers.get("Location"); }
    };
    // The upload's own page sends the seller to the matching page while the columns wait.
    expect(await call(jobPage, "loader", `/portal/products/import/${jobId}`)).toBe(location);

    who.data = await call(mapPage, "loader", location);
    who.action = { errors: ["No column is matched to Title. Choose the column that holds the product name."] };
    const html = renderToStaticMarkup(createElement(mapPage.default));
    for (const part of ["Match the columns of supplier list.csv", "3 rows and 11 columns", "Wholesale Price", "Brass Bell · Clay Cup", "Don&#x27;t import", "MSRP (compare-at price)", "Raise or lower by %", "means this many in stock",
      "The option is named “Colour”.", "This is a word, not a quantity", "1200.00", "Save this matching for next time", "Check the file", "Cancel this upload", "No column is matched to Title", "9 of 11 columns are matched", 'name="f5"']) expect(html).toContain(part);
    expect(html).not.toContain("Saved matchings"); // none saved yet

    // The form as the page posts it; then the upload's page offers the way back.
    expect(await call(mapPage, "action", location, formOf(SUPPLIER_FIELDS, { intent: "save", yes6: "5" }))).toBe(`/portal/products/import/${jobId}`);
    await importSettled(jobId);
    who.data = await call(jobPage, "loader", `/portal/products/import/${jobId}`);
    who.action = undefined;
    const job = renderToStaticMarkup(createElement(jobPage.default));
    for (const part of ["Change the column matching", "You matched this file&#x27;s columns yourself", "Import 2 products"]) expect(job).toContain(part);
    expect(await call(jobPage, "action", `/portal/products/import/${jobId}`, formOf({}, { intent: "remap" }))).toBe(location);
    expect(await call(mapPage, "action", location, formOf({}, { intent: "cancel" }))).toBe("/portal/products/import");
    expect(await db.productImportJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ state: "stopped" });
    expect(await call(mapPage, "loader", location)).toBe(`/portal/products/import/${jobId}`); // no longer waiting: back to its own page
    expect(mine(a)).toHaveLength(0);
    expect(await stopImport(db, a.me, jobId)).toMatchObject({ ok: false });
  });
});
