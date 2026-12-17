import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME, createInviteLink, createTeamHandoff, getIdentity, resetPassword, signIn, signUp } from "../app/lib/portal/auth.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import { addStaff } from "../app/lib/vendors/team.server";
import { blankForm, variantsFor, type ProductForm } from "../app/lib/products/form";
import { cleanDescription } from "../app/lib/products/html.server";
import { fillIndex } from "../app/lib/products/index.server";
import { configureProductAdmin, resetVendorReads, vendorReadSettled } from "../app/lib/products/portal.server";
import { APP_NAMESPACE, CUSTOM_ID_KEY, STATUS_KEY, configureProductCalls, configureUploadPost, resetChannelCache } from "../app/lib/products/shopify.server";
import { applyForm, deleteMyProduct, isVideoLink, loadMyProduct, moveMyProduct, movesFor, saveMyProduct, uploadTicket, type Me } from "../app/lib/products/vendor.server";
import { ONLINE, RINGS, fakeProductStore } from "./helpers/fake-products";

/**
 * Vendor products, step 3: the product form. Checks, what needs approval,
 * the status moves, delete, pictures, and that none of it reaches another
 * vendor's product. Shopify is a stand-in; pages are the real loaders and
 * actions with real sign-in cookies. Shop = PORTAL_SHOP from vitest.config.ts.
 */

const who = vi.hoisted(() => ({ data: null as unknown, action: undefined as unknown }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode }) => h("a", { href: to, ...rest }, children);
  const form = ({ children, ...rest }: { children?: ReactNode }) => h("form", rest, children);
  return {
    ...(await original<typeof import("react-router")>()),
    useLoaderData: () => who.data, useActionData: () => who.action, useSubmit: () => () => {}, useNavigation: () => ({ state: "idle" }),
    useBlocker: () => ({ state: "unblocked" }), useRevalidator: () => ({ state: "idle", revalidate() {} }), Link: link, Form: form,
  };
});
const newPage = await import("../app/routes/portal.products.new");
const editPage = await import("../app/routes/portal.products.$productId");
const listPage = await import("../app/routes/portal.products._index");
const uploadPage = await import("../app/routes/portal.products.upload");
const categoriesPage = await import("../app/routes/portal.products.categories");
const teamView = await import("../app/routes/portal_.view");

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const PW = "Strong-test-password-1";
const ctx = { shop };
let store = fakeProductStore();
let posted: { url: string; fields: string[] }[] = [];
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
  posted = [];
  configureProductAdmin(async () => store.graphql);
  configureUploadPost(async (url, init) => { posted.push({ url, fields: [...init.body.keys()] }); return { ok: true, status: 204 }; });
  resetChannelCache();
  resetVendorReads();
});
afterAll(async () => {
  configureProductAdmin(null);
  configureUploadPost(null);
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
async function viewer(o: Me, email: string) {
  const added = await addStaff(db, o, { email, name: "Viewer", access: "view" });
  if (!added.ok) throw new Error(added.error);
  expect(await resetPassword(db, await createInviteLink(db, added.userId, ctx), PW, ctx)).toEqual({ ok: true });
  const s = await signIn(db, email, PW, ctx);
  if (!s.ok) throw new Error("viewer can't sign in");
  const id = await getIdentity(db, shop, s.token);
  return { cookie: cookieOf(s.token), me: { shop, user: id!.user, vendor: id!.vendor! } as Me };
}

type Fn = (a: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
async function run(fn: unknown, request: Request, params: Record<string, string> = {}) {
  try {
    return { data: (await (fn as Fn)({ request, params, context: {} })) as Record<string, unknown>, status: 200, location: null as string | null };
  } catch (e) {
    if (e instanceof Response) return { data: {} as Record<string, unknown>, response: e, status: e.status, location: e.headers.get("Location") };
    throw e;
  }
}
const get = (path: string, cookie: string) => new Request("https://portal.test" + path, { headers: { Cookie: cookie } });
const post = (path: string, cookie: string, fields: Record<string, string>) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request("https://portal.test" + path, { method: "POST", headers: { Cookie: cookie }, body });
};
const token = (n: number) => `tok${String(n).padStart(4, "0")}abcdefghijklmnopqrstu`;

/** A filled-in form for a new product with two quantity tiers. */
function candle(over: Partial<ProductForm> = {}): ProductForm {
  const options = [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }];
  const base = blankForm();
  return {
    ...base, title: "Ribbed Pillar Candle", descriptionHtml: "<p>Hand poured.</p>", descriptionTouched: true, productType: "Pillar Candle", tags: ["Candles", "B2B"], hsCode: "340600",
    options, variants: variantsFor(options, base.variants).map((v, i) => ({ ...v, price: i === 0 ? "330" : "300.00", compareAtPrice: i === 0 ? "400" : "", sku: "ASH-PIL-01", quantity: "50", weight: "250" })),
    ...over,
  };
}
const rowOf = (id: string) => db.marketplaceProduct.findUniqueOrThrow({ where: { id } });
const inStore = (id: bigint | null) => store.products.get(`gid://shopify/Product/${id}`)!;
const subs = (productId: string) => db.productSubmission.findMany({ where: { productId }, orderBy: { number: "asc" } });
const sets = () => store.callsOf("SetuProductSet");
const lastInput = () => sets().at(-1)!.variables.input as { status: string; vendor: string; variants: Record<string, unknown>[]; files: Record<string, unknown>[]; descriptionHtml: string };

/** A product that is on sale already (made in Shopify admin, then read into the index). */
async function liveProduct(a: Awaited<ReturnType<typeof owner>>) {
  const p = store.seed(
    { title: "Brass Diya", vendor: "Ashnur", productType: "Diya", descriptionHtml: '<p>Solid brass.</p><iframe src="https://www.youtube.com/embed/x"></iframe>', options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }],
      media: [{ id: "gid://shopify/MediaImage/900", alt: "Front", url: "https://cdn.example/diya.jpg", type: "IMAGE" }] },
    [
      { sku: "ASH-DIYA", price: "240.00", quantity: 40, item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "741999", cost: "110.00", weight: { value: 300, unit: "GRAMS" } } },
      { sku: "ASH-DIYA", price: "220.00", quantity: 60, item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "IN", harmonizedSystemCode: "741800", cost: "110.00", weight: { value: 300, unit: "GRAMS" } } },
    ],
  );
  await fillIndex(db, store.graphql, shop, "test");
  const row = await db.marketplaceProduct.findFirstOrThrow({ where: { shop, title: "Brass Diya" } });
  const page = await loadMyProduct(db, store.graphql, a.me, row.id);
  return { p, row, form: page.form, version: page.version };
}

describe("checks on the form", () => {
  const ctxOf = (vendorId = "v1") => ({ vendorId, productTypes: [] as string[], managed: new Set<string>() });

  it("names each entry that needs a second look", () => {
    const f = candle({ title: "  ", handle: "Brass Diya!", hsCode: "12", countryOfOrigin: "India", tags: ["x".repeat(256)] });
    f.variants[0].price = "abc"; f.variants[1].price = ""; f.variants[0].compareAtPrice = "-4"; f.variants[0].quantity = "1.5"; f.variants[1].weight = "heavy";
    f.options.push({ name: "order quantity", values: ["a"] });
    const r = applyForm(null, f, ctxOf());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toMatchObject({
      title: "Enter a title.", handle: expect.stringContaining("small letters"), hsCode: "An HS code is 6 to 13 digits.", countryOfOrigin: "Choose a country from the list.", tags: "A tag can be up to 255 characters.",
      "variant.0.price": "Enter a price like 325 or 325.50.", "variant.1.price": "Enter a price.", "variant.0.compareAtPrice": expect.stringContaining("MSRP"),
      "variant.0.quantity": "Enter stock as a whole number, 0 or more.", "variant.1.weight": "Enter a weight like 250 or 0.25.", "option.1": "Two options have the same name.",
    });
  });

  it("limits: three options, 2,048 variants, every option value in use, no two variants alike", () => {
    const four = candle(); four.options = [1, 2, 3, 4].map((n) => ({ name: `O${n}`, values: ["a"] }));
    expect((applyForm(null, four, ctxOf()) as { errors: Record<string, string> }).errors.options).toBe("A product can have up to 3 options.");

    const unused = candle(); unused.options[0].values.push("100+ units");
    expect((applyForm(null, unused, ctxOf()) as { errors: Record<string, string> }).errors["option.0"]).toContain("No variant uses “100+ units”");

    const twice = candle(); twice.variants[1].options = ["5-49 units"];
    expect((applyForm(null, twice, ctxOf()) as { errors: Record<string, string> }).errors["variant.1"]).toBe("Two variants have the same options.");

    const many = candle(); many.options = [{ name: "N", values: Array.from({ length: 2049 }, (_, i) => `v${i}`) }]; many.variants = variantsFor(many.options, []).map((v) => ({ ...v, price: "1" }));
    expect((applyForm(null, many, ctxOf()) as { errors: Record<string, string> }).errors.variants).toContain("2,048");

    const good = applyForm(null, candle(), ctxOf());
    expect(good.ok && good.after.variants.map((v) => [v.options[0], v.price, v.compareAtPrice, v.quantity, v.hsCode, v.weight])).toEqual([["5-49 units", "330.00", "400.00", 50, "340600", 250], ["50-99 units", "300.00", null, 50, "340600", 250]]);
  });

  it("the description is cleaned: text, lists, links and pictures stay; scripts, handlers, frames and styles go", () => {
    const dirty = '<h1>Big</h1><p onclick="x()" style="color:red">Hello <b>there</b> <a href="javascript:alert(1)">bad</a> <a href="https://setustore.com" target="_blank">ok</a></p><script>alert(1)</script><iframe src="https://evil.example"></iframe><img src="http://x.example/a.png" onerror="x()"><img src="https://cdn.example/a.png" alt="A"><ul><li>One</li></ul><form><input></form>';
    const clean = cleanDescription(dirty);
    expect(clean).toBe('<h2>Big</h2><p>Hello <b>there</b> <a>bad</a> <a href="https://setustore.com" target="_blank" rel="noopener noreferrer">ok</a></p><img /><img src="https://cdn.example/a.png" alt="A" /><ul><li>One</li></ul>');
    for (const gone of ["script", "onclick", "onerror", "javascript:", "iframe", "style", "<form", "<input"]) expect(clean).not.toContain(gone);
    const r = applyForm(null, candle({ descriptionHtml: dirty }), ctxOf());
    expect(r.ok && r.after.descriptionHtml).toBe(clean);
  });

  it("the type list is the team's: a type outside it is refused, the product's present type is kept", () => {
    const types = { ...ctxOf(), productTypes: ["Pillar Candle", "Diya"] };
    expect(applyForm(null, candle(), types).ok).toBe(true);
    expect((applyForm(null, candle({ productType: "Anything" }), types) as { errors: Record<string, string> }).errors.productType).toBe("Choose a product type from the list.");
  });

  it("a picture needs this server's ticket for this vendor; a video must be a YouTube or Vimeo link", () => {
    const url = "https://uploads.shopify.example/staged/1/a.png";
    const pic = (ticket: string | null) => candle({ media: [{ id: null, url, ticket, preview: null, alt: "", kind: "IMAGE" }] });
    expect(applyForm(null, pic(uploadTicket("v1", url)), ctxOf("v1")).ok).toBe(true);
    for (const bad of [null, "f".repeat(64), uploadTicket("v2", url), uploadTicket("v1", url + "x")]) {
      expect((applyForm(null, pic(bad), ctxOf("v1")) as { errors: Record<string, string> }).errors["media.0"]).toContain("did not finish uploading");
    }
    // An address typed straight into the request, with no upload behind it:
    expect(applyForm(null, candle({ media: [{ id: null, url: "https://evil.example/x.png", ticket: null, preview: null, alt: "", kind: "IMAGE" }] }), ctxOf()).ok).toBe(false);
    expect(["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://youtu.be/dQw4w9WgXcQ", "https://vimeo.com/123456"].every(isVideoLink)).toBe(true);
    expect(["http://youtube.com/watch?v=abcdef", "https://evil.example/youtube.com/watch?v=abcdef", "javascript:alert(1)", "https://vimeo.com/abc"].some(isVideoLink)).toBe(false);
  });
});

describe("a new product", () => {
  it("Save as draft: created in Shopify as Draft, unpublished, under the vendor's own name; nothing is sent to the team", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const r = await run(newPage.action, post("/portal/products/new", a.cookie, { intent: "draft", token: token(1), form: JSON.stringify({ ...candle(), vendor: "Urban Store", status: "ACTIVE", collections: ["gid://shopify/Collection/1"] }) }));
    expect(r.location).toBe(`/portal/products/${token(1)}?done=created`);
    const row = await rowOf(token(1));
    expect(row).toMatchObject({ status: "draft", shopifyStatus: "DRAFT", vendorId: a.vendor.id, title: "Ribbed Pillar Candle", everApproved: false, syncState: "in_step", source: "panel", published: false, variantCount: 2 });
    const p = inStore(row.shopifyProductId);
    expect(p).toMatchObject({ vendor: "Ashnur", status: "DRAFT", productType: "Pillar Candle", collections: [] });
    expect([...p.published]).toEqual([]);
    expect(p.metafields.get(`${APP_NAMESPACE}.${CUSTOM_ID_KEY}`)).toBe(row.id);
    expect(p.metafields.get(`${APP_NAMESPACE}.${STATUS_KEY}`)).toBe("draft");
    expect(p.variants.map((v) => [v.price, v.quantity, v.item.harmonizedSystemCode])).toEqual([["330.00", 50, "340600"], ["300.00", 50, "340600"]]);
    expect(await subs(row.id)).toEqual([]);
    expect((await db.auditLog.findMany({ where: { shop, action: { startsWith: "product." } } })).map((l) => [l.action, l.actor])).toEqual([["product.created", "portal:nusrat@ashnur.example"]]);
  });

  it("Save & submit: waits for the team as submission 1, still Draft in Shopify", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const r = await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(2), form: candle(), intent: "submit" });
    expect(r).toMatchObject({ ok: true, status: "requires_approval", message: "Saved and sent to Setu Store for approval." });
    const row = await rowOf(token(2));
    expect(row).toMatchObject({ status: "requires_approval", shopifyStatus: "DRAFT" });
    expect(inStore(row.shopifyProductId).status).toBe("DRAFT");
    expect(inStore(row.shopifyProductId).metafields.get(`${APP_NAMESPACE}.${STATUS_KEY}`)).toBe("requires_approval");
    const [s] = await subs(row.id);
    expect(s).toMatchObject({ number: 1, kind: "new", decision: "waiting", submittedBy: "nusrat@ashnur.example", waitingKey: row.id, changes: [] });
    expect((s.copy as { title: string }).title).toBe("Ribbed Pillar Candle");
    expect((await db.auditLog.findMany({ where: { shop }, orderBy: { at: "asc" } })).map((l) => l.action).filter((x) => x.startsWith("product."))).toEqual(["product.created", "product.submitted"]);
  });

  it("the same form sent twice makes one product", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const save = () => saveMyProduct(db, store.graphql, a.me, { id: null, token: token(3), form: candle(), intent: "draft" });
    expect((await save()).ok).toBe(true);
    expect((await save()).ok).toBe(true);
    expect(store.products.size).toBe(1);
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(1);
    // Someone else's token is not a way in.
    const u = await owner("Urban Store", "owner@urban.example");
    expect(await saveMyProduct(db, store.graphql, u.me, { id: null, token: token(3), form: candle({ title: "Hijack" }), intent: "draft" })).toMatchObject({ ok: false });
    expect([...store.products.values()][0]).toMatchObject({ title: "Ribbed Pillar Candle", vendor: "Ashnur" });
  });

  it("refused by Shopify: nothing is left behind. Not reached: the entries are kept and the next save still makes one product", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    store.fail("SetuProductSet", "userError");
    const refused = await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(4), form: candle(), intent: "draft" });
    expect(refused).toMatchObject({ ok: false, error: "Shopify did not accept the product: Shopify refused this" });
    expect(await db.marketplaceProduct.count({ where: { shop } })).toBe(0);

    store.fail("SetuProductSet", "network", 3);
    const lost = await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(5), form: candle({ title: "Typed once" }), intent: "submit" });
    expect(lost).toMatchObject({ ok: false, error: expect.stringContaining("could not be reached") });
    expect(await rowOf(token(5))).toMatchObject({ status: "draft", shopifyProductId: null, syncState: "failed" });
    expect(await subs(token(5))).toEqual([]); // nothing is recorded that Shopify did not confirm

    const page = await run(editPage.loader, get(`/portal/products/${token(5)}`, a.cookie), { productId: token(5) });
    const p = (page.data as { p: { form: ProductForm; notSaved: string; saved: boolean } }).p;
    expect(p).toMatchObject({ saved: false, notSaved: "Your last save did not reach the store." });
    expect(p.form.title).toBe("Typed once");

    const again = await run(editPage.action, post(`/portal/products/${token(5)}`, a.cookie, { intent: "submit", version: "1", form: JSON.stringify(p.form) }), { productId: token(5) });
    expect(again.data).toMatchObject({ ok: true });
    expect(store.products.size).toBe(1);
    expect(await rowOf(token(5))).toMatchObject({ status: "requires_approval", syncState: "in_step", syncError: null, pendingChange: null });
  });
});

describe("editing a product that is on sale", () => {
  it("a new title, price, MSRP or stock goes live at once: no status change, nothing for the team, and only the changed stock is written", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const form = structuredClone(live.form);
    form.title = "Brass Diya, large"; form.variants[0].price = "250"; form.variants[0].compareAtPrice = "300"; form.variants[1].quantity = "75";
    (form.variants[0] as unknown as { cost: string }).cost = "1";
    const r = await run(editPage.action, post(`/portal/products/${live.row.id}`, a.cookie, { intent: "submit", version: String(live.version), form: JSON.stringify(form) }), { productId: live.row.id });
    expect(r.data).toMatchObject({ ok: true, message: "Saved. Your changes are live." });

    const p = inStore(live.row.shopifyProductId);
    expect(p).toMatchObject({ status: "ACTIVE", title: "Brass Diya, large" });
    expect([...p.published]).toEqual([ONLINE]);
    expect(p.variants.map((v) => [v.price, v.compareAtPrice, v.quantity])).toEqual([["250.00", "300.00", 40], ["220.00", null, 75]]);
    const sent = lastInput();
    expect(sent.status).toBe("ACTIVE");
    expect(sent.variants.map((v) => "inventoryQuantities" in v)).toEqual([false, true]); // stock the vendor did not touch is never overwritten
    // The description was not touched in the editor, so it is exactly as it was, frame and all.
    expect(sent.descriptionHtml).toContain("<iframe");
    // Cost per item has no field in the form; what Shopify holds stays, and a cost slipped into the request is ignored.
    expect(p.variants.map((v) => v.item.cost)).toEqual(["110.00", "110.00"]);
    // Each variant kept its own HS code: the form's one answer was not changed, so it was not spread over them.
    expect(p.variants.map((v) => v.item.harmonizedSystemCode)).toEqual(["741999", "741800"]);

    expect(await rowOf(live.row.id)).toMatchObject({ status: "active", title: "Brass Diya, large", version: live.version + 1 });
    expect(await subs(live.row.id)).toEqual([]);
    const log = await db.auditLog.findFirstOrThrow({ where: { shop, action: "product.updated" } });
    expect((log.detail as { fields: string[] }).fields).toEqual(expect.arrayContaining(["Title", "Price of 5-49 units", "Compare-at price of 5-49 units"]));
  });

  it("any other change is written and taken off sale in the same call, and waits for the team with what changed", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const form = structuredClone(live.form);
    form.descriptionHtml = "<p>Solid brass, hand finished.</p>"; form.descriptionTouched = true; form.variants[0].price = "250";
    const before = sets().length;
    const r = await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: live.version, form, intent: "submit" });
    expect(r).toMatchObject({ ok: true, status: "requires_approval", message: expect.stringContaining("off sale until it is approved") });
    expect(sets().length).toBe(before + 1); // one call: the old and the new version are never live together
    expect(lastInput().status).toBe("DRAFT");
    expect(store.callsOf("SetuProductStatus")).toHaveLength(0);
    expect(inStore(live.row.shopifyProductId)).toMatchObject({ status: "DRAFT", descriptionHtml: "<p>Solid brass, hand finished.</p>" });

    const row = await rowOf(live.row.id);
    expect(row).toMatchObject({ status: "requires_approval", shopifyStatus: "DRAFT", everApproved: true });
    // What was live is kept as the approved version, to compare with and to restore.
    expect((row.approvedCopy as { descriptionHtml: string }).descriptionHtml).toContain("Solid brass.</p><iframe");
    expect(row.approvedFingerprint).toMatch(/^[a-f0-9]{32}$/);
    const [s] = await subs(row.id);
    expect(s).toMatchObject({ number: 1, kind: "edit", decision: "waiting" });
    expect((s.changes as { field: string }[]).map((c) => c.field)).toEqual(expect.arrayContaining(["Description", "Price of 5-49 units"]));

    // While it waits, another save brings the same submission up to date; there is never a second one waiting.
    const page = await loadMyProduct(db, store.graphql, a.me, row.id);
    const more = structuredClone(page.form); more.tags = ["Brass"];
    expect(await saveMyProduct(db, store.graphql, a.me, { id: row.id, version: page.version, form: more, intent: "submit" })).toMatchObject({ ok: true, status: "requires_approval", message: "Saved. Setu Store will review this version." });
    const after = await subs(row.id);
    expect(after).toHaveLength(1);
    expect((after[0].changes as { field: string }[]).map((c) => c.field)).toContain("Tags");
  });

  it("Save as draft takes it off sale; the vendor can never set a product Active", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const r = await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: live.version, form: { ...live.form, status: "active" }, intent: "draft" });
    expect(r).toMatchObject({ ok: true, status: "draft", message: "Saved as a draft. The product is off sale." });
    expect(inStore(live.row.shopifyProductId).status).toBe("DRAFT");

    // Asking for Active directly is not an action that exists.
    for (const to of ["active", "disapproved", "archived", "ACTIVE"]) {
      const res = await run(editPage.action, post(`/portal/products/${live.row.id}`, a.cookie, { intent: "move", to }), { productId: live.row.id });
      expect(res.status).toBe(400);
    }
    expect(inStore(live.row.shopifyProductId).status).toBe("DRAFT");
    expect((await rowOf(live.row.id)).status).toBe("draft");
  });

  it("a save from an old copy of the page is refused, and nothing is written", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const first = structuredClone(live.form); first.variants[0].price = "260";
    expect((await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: live.version, form: first, intent: "submit" })).ok).toBe(true);
    const calls = sets().length;
    const second = structuredClone(live.form); second.title = "Overwritten?";
    const r = await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: live.version, form: second, intent: "submit" });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("changed since you opened it") });
    expect(sets().length).toBe(calls);
    expect(inStore(live.row.shopifyProductId).title).toBe("Brass Diya");
  });

  it("ids must be this product's own; stock set by the vendor's own store is left alone", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const other = store.seed({ title: "Someone else's", vendor: "Urban Store", media: [{ id: "gid://shopify/MediaImage/777", alt: null, url: "https://cdn.example/u.jpg", type: "IMAGE" }] }, [{ sku: "URB-1" }]);
    const forged = structuredClone(live.form);
    forged.variants[0].id = other.variants[0].id; forged.media.push({ id: "gid://shopify/MediaImage/777", url: "", ticket: null, preview: null, alt: "", kind: "IMAGE" });
    const calls = sets().length;
    const r = await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: live.version, form: forged, intent: "submit" });
    expect(r.ok).toBe(false);
    expect((r as { errors: Record<string, string> }).errors).toMatchObject({ "variant.0": expect.stringContaining("not one of this product's"), "media.1": expect.stringContaining("not one of this product's") });
    expect(sets().length).toBe(calls);

    // The stock connection manages the first variant: its figure in the form is ignored.
    const v0 = BigInt(live.p.variants[0].id.split("/").pop()!);
    await db.variantMapping.create({ data: { shop, vendorId: a.vendor.id, status: "approved", setuVariantId: v0, setuInventoryItemId: 1n, setuTitle: "Brass Diya", vendorVariantId: 1n, vendorInventoryItemId: 1n, vendorTitle: "Brass Diya", matchMethod: "sku", confidence: 100 } });
    const page = await loadMyProduct(db, store.graphql, a.me, live.row.id);
    expect(page.managed).toEqual([live.p.variants[0].id]);
    const f = structuredClone(page.form); f.variants[0].quantity = "999"; f.variants[1].quantity = "61";
    expect((await saveMyProduct(db, store.graphql, a.me, { id: live.row.id, version: page.version, form: f, intent: "submit" })).ok).toBe(true);
    expect(inStore(live.row.shopifyProductId).variants.map((v) => v.quantity)).toEqual([40, 61]);
  });
});

describe("after the team's decision", () => {
  it("a disapproved product shows the reason, is sent again as a new submission, and the earlier one stays as it was", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(6), form: candle(), intent: "submit" });
    // The team disapproves (step 4 builds the page; here the records are set as it will set them).
    await db.productSubmission.updateMany({ where: { productId: token(6) }, data: { decision: "disapproved", reason: "Photos are too dark.", decidedAt: new Date(), decidedBy: "team@setustore.test", waitingKey: null } });
    await db.marketplaceProduct.update({ where: { id: token(6) }, data: { status: "disapproved" } });

    const page = await run(editPage.loader, get(`/portal/products/${token(6)}`, a.cookie), { productId: token(6) });
    const d = page.data as { p: { reason: string; status: string; form: ProductForm; version: number; history: { decision: string; reason: string | null }[] }; moves: { to: string; label: string }[] };
    expect(d.p).toMatchObject({ status: "disapproved", reason: "Photos are too dark." });
    expect(d.moves).toEqual([{ to: "requires_approval", label: "Submit for approval" }]);
    who.data = d; who.action = undefined;
    const html = renderToStaticMarkup(createElement(editPage.default));
    expect(html).toContain("Setu Store did not approve this product");
    expect(html).toContain("Photos are too dark.");
    expect(html).toContain("Review history");
    expect(html).toContain("Save &amp; submit for approval");
    // The page as plain HTML, to look at: .cache/portal-preview/product-edit.html
    mkdirSync(".cache/portal-preview", { recursive: true });
    writeFileSync(".cache/portal-preview/product-edit.html", `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${readFileSync("app/styles/portal.css", "utf8")}</style><body><main class="vp-main"><div class="vp-page">${html}</div></main>`);

    // Saving it as a draft keeps the decision in view.
    const f = structuredClone(d.p.form); f.title = "Ribbed Pillar Candle, brighter photos";
    expect(await saveMyProduct(db, store.graphql, a.me, { id: token(6), version: d.p.version, form: f, intent: "draft" })).toMatchObject({ ok: true, status: "disapproved" });
    const again = await loadMyProduct(db, store.graphql, a.me, token(6));
    expect(await saveMyProduct(db, store.graphql, a.me, { id: token(6), version: again.version, form: again.form, intent: "submit" })).toMatchObject({ ok: true, status: "requires_approval" });
    const all = await subs(token(6));
    expect(all.map((s) => [s.number, s.kind, s.decision, s.reason])).toEqual([[1, "new", "disapproved", "Photos are too dark."], [2, "resubmission", "waiting", null]]);
  });

  it("status moves: off sale and Unlisted at once, back to Active only by asking; a waiting product can be withdrawn", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const id = live.row.id;
    const move = async (to: string) => (await run(editPage.action, post(`/portal/products/${id}`, a.cookie, { intent: "move", to }), { productId: id })).data;
    expect(movesFor({ status: "active", contentApproved: true, saved: true }).map((m) => m.label)).toEqual(["Make Unlisted", "Move to Draft"]);

    expect(await move("unlisted")).toMatchObject({ ok: true });
    expect(inStore(live.row.shopifyProductId).status).toBe("UNLISTED");
    expect((await rowOf(id)).status).toBe("unlisted");

    expect(await move("requires_approval")).toMatchObject({ ok: true, message: "Sent to Setu Store for approval." });
    expect(inStore(live.row.shopifyProductId).status).toBe("DRAFT");
    expect(await subs(id)).toMatchObject([{ number: 1, kind: "status_request", decision: "waiting" }]);
    expect(await move("unlisted")).toMatchObject({ ok: false, error: "Only an Active product can be made Unlisted." });

    expect(await move("draft")).toMatchObject({ ok: true, message: "Withdrawn. The product is a draft again." });
    expect(await subs(id)).toMatchObject([{ decision: "withdrawn", waitingKey: null }]);
    expect((await rowOf(id)).status).toBe("draft");
    expect((await db.auditLog.findMany({ where: { shop, action: { in: ["product.status_changed", "product.submitted"] } }, orderBy: { at: "asc" } })).map((l) => [(l.detail as { from: string }).from, (l.detail as { to: string }).to]))
      .toEqual([["active", "unlisted"], ["unlisted", "requires_approval"], ["requires_approval", "draft"]]);

    // An Active product with unapproved content cannot be Unlisted (it could only get there by a change made outside the panel).
    expect(movesFor({ status: "active", contentApproved: false, saved: true }).map((m) => m.to)).toEqual(["draft"]);
  });

  it("delete: a product never approved is deleted for good; one that was on sale is archived and hidden", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(7), form: candle(), intent: "submit" });
    const fresh = await rowOf(token(7));
    const gone = await run(editPage.action, post(`/portal/products/${token(7)}`, a.cookie, { intent: "delete" }), { productId: token(7) });
    expect(gone.location).toBe("/portal/products?done=deleted");
    expect(store.products.has(`gid://shopify/Product/${fresh.shopifyProductId}`)).toBe(false);
    expect(await db.marketplaceProduct.count({ where: { id: token(7) } })).toBe(0);

    const live = await liveProduct(a);
    expect(await deleteMyProduct(db, store.graphql, a.me, live.row.id)).toMatchObject({ ok: true, status: "archived" });
    expect(inStore(live.row.shopifyProductId).status).toBe("ARCHIVED"); // still in Shopify: orders and reviews keep their links
    expect(await rowOf(live.row.id)).toMatchObject({ status: "archived", deletedBy: "nusrat@ashnur.example" });
    const list = (await run(listPage.loader, get("/portal/products", a.cookie))).data as { total: number; deleted: boolean };
    expect(list.total).toBe(0);
    expect((await run(editPage.loader, get(`/portal/products/${live.row.id}`, a.cookie), { productId: live.row.id })).status).toBe(404);
    expect((await db.auditLog.findMany({ where: { shop, action: "product.deleted" } })).length).toBe(2);
  });
});

describe("who may do what", () => {
  it("another vendor's product is not found: to read, save, move or delete, through the pages or directly", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const u = await owner("Urban Store", "owner@urban.example");
    const live = await liveProduct(a);
    const id = live.row.id;
    const writes = () => store.calls.filter((c) => /ProductSet|ProductStatus|ProductDelete|Publish|ProductFields/.test(c.op)).length;
    const before = writes();

    expect((await run(editPage.loader, get(`/portal/products/${id}`, u.cookie), { productId: id })).status).toBe(404);
    const tries: Record<string, string>[] = [{ intent: "submit", version: String(live.version), form: JSON.stringify({ ...live.form, title: "Taken over" }) }, { intent: "move", to: "draft" }, { intent: "delete" }];
    for (const fields of tries) {
      expect((await run(editPage.action, post(`/portal/products/${id}`, u.cookie, fields), { productId: id })).status).toBe(404);
    }
    expect(await saveMyProduct(db, store.graphql, u.me, { id, version: live.version, form: live.form, intent: "draft" })).toMatchObject({ ok: false, notFound: true });
    expect(await moveMyProduct(db, store.graphql, u.me, id, "draft")).toMatchObject({ ok: false, notFound: true });
    expect(await deleteMyProduct(db, store.graphql, u.me, id)).toMatchObject({ ok: false, notFound: true });
    await expect(loadMyProduct(db, store.graphql, u.me, id)).rejects.toThrow();
    for (const bad of ["", "nope", "../etc", "' OR 1=1 --"]) expect((await run(editPage.loader, get("/portal/products/x", u.cookie), { productId: bad })).status).toBe(404);
    expect(writes()).toBe(before);
    expect(inStore(live.row.shopifyProductId)).toMatchObject({ title: "Brass Diya", status: "ACTIVE", vendor: "Ashnur" });

    // A product in this vendor's list whose Vendor in Shopify is now someone else's: refused, and written down.
    inStore(live.row.shopifyProductId).vendor = "Urban Store";
    expect(await saveMyProduct(db, store.graphql, a.me, { id, version: live.version, form: live.form, intent: "draft" })).toMatchObject({ ok: false, notFound: true });
    expect(await moveMyProduct(db, store.graphql, a.me, id, "draft")).toMatchObject({ ok: false, notFound: true });
    expect(await deleteMyProduct(db, store.graphql, a.me, id)).toMatchObject({ ok: false, notFound: true });
    expect(writes()).toBe(before);
    expect(await db.auditLog.count({ where: { shop, action: "product.refused" } })).toBe(1);
  });

  it("staff with view access and the team's read-only view can open a product but change nothing", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const live = await liveProduct(a);
    const id = live.row.id;
    const v = await viewer(a.me, "viewer@ashnur.example");
    const writes = () => store.calls.filter((c) => /ProductSet|ProductStatus|ProductDelete|Staged/.test(c.op)).length;
    const before = writes();

    const page = await run(editPage.loader, get(`/portal/products/${id}`, v.cookie), { productId: id });
    expect(page.data).toMatchObject({ readOnly: expect.stringContaining("view access"), moves: [] });
    who.data = page.data; who.action = undefined;
    const html = renderToStaticMarkup(createElement(editPage.default));
    expect(html).toContain("<fieldset class=\"vp-pform-body\" disabled=\"\">");
    expect(html).not.toContain("vp-savebar");
    expect(html).not.toContain("Yes, delete it");
    expect((await run(newPage.loader, get("/portal/products/new", v.cookie))).location).toBe("/portal/products");
    expect(((await run(listPage.loader, get("/portal/products", v.cookie))).data as { canAdd: boolean }).canAdd).toBe(false);

    const denied = expect.stringContaining("view access");
    expect((await run(editPage.action, post(`/portal/products/${id}`, v.cookie, { intent: "draft", version: String(live.version), form: JSON.stringify(live.form) }), { productId: id })).data).toMatchObject({ ok: false, error: denied });
    expect((await run(editPage.action, post(`/portal/products/${id}`, v.cookie, { intent: "move", to: "draft" }), { productId: id })).data).toMatchObject({ ok: false, error: denied });
    expect((await run(editPage.action, post(`/portal/products/${id}`, v.cookie, { intent: "delete" }), { productId: id })).data).toMatchObject({ ok: false, error: denied });
    expect((await run(newPage.action, post("/portal/products/new", v.cookie, { intent: "draft", token: token(8), form: JSON.stringify(candle()) }))).data).toMatchObject({ ok: false, error: denied });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], "a.png", { type: "image/png" });
    const up = new FormData(); up.set("file", png);
    expect((await run(uploadPage.action, new Request("https://portal.test/portal/products/upload", { method: "POST", headers: { Cookie: v.cookie }, body: up }))).data).toBeDefined();

    // The team's view of the vendor's panel: every change is refused before it reaches a page.
    const h = await createTeamHandoff(db, shop, a.vendor.id, "admin:team@setustore.test");
    if (!h.ok) throw new Error(h.error);
    const opened = await run(teamView.loader, get(`/portal/view?token=${h.token}`, ""));
    const teamCookie = (opened as { response?: Response }).response!.headers.get("Set-Cookie")!.split(";")[0];
    expect((await run(editPage.loader, get(`/portal/products/${id}`, teamCookie), { productId: id })).data).toMatchObject({ readOnly: expect.stringContaining("read-only team view") });
    for (const fields of [{ intent: "delete" }, { intent: "move", to: "draft" }] as Record<string, string>[]) expect((await run(editPage.action, post(`/portal/products/${id}`, teamCookie, fields), { productId: id })).status).toBe(403);
    expect((await run(newPage.loader, get("/portal/products/new", teamCookie))).location).toBe("/portal/products");

    expect(writes()).toBe(before);
    expect(inStore(live.row.shopifyProductId).status).toBe("ACTIVE");
  });
});

describe("pictures and categories", () => {
  const png = (name = "Front View!.PNG") => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])], name, { type: "image/png" });
  const upload = (cookie: string, file: File) => {
    const body = new FormData(); body.set("file", file);
    return run(uploadPage.action, new Request("https://portal.test/portal/products/upload", { method: "POST", headers: { Cookie: cookie }, body }));
  };
  const answer = async (r: { data: unknown }) => { const res = r.data as Response; return { status: res.status, body: (await res.json()) as { ok: boolean; url?: string; ticket?: string; error?: string } }; };

  it("a picture is checked by what it is, sent to Shopify's upload storage, and joins the product on save", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const up = await answer(await upload(a.cookie, png()));
    expect(up).toMatchObject({ status: 200, body: { ok: true, url: expect.stringContaining("/front-view.png") } });
    expect(store.callsOf("SetuStagedUpload")[0].variables.input).toEqual([{ resource: "IMAGE", filename: "front-view.png", mimeType: "image/png", httpMethod: "POST", fileSize: "12" }]);
    expect(posted).toEqual([{ url: "https://uploads.shopify.example/staged", fields: ["key", "policy", "file"] }]);

    const form = candle({ media: [{ id: null, url: up.body.url!, ticket: up.body.ticket!, preview: null, alt: "Front view", kind: "IMAGE" }, { id: null, url: "https://youtu.be/dQw4w9WgXcQ", ticket: null, preview: null, alt: "", kind: "EXTERNAL_VIDEO" }] });
    expect((await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(9), form, intent: "draft" })).ok).toBe(true);
    expect(lastInput().files).toEqual([{ originalSource: up.body.url, alt: "Front view", contentType: "IMAGE" }, { originalSource: "https://youtu.be/dQw4w9WgXcQ", alt: "", contentType: "EXTERNAL_VIDEO" }]);

    // Saved pictures come back with ids: they can be put in another order, described, removed, and given to a variant.
    const page = await loadMyProduct(db, store.graphql, a.me, token(9));
    expect(page.form.media.map((m) => [!!m.id, m.kind, m.alt])).toEqual([[true, "IMAGE", "Front view"], [true, "EXTERNAL_VIDEO", ""]]);
    const f = structuredClone(page.form); f.media.reverse(); f.media[1].alt = "Front, lit"; f.variants[0].mediaId = f.media[1].id;
    expect((await saveMyProduct(db, store.graphql, a.me, { id: token(9), version: page.version, form: f, intent: "draft" })).ok).toBe(true);
    const p = inStore((await rowOf(token(9))).shopifyProductId);
    expect(p.media.map((m) => [m.type, m.alt])).toEqual([["EXTERNAL_VIDEO", ""], ["IMAGE", "Front, lit"]]);
    expect(p.variants[0].mediaId).toBe(f.media[1].id);

    // A ticket belongs to the vendor it was issued to.
    const u = await owner("Urban Store", "owner@urban.example");
    const stolen = await saveMyProduct(db, store.graphql, u.me, { id: null, token: token(10), form: candle({ media: [{ id: null, url: up.body.url!, ticket: up.body.ticket!, preview: null, alt: "", kind: "IMAGE" }] }), intent: "draft" });
    expect(stolen).toMatchObject({ ok: false, errors: { "media.0": expect.stringContaining("did not finish uploading") } });
  });

  it("what is not a picture is refused before anything is sent on", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const script = new File(["<script>alert(1)</script>"], "photo.png", { type: "image/png" });
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], "a.svg", { type: "image/svg+xml" });
    for (const f of [script, svg]) expect(await answer(await upload(a.cookie, f))).toMatchObject({ status: 400, body: { ok: false, error: "A picture must be a PNG, JPG or WebP image." } });
    const body = new FormData();
    expect(await answer(await run(uploadPage.action, new Request("https://portal.test/portal/products/upload", { method: "POST", headers: { Cookie: a.cookie }, body })))).toMatchObject({ status: 400 });
    expect(store.callsOf("SetuStagedUpload")).toHaveLength(0);
    expect(posted).toEqual([]);
    expect((await run(uploadPage.action, new Request("https://portal.test/portal/products/upload", { method: "POST", body: new FormData() }))).location).toBe("/portal/login");

    // Shopify's storage does not take it: said plainly, no ticket.
    configureUploadPost(async () => ({ ok: false, status: 403 }));
    expect(await answer(await upload(a.cookie, png()))).toMatchObject({ status: 503, body: { ok: false } });
    // View access: no uploads.
    const v = await viewer(a.me, "viewer@ashnur.example");
    expect(await answer(await upload(v.cookie, png()))).toMatchObject({ status: 403 });
  });

  it("categories are found by typing; a chosen one is saved on the product", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const find = async (q: string) => ((await run(categoriesPage.loader, get(`/portal/products/categories?q=${q}`, a.cookie))).data as unknown as Response).json() as Promise<{ categories: { id: string; name: string }[] }>;
    expect((await find("ring")).categories).toEqual([{ id: RINGS, name: "Apparel & Accessories > Jewelry > Rings" }]);
    expect((await find("r")).categories).toEqual([]); // two letters at least
    expect(store.callsOf("SetuCategories")).toHaveLength(1);
    expect((await run(categoriesPage.loader, get("/portal/products/categories?q=ring", ""))).location).toBe("/portal/login");

    expect((await saveMyProduct(db, store.graphql, a.me, { id: null, token: token(11), form: candle({ categoryId: RINGS }), intent: "draft" })).ok).toBe(true);
    const page = await loadMyProduct(db, store.graphql, a.me, token(11));
    expect(page.form).toMatchObject({ categoryId: RINGS, categoryName: "Apparel & Accessories > Jewelry > Rings" });
  });
});

describe("the pages", () => {
  it("the new-product page draws every section, and the list links to it", async () => {
    const a = await owner("Ashnur", "nusrat@ashnur.example");
    const page = await run(newPage.loader, get("/portal/products/new", a.cookie));
    expect((page.data as { token: string }).token).toMatch(/^[a-f0-9]{32}$/);
    who.data = page.data; who.action = { ok: false, error: "Some entries need a second look. They are marked below.", errors: { title: "Enter a title.", "variant.0.price": "Enter a price." } };
    const html = renderToStaticMarkup(createElement(newPage.default));
    for (const part of ["Add a product", "Title and description", "Pictures and video", "Prices and variants", "Price by order quantity", "Stock, shipping and tax", "How it is organised", "Search listing", "Save as draft", "Save &amp; submit for approval", "Enter a title.", "Enter a price.", "India", "MSRP (₹)", ">SKU<", ">Barcode<"]) expect(html).toContain(part);
    expect(html).not.toMatch(/Cost \(|aria-label="Cost/); // vendors are not asked what a product costs them
    expect(html).toContain("Ashnur"); // the Vendor is shown, not asked for
    expect(html).not.toContain('name="vendor"');

    await run(listPage.loader, get("/portal/products", a.cookie)); // the first visit reads the vendor's products from the store
    await vendorReadSettled(a.vendor.id);
    who.data = (await run(listPage.loader, get("/portal/products", a.cookie))).data; who.action = undefined;
    const list = renderToStaticMarkup(createElement(listPage.default));
    expect(list).toContain('href="/portal/products/new"');
    expect(list).toContain("Add your first product");
  });
});
