import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COOKIE_NAME, signUp } from "../app/lib/portal/auth.server";
import { saveOrder } from "../app/lib/orders/sync.server";
import { addVendorUser, enableVendor } from "../app/lib/vendors/vendors.server";
import type { ShopifyOrder } from "../app/lib/orders/map";
import fixture from "./fixtures/dev-orders-2026-11-20.json";
import * as myOrders from "../app/routes/portal.orders._index";
import * as dashboard from "../app/routes/portal._index";
import * as orderDetail from "../app/routes/portal.orders.$orderId";
import * as toShip from "../app/routes/portal.ship";
import * as layout from "../app/routes/portal";
import * as login from "../app/routes/portal_.login";
import * as pendingPage from "../app/routes/portal_.pending";
import * as profile from "../app/routes/portal.profile";
import { joinInvited } from "./helpers/invited";

/**
 * Vendor isolation, tested through the real page loaders with real cookies.
 * Ashnur signs in and tries every way to reach Urban Store's data.
 * Shop = PORTAL_SHOP from vitest.config.ts.
 */

const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
const otherShop = "someone-else.myshopify.com";
const base = "https://portal.test";
let ashnurCookie = "";
let urbanCookie = "";
let pendingCookie = "";
const PW = "Strong-test-password-1";

const orders = () => structuredClone(fixture.orders) as ShopifyOrder[];
const URBAN_MARKERS = ["Urban Store", "urban_store", "Statement Ring", "Armlet"];

async function cleanup() {
  for (const s of [shop, otherShop]) {
    await db.portalSession.deleteMany({ where: { vendorUser: { shop: s } } });
    await db.vendorUser.deleteMany({ where: { shop: s } });
    await db.vendor.deleteMany({ where: { shop: s } });
    await db.loginAttempt.deleteMany({ where: { shop: s } });
    await db.vendorOrderLine.deleteMany({ where: { shop: s } });
    await db.auditLog.deleteMany({ where: { shop: s } });
  }
}

async function cookieFor(email: string) {
  const r = await joinInvited(db, { name: "Test", email, password: PW, phone: "+91 98765 43210" }, { shop });
  return `${COOKIE_NAME}=${encodeURIComponent(r.token)}`;
}

const req = (path: string, cookie?: string, init: RequestInit = {}) =>
  new Request(base + path, { ...init, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) } });

type Loader = (args: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
async function load(mod: { loader: unknown }, path: string, cookie?: string, params: Record<string, string> = {}) {
  try {
    return { data: await (mod.loader as Loader)({ request: req(path, cookie), params, context: {} }), status: 200 };
  } catch (e) {
    if (e instanceof Response) return { response: e, status: e.status, location: e.headers.get("Location") };
    throw e;
  }
}
const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

beforeAll(async () => {
  await cleanup();
  for (const o of orders()) await saveOrder(db, shop, o, "test");
  // Same orders in another shop: must never appear in this portal.
  for (const o of orders()) {
    o.lineItems.nodes.forEach((li) => { li.id = li.id.replace(/(\d+)$/, (d) => String(BigInt(d) + 1n)); });
    await saveOrder(db, otherShop, o, "test");
  }
  const ashnur = await enableVendor(db, shop, "Ashnur", "test");
  const urban = await enableVendor(db, shop, "Urban Store", "test");
  await addVendorUser(db, shop, ashnur.id, "nusrat@ashnur.example", "Nusrat", "test");
  await addVendorUser(db, shop, urban.id, "owner@urban.example", null, "test");
  ashnurCookie = await cookieFor("nusrat@ashnur.example"); // invited → active
  urbanCookie = await cookieFor("owner@urban.example");
  const applicant = await signUp(db, { name: "Test", email: "someone@newbrand.example", password: PW, phone: "+91 98765 43210" }, { shop }); // not invited → pending
  if (!applicant.ok || applicant.status !== "pending") throw new Error("sign-up failed");
  pendingCookie = `${COOKIE_NAME}=${encodeURIComponent(applicant.token)}`;
});
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("signed-out access", () => {
  it.each([
    ["dashboard", dashboard, "/portal"],
    ["my orders", myOrders, "/portal/orders"],
    ["order detail", orderDetail, "/portal/orders/19043720298605"],
    ["what to ship", toShip, "/portal/ship"],
    ["layout", layout, "/portal"],
    ["my brand", profile, "/portal/profile"],
  ])("%s redirects to login without a cookie or with a forged one", async (_n, mod, path) => {
    for (const cookie of [undefined, `${COOKIE_NAME}=forged-token-value-1234567890abcdefghijk`, `${COOKIE_NAME}=`]) {
      const r = await load(mod, path, cookie, { orderId: "19043720298605" });
      expect(r.status).toBe(302);
      expect(r.location).toBe("/portal/login");
    }
  });
});

describe("Ashnur sees only Ashnur", () => {
  it("My orders lists only orders with Ashnur items, with Ashnur's numbers", async () => {
    const r = await load(myOrders, "/portal/orders", ashnurCookie);
    const d = r.data as { orders: { orderName: string; net: string; toShip: number }[]; total: number };
    expect(d.orders.map((o) => o.orderName).sort()).toEqual(["#1003", "#1004", "#1005"]);
    expect(d.orders.find((o) => o.orderName === "#1003")).toMatchObject({ net: "1350.00", toShip: 7 });
    for (const m of URBAN_MARKERS) expect(json(r.data)).not.toContain(m);
  });

  it("ignores any vendor or shop named in the URL", async () => {
    const r = await load(myOrders, "/portal/orders?vendor=Urban%20Store&vendorName=Urban%20Store&shop=other", ashnurCookie);
    for (const m of URBAN_MARKERS) expect(json(r.data)).not.toContain(m);
  });

  it("an order with both vendors shows only Ashnur's lines", async () => {
    const r = await load(orderDetail, "/portal/orders/19043720298605", ashnurCookie, { orderId: "19043720298605" });
    const d = r.data as { order: { lines: { sku: string }[] } };
    expect(d.order.lines.map((l) => l.sku)).toEqual(["ASH-016", "ASH-001"]);
    for (const m of URBAN_MARKERS) expect(json(r.data)).not.toContain(m);
  });

  it("an Urban-only order is 'not found', exactly like an order that doesn't exist", async () => {
    const urbanOnly = await load(orderDetail, "/portal/orders/19043720134765", ashnurCookie, { orderId: "19043720134765" });
    const missing = await load(orderDetail, "/portal/orders/99999999999999", ashnurCookie, { orderId: "99999999999999" });
    expect(urbanOnly.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await urbanOnly.response!.text()).toBe(await missing.response!.text());
  });

  it.each(["19043720134765 OR 1=1", "-1", "0x1F", "gid://shopify/Order/19043720134765", "1".repeat(40), "", "19043720134765/../19043720298605"])(
    "tampered order id %j is not found",
    async (orderId) => {
      const r = await load(orderDetail, `/portal/orders/${encodeURIComponent(orderId)}`, ashnurCookie, { orderId });
      expect(r.status).toBe(404);
    },
  );

  it("What to ship lists only Ashnur units", async () => {
    const r = await load(toShip, "/portal/ship", ashnurCookie);
    const d = r.data as { units: number; orders: { orderName: string }[] };
    expect(d.units).toBe(10);
    expect(d.orders.map((o) => o.orderName)).toEqual(["#1003", "#1004"]);
    for (const m of URBAN_MARKERS) expect(json(r.data)).not.toContain(m);
  });

  it("the dashboard shows only Ashnur's figures, products and orders – whatever the URL says", async () => {
    for (const path of ["/portal?range=all", "/portal?range=all&vendor=Urban%20Store&shop=someone-else.myshopify.com"]) {
      const r = await load(dashboard, path, ashnurCookie);
      const d = (r.data as { dash: { sales: { net: string }; kpis: { orders: { value: number } }; toShip: { units: number }; recent: { orderName: string }[] } }).dash;
      expect(d.sales.net).toBe("1875.00");
      expect(d.kpis.orders.value).toBe(2); // #1003, #1004 (#1005 cancelled)
      expect(d.toShip.units).toBe(10);
      expect(d.recent.map((o) => o.orderName).sort()).toEqual(["#1003", "#1004", "#1005"]);
      for (const m of URBAN_MARKERS) expect(json(r.data)).not.toContain(m);
    }
  });

  it("never shows data from another shop with the same vendor name", async () => {
    const r = await load(myOrders, "/portal/orders", ashnurCookie);
    expect((r.data as { total: number }).total).toBe(3); // not 6
  });
});

describe("Urban Store sees only Urban Store", () => {
  it("cannot open Ashnur's lines, and its own totals are right", async () => {
    const r = await load(orderDetail, "/portal/orders/19043720298605", urbanCookie, { orderId: "19043720298605" });
    const d = r.data as { order: { lines: { sku: string }[]; net: string } };
    expect(d.order.lines.every((l) => l.sku.startsWith("urban_store"))).toBe(true);
    expect(d.order.net).toBe("1250.00");
    expect(json(r.data)).not.toContain("ASH-");
    expect(json(r.data)).not.toContain("Candle");
  });
});

describe("an applicant waiting for approval", () => {
  it.each([
    ["dashboard", dashboard, "/portal"],
    ["my orders", myOrders, "/portal/orders"],
    ["order detail", orderDetail, "/portal/orders/19043720134765"],
    ["what to ship", toShip, "/portal/ship"],
    ["layout", layout, "/portal"],
    ["my brand", profile, "/portal/profile"],
  ])("is sent to 'under review' from %s", async (_n, mod, path) => {
    const r = await load(mod, path, pendingCookie, { orderId: "19043720134765" });
    expect(r.status).toBe(302);
    expect(r.location).toBe("/portal/pending");
  });

  it("sees the review page, with no order data", async () => {
    const r = await load(pendingPage, "/portal/pending", pendingCookie);
    expect(r.status).toBe(200);
    expect(json(r.data)).not.toMatch(/#100\d|urban_store|ASH-/);
  });

  it("an approved vendor is sent from the review page to their orders", async () => {
    const r = await load(pendingPage, "/portal/pending", ashnurCookie);
    expect(r.location).toBe("/portal");
  });
});

describe("login page", () => {
  type Act = (args: { request: Request; params: Record<string, string>; context: unknown }) => Promise<unknown>;
  const post = (fields: Record<string, string>) =>
    (login.action as Act)({ request: req("/portal/login", undefined, { method: "POST", body: new URLSearchParams(fields) }), params: {}, context: {} });

  it("signs in with the right password and sets a secure session cookie", async () => {
    const r = await post({ email: "nusrat@ashnur.example", password: PW });
    expect(r).toBeInstanceOf(Response);
    const res = r as Response;
    expect(res.headers.get("Location")).toBe("/portal");
    expect(res.headers.get("Set-Cookie")).toMatch(/^__Host-vp_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  });

  it("gives the same message for a wrong password and an unknown email", async () => {
    const wrong = await post({ email: "nusrat@ashnur.example", password: "Not-the-password-1" });
    const unknown = await post({ email: "stranger@example.com", password: PW });
    expect((wrong as { error: string }).error).toBe((unknown as { error: string }).error);
  });

  it("sends a pending applicant to the review page", async () => {
    const r = (await post({ email: "someone@newbrand.example", password: PW })) as Response;
    expect(r.headers.get("Location")).toBe("/portal/pending");
  });
});

describe("the phone number", () => {
  it("is asked for on the dashboard and on My brand until the person has given one", async () => {
    type Page = { data?: { brand?: { missing: string[] }; details?: { missing: string[] } } };
    const missing = async () => {
      const home = (await load(dashboard, "/portal", ashnurCookie)) as Page, brand = (await load(profile, "/portal/profile", ashnurCookie)) as Page;
      return [home.data!.brand!.missing[0], brand.data!.details!.missing[0]];
    };
    expect(await missing()).toEqual(["company name", "company name"]);
    await db.vendorUser.updateMany({ where: { shop, email: "nusrat@ashnur.example" }, data: { phone: null } }); // as someone just invited
    expect(await missing()).toEqual(["phone number", "phone number"]);
  });
});
