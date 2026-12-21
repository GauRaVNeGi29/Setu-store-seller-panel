import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fill, setTexts, tm, tr } from "../app/lib/i18n/t";
import { CATALOG, clearLeftovers, ensureTexts, forgetTexts, resetTexts, saveTexts, textId, translationsPage, wordingProblem } from "../app/lib/i18n/texts.server";
import { MARKET_STATUS_LABEL } from "../app/lib/products/rules";
import { FIELD_LABEL } from "../app/lib/vendors/fields";
import { Status } from "../app/lib/portal/ui";
import { buildCatalog, CATALOG_FILE, catalogText } from "../scripts/portal-texts";

/**
 * Language / Translations: the team's own wording for the Vendor Panel's
 * written text. Shop = PORTAL_SHOP from vitest.config.ts, so the real portal
 * pages can be used.
 */

const who: { email: string } = { email: "team@setustore.test" };
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: "seller-panel-dev.myshopify.com", onlineAccessInfo: { associated_user: { email: who.email } } }, admin: { graphql: async () => new Response("{}") } }) },
}));

const signupPage = await import("../app/routes/portal_.signup");
const translationsRoute = await import("../app/routes/app.translations");
const root = await import("../app/root");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const other = "another-store.myshopify.com";
const ADMIN = "admin:team@setustore.test";
const base = "https://portal.test";

async function cleanup() {
  await db.portalText.deleteMany({ where: { shop: { in: [shop, other] } } });
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop: { in: [shop, other] } } });
  forgetTexts();
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

const keyOf = (text: string) => {
  const e = CATALOG.entries.find((x) => x.text === text);
  if (!e) throw new Error(`not in the list: ${text}`);
  return e.key;
};
const post = (path: string, fields: Record<string, string>) => new Request(base + path, { method: "POST", body: new URLSearchParams(fields) });
const args = (request: Request) => ({ request, params: {}, context: {} }) as never;

describe("the list of texts", () => {
  it("is up to date with the code (run `npm run texts` after changing a text)", () => {
    expect(fs.readFileSync(CATALOG_FILE, "utf8")).toBe(catalogText(buildCatalog()));
  });

  it("has every section, a unique key per text, and no text twice", () => {
    const ids = CATALOG.sections.map((s) => s.id);
    expect(ids).toEqual(["menu", "dashboard", "orders", "products", "bulk", "import", "earnings", "reviews", "account", "signin", "shared"]);
    expect(new Set(CATALOG.entries.map((e) => e.key)).size).toBe(CATALOG.entries.length);
    expect(new Set(CATALOG.entries.map((e) => e.text)).size).toBe(CATALOG.entries.length);
    expect(CATALOG.entries.every((e) => ids.includes(e.section) && e.key.startsWith(`${e.section}.`) && e.text === e.text.trim() && e.text.length > 0)).toBe(true);
    for (const s of ids) expect(CATALOG.entries.some((e) => e.section === s)).toBe(true);
    expect(CATALOG.entries.length).toBeGreaterThan(1000);
  });

  it("holds the panel's wording, not its data or its file formats", () => {
    const texts = new Set(CATALOG.entries.map((e) => e.text));
    // labels, buttons, hints, empty states, messages
    for (const t of ["My orders", "Brand name", "Save & submit for approval", "No orders yet", "Enter your brand name.", "Send for approval", "The two passwords don't match."]) expect(texts.has(t)).toBe(true);
    // import file columns, option names written to Shopify, suggested brand values: not wording
    for (const t of ["Product image URL", "Option1 value", "Order Quantity", "Women owned", "Verified buyer"]) expect(texts.has(t)).toBe(false);
  });
});

describe("tr()", () => {
  it("shows the built-in text until the team writes its own, and fills in values", () => {
    expect(tr("My orders")).toBe("My orders");
    expect(tr("Page {page} of {pages}", { page: 2, pages: 5 })).toBe("Page 2 of 5");
    setTexts({ "My orders": "Meine Bestellungen", "Page {page} of {pages}": "Seite {page}/{pages}", "Empty": "" });
    expect(tr("My orders")).toBe("Meine Bestellungen");
    expect(tr("Page {page} of {pages}", { page: 2, pages: 5 })).toBe("Seite 2/5");
    expect(tr("Empty")).toBe("Empty"); // an empty wording never blanks a text
    expect(tr("Something else")).toBe("Something else");
    expect(fill("{a} and {b}", { a: "x" })).toBe("x and {b}"); // a value that isn't given stays as written
    expect(tm("Active")).toBe("Active");
  });

  it("reaches texts kept in constants and shared components", () => {
    setTexts({ "Brand name": "Label name", Active: "On sale", "Requires approval": "Being checked" });
    expect(FIELD_LABEL.displayName).toBe("Label name");
    expect(MARKET_STATUS_LABEL.active).toBe("On sale");
    expect(renderToString(createElement(Status, { value: "requires_approval" }))).toContain("Being checked");
    setTexts(null);
    expect(FIELD_LABEL.displayName).toBe("Brand name");
    expect(JSON.parse(JSON.stringify(MARKET_STATUS_LABEL)).active).toBe("Active");
  });
});

describe("saving the team's wording", () => {
  it("saves a wording, shows it on the page, and puts the built-in text back when emptied", async () => {
    const key = keyOf("My orders");
    expect(await saveTexts(db, shop, { [key]: "  All   my orders " }, ADMIN)).toMatchObject({ ok: true, changed: 1 });
    let page = await translationsPage(db, shop);
    expect(page.texts.find((t) => t.key === key)).toMatchObject({ text: "My orders", own: "All my orders" });
    expect(page.changed).toBe(1);
    expect(page.sections.find((s) => s.id === "orders")!.changed + page.sections.find((s) => s.id === "shared")!.changed).toBe(1);
    expect(page.updatedBy).toBe("team@setustore.test");
    expect((await ensureTexts(db, shop)).texts).toEqual({ "My orders": "All my orders" });
    expect(tr("My orders")).toBe("All my orders");

    // the same wording again changes nothing; the built-in wording or an empty box removes it
    expect(await saveTexts(db, shop, { [key]: "All my orders" }, ADMIN)).toMatchObject({ ok: true, changed: 0, message: "Nothing was changed." });
    expect(await saveTexts(db, shop, { [key]: "My orders" }, ADMIN)).toMatchObject({ ok: true, changed: 1 });
    expect(await db.portalText.count({ where: { shop } })).toBe(0);
    await ensureTexts(db, shop);
    expect(tr("My orders")).toBe("My orders");
    await saveTexts(db, shop, { [key]: "Orders" }, ADMIN);
    expect(await saveTexts(db, shop, { [key]: "" }, ADMIN)).toMatchObject({ ok: true, changed: 1 });
    page = await translationsPage(db, shop);
    expect(page.changed).toBe(0);
    expect((await db.auditLog.findMany({ where: { shop, action: "settings.portal_texts_updated" } })).length).toBe(4);
  });

  it("refuses a value the text does not have, a wording that is too long, and an unknown key; then nothing is saved", async () => {
    const withValue = CATALOG.entries.find((e) => e.text === "Page {page} of {pages}")!;
    const plain = keyOf("My orders");
    const r = await saveTexts(db, shop, { [withValue.key]: "Seite {seite} von {pages}", [plain]: "Orders {n}", "orders.no_such_key": "x", [keyOf("Brand name")]: "Label" }, ADMIN);
    expect(r).toMatchObject({ ok: false, error: "3 texts need a second look. Nothing was saved." });
    if (r.ok) throw new Error("unreachable");
    expect(r.errors[withValue.key]).toBe("{seite} is not a value of this text. It can use {page}, {pages}.");
    expect(r.errors[plain]).toContain("has no values to fill in");
    expect(r.errors["orders.no_such_key"]).toContain("no longer part of the Vendor Panel");
    expect(await db.portalText.count({ where: { shop } })).toBe(0);
    expect(wordingProblem("Save", "x".repeat(1001))).toContain("1,000 characters");
    // leaving a value out, or moving it, is allowed
    expect(await saveTexts(db, shop, { [withValue.key]: "{pages} pages, this is {page}" }, ADMIN)).toMatchObject({ ok: true, changed: 1 });
    await ensureTexts(db, shop);
    expect(tr("Page {page} of {pages}", { page: 1, pages: 3 })).toBe("3 pages, this is 1");
  });

  it("is kept per store, and a section or everything can go back to the built-in wording", async () => {
    await saveTexts(db, shop, { [keyOf("My orders")]: "Orders", [keyOf("Enter your brand name.")]: "Tell us your brand.", [keyOf("Good morning")]: "Namaste" }, ADMIN);
    await saveTexts(db, other, { [keyOf("My orders")]: "Other store's orders" }, ADMIN);
    expect((await ensureTexts(db, shop)).texts["My orders"]).toBe("Orders");
    expect(await resetTexts(db, shop, "dashboard", ADMIN)).toMatchObject({ ok: true, changed: 1 });
    expect(await resetTexts(db, shop, "nowhere", ADMIN)).toMatchObject({ ok: false });
    expect((await translationsPage(db, shop)).changed).toBe(2);
    expect(await resetTexts(db, shop, null, ADMIN)).toMatchObject({ ok: true, changed: 2 });
    expect(await db.portalText.count({ where: { shop } })).toBe(0);
    expect(await db.portalText.count({ where: { shop: other } })).toBe(1);
  });

  it("keeps wording for a text the code no longer has out of the panel, and lets the team remove it", async () => {
    await db.portalText.create({ data: { shop, id: textId("An old heading"), source: "An old heading", value: "Mine", updatedBy: ADMIN } });
    await saveTexts(db, shop, { [keyOf("My orders")]: "Orders" }, ADMIN);
    expect((await ensureTexts(db, shop)).texts).toEqual({ "My orders": "Orders" });
    const page = await translationsPage(db, shop);
    expect(page.leftovers).toEqual([{ id: textId("An old heading"), source: "An old heading", value: "Mine" }]);
    expect(await clearLeftovers(db, shop, ADMIN)).toMatchObject({ ok: true, changed: 1 });
    expect(await db.portalText.count({ where: { shop } })).toBe(1);
  });
});

describe("in the Vendor Panel and the app", () => {
  it("a message from the server uses the team's wording on the very next request", async () => {
    const fields = { name: "Asha Verma", email: "asha@looms.example", phone: "+91 98765 43210", password: "Strong-test-password-1" };
    const before = (await signupPage.action(args(post("/portal/signup", fields)))) as { errors: Record<string, string> };
    expect(before.errors).toEqual({ brandName: "Enter your brand name." });
    await saveTexts(db, shop, { [keyOf("Enter your brand name.")]: "Tell us the name of your brand." }, ADMIN);
    const after = (await signupPage.action(args(post("/portal/signup", fields)))) as { errors: Record<string, string> };
    expect(after.errors).toEqual({ brandName: "Tell us the name of your brand." });
  });

  it("the page sends the browser only the changed texts, with a version that moves when they change", async () => {
    const first = await root.loader();
    expect(first).toEqual({ texts: {}, version: "0.0" });
    await saveTexts(db, shop, { [keyOf("My orders")]: "Orders" }, ADMIN);
    const second = await root.loader();
    expect(second.texts).toEqual({ "My orders": "Orders" });
    expect(second.version).not.toBe(first.version);
  });

  it("the Language / Translations page: lists, saves, reports problems and resets", async () => {
    const page = (await translationsRoute.loader(args(new Request(base + "/app/translations")))) as Awaited<ReturnType<typeof translationsPage>> & { servesPortal: boolean };
    expect(page.servesPortal).toBe(true);
    expect(page.texts.length).toBe(CATALOG.entries.length);
    expect(page.sections.map((s) => s.title)).toContain("Login / Registration");

    const key = keyOf("Sign out");
    const saved = await translationsRoute.action(args(post("/app/translations", { intent: "save", texts: JSON.stringify({ [key]: "Log out" }) })));
    expect(saved).toMatchObject({ intent: "save", ok: true, changed: 1 });
    expect((await db.portalText.findFirstOrThrow({ where: { shop } })).updatedBy).toBe(ADMIN);

    const bad = await translationsRoute.action(args(post("/app/translations", { intent: "save", texts: JSON.stringify({ [key]: "Log {out}" }) })));
    expect(bad).toMatchObject({ ok: false, errors: { [key]: expect.stringContaining("no values to fill in") } });
    expect(await translationsRoute.action(args(post("/app/translations", { intent: "save", texts: "not json" })))).toMatchObject({ ok: false });
    expect(await translationsRoute.action(args(post("/app/translations", { intent: "save", texts: "[1]" })))).toMatchObject({ ok: false });

    expect(await translationsRoute.action(args(post("/app/translations", { intent: "reset", section: "all" })))).toMatchObject({ ok: true, changed: 1 });
    expect(await db.portalText.count({ where: { shop } })).toBe(0);
    expect(await translationsRoute.action(args(post("/app/translations", { intent: "nope" })))).toMatchObject({ ok: false });
  });
});
