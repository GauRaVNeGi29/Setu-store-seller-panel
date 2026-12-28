import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShopifyOrder } from "../app/lib/orders/map";
import { forgetCatalogue } from "../app/lib/discovery/reco/catalogue.server";
import { forgetFirstVisit } from "../app/lib/discovery/reco/first-visit.server";
import { catalogueRow } from "./discovery/fixtures/rows";
import fixture from "./fixtures/dev-orders-2026-11-20.json";
import { fakeShopify } from "./helpers/fake-shopify";

/**
 * The team's pages inside Shopify admin, drawn from their real loaders' data:
 * each page renders without failing and shows the parts it should. Shopify's
 * sign-in and the admin frame are replaced; the pages are also written to
 * .cache/admin-preview/ as plain HTML, to look at.
 */
const who = vi.hoisted(() => ({ shop: "seller-panel-dev.myshopify.com", orders: [] as unknown[], data: null as unknown }));
vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({
      session: { shop: who.shop, onlineAccessInfo: { associated_user: { email: "team@setustore.test" } } },
      admin: { graphql: fakeShopify(who.orders as ShopifyOrder[], { metafields: new Map(), ops: [] }) },
    }),
  },
}));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => ({ toast: { show() {} } }) }));
vi.mock("react-router", async (original) => {
  const { createElement: h } = await import("react");
  const link = ({ to, children, ...rest }: { to: string; children?: ReactNode }) => h("a", { href: to, ...rest }, children);
  const form = ({ children, ...rest }: { children?: ReactNode }) => h("form", rest, children);
  return {
    ...(await original<typeof import("react-router")>()),
    useLoaderData: () => who.data,
    useRevalidator: () => ({ state: "idle", revalidate() {} }),
    useFetcher: () => ({ state: "idle", data: undefined, formData: undefined, Form: form, submit() {} }),
    Link: link,
    Form: form,
  };
});

const { fullSync } = await import("../app/lib/orders/sync.server");
const { signUp } = await import("../app/lib/portal/auth.server");
const pages = {
  dashboard: await import("../app/routes/app._index"),
  vendors: await import("../app/routes/app.vendors"),
  signups: await import("../app/routes/app.signups"),
  orders: await import("../app/routes/app.orders"),
  reviews: await import("../app/routes/app.reviews"),
  mail: await import("../app/routes/app.mail"),
  settings: await import("../app/routes/app.settings"),
  translations: await import("../app/routes/app.translations"),
  tracking: await import("../app/routes/app.recommendations._index"),
  recoCatalogue: await import("../app/routes/app.recommendations.catalogue"),
  recoVisitors: await import("../app/routes/app.recommendations.visitors._index"),
  recoFirstVisit: await import("../app/routes/app.recommendations.first-visit"),
  recoLoggedIn: await import("../app/routes/app.recommendations.logged-in"),
};

const db = new PrismaClient();
const shop = who.shop;
afterAll(() => db.$disconnect());

async function cleanup() {
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.vendorOrderLine.deleteMany({ where: { shop } });
  await db.syncState.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
  await db.shopSetting.deleteMany({ where: { shop } });
  await db.mailMessage.deleteMany({ where: { shop } });
  await db.mailTemplateSetting.deleteMany({ where: { shop } });
  await db.mailSetting.deleteMany({ where: { shop } });
  await db.termsAcceptance.deleteMany({ where: { shop } });
  await db.termsVersion.deleteMany({ where: { shop } });
  await db.portalSetting.deleteMany({ where: { shop } });
}

beforeAll(async () => {
  await cleanup();
  who.orders = structuredClone(fixture.orders);
  await fullSync(db, fakeShopify(who.orders as ShopifyOrder[]), shop, "admin:team@setustore.test");
  // Orders in the fixture are from 20 Nov 2026; keep them inside "the last 30 days" whenever this runs.
  await db.vendorOrderLine.updateMany({ where: { shop }, data: { orderCreatedAt: new Date(Date.now() - 3 * 86400000) } });
  const urban = await db.vendor.create({
    data: { shop, vendorName: "Urban Store", displayName: "Urban Store Co.", companyName: "Urban Store LLP", addressLine: "12 Mall Road", city: "Ludhiana", state: "Punjab", postalCode: "141001", minimumOrderValue: "1500", processingDaysMin: 10, processingDaysMax: 15, storeSyncedAt: new Date() },
  });
  await db.vendorUser.create({ data: { shop, vendorId: urban.id, email: "owner@urban.example", name: "Harpreet", status: "active", role: "owner" } });
  await db.vendorCommission.create({ data: { shop, vendorId: urban.id, ratePercent: "15", effectiveFrom: new Date(), setBy: "admin:team@setustore.test" } });
  await signUp(db, { name: "New Seller", email: "new@seller.example", password: "Strong-test-password-1", phone: "+91 90000 11111" }, { shop });
  await db.shopSetting.create({ data: { shop, deliveryDaysMin: 5, deliveryDaysMax: 7, updatedBy: "admin:team@setustore.test" } });
  const review = (customerId: number, rating: number, extra: object = {}) => db.vendorReview.create({
    data: { shop, vendorId: urban.id, customerId: BigInt(customerId), orderId: 1n, orderName: "#1003", authorName: "Meera", rating, comment: `Review number ${customerId}`, buyerLocation: "Pune, India", ...extra },
  });
  await review(1, 5);
  await review(2, 3, { status: "hidden", hiddenBy: "admin:team@setustore.test", hiddenReason: "Spam", hiddenAt: new Date() });
  // Mail: the sign-up above wrote one to the seller; add a team address, a mail that failed and one that was delivered.
  await db.shopSetting.update({ where: { shop }, data: { adminEmails: ["alerts@setustore.test"] } });
  await db.mailTemplateSetting.create({ data: { shop, template: "review_new", enabled: false } });
  const sent = { shop, audience: "seller", toEmail: "owner@urban.example", vendorId: urban.id, body: "x" };
  await db.mailMessage.create({ data: { ...sent, template: "order_new", subject: "New order #1003 for Urban Store Co.", status: "delivered", attempts: 1, sentAt: new Date() } });
  await db.mailMessage.create({ data: { ...sent, template: "commission_set", subject: "Your commission rate on Setu Store", status: "failed", attempts: 5, note: "The mail service refused it (422): Invalid `to` field" } });
  await db.mailMessage.create({ data: { ...sent, template: "password_reset", subject: "Reset your Setu Store vendor portal password", status: "logged", attempts: 1, note: "No mail service is set up, so this was not sent." } });
});
afterAll(cleanup);

const SHELL = `<style>body{font:14px/1.5 -apple-system,"Segoe UI",sans-serif;color:#1a1a1a;background:#f1f1f1;margin:0;padding:20px 28px}
s-page{display:block;max-width:1100px;margin:0 auto}s-page::before{content:attr(heading);display:block;font-size:22px;font-weight:650;margin:0 0 16px}
s-section{display:block;background:#fff;border-radius:12px;padding:16px;margin:0 0 16px;box-shadow:0 1px 2px rgba(0,0,0,.08)}
s-section[heading]::before{content:attr(heading);display:block;font-weight:650;font-size:15px;margin:0 0 10px}s-paragraph{display:block;margin:8px 0}
s-banner{display:block;border-radius:10px;padding:12px;margin:0 0 16px;background:#ffe9a8}s-banner[tone=critical]{background:#fdd}
s-link,a{color:#005bd3;text-decoration:underline}s-button{display:inline-block;padding:6px 12px;border-radius:8px;background:#fff;box-shadow:0 0 0 1px #ccc inset;font-weight:550}
s-button[variant=primary]{background:#303030;color:#fff}s-badge{display:inline-block;padding:1px 8px;border-radius:8px;background:#ffd6a4;font-size:12px}
s-badge[tone=success]{background:#b4fed2}s-badge[tone=critical]{background:#fdd}[slot=breadcrumb-actions]{display:block;margin:0 0 6px}th{font-weight:600}</style>`;

/** Runs a page's loader as Shopify admin would, draws the page with that data, and keeps a copy to look at. */
async function draw(name: keyof typeof pages, path: string, file: string) {
  const page = pages[name];
  const data = await (page.loader as (a: unknown) => Promise<unknown>)({ request: new Request("https://app.test" + path), params: {}, context: {} });
  who.data = JSON.parse(JSON.stringify(data)); // as it arrives in the browser
  const html = renderToStaticMarkup(createElement(page.default));
  mkdirSync(".cache/admin-preview", { recursive: true });
  writeFileSync(`.cache/admin-preview/${file}.html`, `<!doctype html><meta charset="utf-8"><title>${file}</title>${SHELL}${html}`);
  // The words on the page, with page and section headings (which are attributes) put in place.
  return html.replace(/<s-(?:page|section) heading="([^"]*)"[^>]*>/g, " $1 ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
}

describe("the team's pages draw from real data", () => {
  it("Dashboard: alerts with links, the four areas at a glance, the sales report, recent activity", async () => {
    const text = await draw("dashboard", "/app", "dashboard");
    // Top right: the seller panel opens in a new tab.
    expect(text).toContain("Open seller panel");
    for (const part of ["Needs your attention", "1 sign-up is waiting for approval", "At a glance", "Units to ship", "Delivery time 5–7 days", "Sales report: last 30 days", "Top vendors by sales", "Urban Store Co.", "Recent activity"]) {
      expect(text, part).toContain(part);
    }
    expect(text).toMatch(/Reviews 5\.0 \/ 5 1 published review, 1 hidden/);
    // Activity reads in plain words, and routine events (each order copied) are left out.
    for (const part of ["New sign-up", "new@seller.example (seller)", "All orders copied from Shopify", "team@setustore.test (team)"]) expect(text, part).toContain(part);
    for (const code of ["signup.created", "order.synced", "Order copied from Shopify", "admin:"]) expect(text, code).not.toContain(code);
  });

  it("Vendors: the same tabs on every view, and everything about a vendor in one row", async () => {
    const all = await draw("vendors", "/app/vendors", "vendors");
    for (const part of ["All vendors 1", "Needs attention 0", "Sign-ups 1", "Without portal access 1", "Urban Store Co.", "Shopify vendor: Urban Store", "Harpreet", "15%", "Ludhiana, Punjab · ★ 5.0 · 1 review", "Harpreet · 1 person", "Commission", "Open", "Sort", "Most to ship first", "All set", "Tools", "Update all store listings", "Open seller panel"]) {
      expect(all, part).toContain(part);
    }
    // Each vendor has a Manage button. Its window is added to the page body in the
    // browser (not inside the table cell, whose right-aligned no-wrap text it would take on).
    expect(all).toContain("Manage");
    expect(all).not.toContain("Save status");
    expect(await draw("vendors", "/app/vendors?view=attention", "vendors-attention")).toContain("No vendor needs anything from you.");
    const none = await draw("vendors", "/app/vendors?view=no-access", "vendors-no-access");
    expect(none).toContain("Shopify vendors without portal access");
    expect(none).toContain("Ashnur");
    expect(none).not.toContain("Tools");
    const waiting = await draw("signups", "/app/signups", "vendors-signups");
    for (const part of ["All vendors 1", "Sign-ups 1", "New Seller", "new@seller.example", "Approve", "Decline"]) expect(waiting, part).toContain(part);
  });

  it("Shipping and orders: shipping first, then sales by vendor and order sync as their own views", async () => {
    const shipping = await draw("orders", "/app/orders", "orders-shipping");
    for (const part of ["Shipping Sales by vendor", "Order sync", "Waiting to ship", "Delivery time, in days", "Now: 5–7 days", "Shipping times by seller", "15–22 days"]) expect(shipping, part).toContain(part);
    expect(shipping).not.toContain("Resync all orders");
    const sales = await draw("orders", "/app/orders?view=sales", "orders-sales");
    for (const part of ["Orders and sales by vendor", "Gross (₹)", "Urban Store", "Ashnur", "Not set up"]) expect(sales, part).toContain(part);
    expect(sales).not.toContain("Waiting to ship");
    const sync = await draw("orders", "/app/orders?view=sync", "orders-sync");
    for (const part of ["5 orders copied", "Resync all orders"]) expect(sync, part).toContain(part);
  });

  it("Reviews: numbers, filters and every seller's reviews with Hide or Show again; and ratings by seller", async () => {
    const all = await draw("reviews", "/app/reviews", "reviews");
    for (const part of ["All reviews 2", "By seller 1", "Average rating 5.0 / 5", "Published 1", "Hidden 1", "All sellers", "Published and hidden", "Review number 1", "Meera (Pune, India)", "order #1003", "Hidden by team@setustore.test: Spam", "Show again", "Hide"]) {
      expect(all, part).toContain(part);
    }
    const hidden = await draw("reviews", "/app/reviews?status=hidden", "reviews-hidden");
    expect(hidden).toContain("1 review match");
    expect(hidden).not.toContain("Review number 1");
    const bySeller = await draw("reviews", "/app/reviews?view=sellers", "reviews-sellers");
    for (const part of ["Ratings by seller", "Urban Store Co.", "See their reviews"]) expect(bySeller, part).toContain(part);
  });

  it("Mail: every mail with who gets it and its words; the log with what happened; the team's addresses", async () => {
    const mails = await draw("mail", "/app/mail", "mail");
    for (const part of [
      "No mail service is set up. Mails are kept in the log but not sent.", "Mails Log Team addresses 1 Settings", "Open Settings", "Sent 1 Last 7 days", "Waiting 1", "Failed 1", "Not sent 1",
      "Mails to sellers", "Account", "Orders", "Reviews", "Mails to the team", "Team alerts",
      "New order An order with the vendor's products is placed (one mail per order) Everyone active on the vendor's team On Switch off",
      "New review", "Off Switch on", "Password reset link", "Always on", "1 mail in total is switched off",
      "Read it, or send a test", "Subject New order #1042 for Ashnur", "Hello Priya,", "• 24 × Pillar Candle – Rose", "Send this example to", "Send test",
      "Orders past their processing time", "A seller's email is bouncing", "New 5-star review for Ashnur",
    ]) expect(mails, part).toContain(part);
    // The two mails that were dropped are not offered.
    expect(mails).not.toMatch(/summary|still incomplete/i);
    // A required mail has no switch: as many switches as mails that can be switched.
    expect(mails.match(/Switch (?:on|off)/g)!.length).toBe(mails.match(/Read it, or send a test/g)!.length - mails.match(/Always on/g)!.length);

    const log = await draw("mail", "/app/mail?view=log", "mail-log");
    for (const part of [
      "4 mails, newest first", "owner@urban.example Seller", "New order #1003 for Urban Store Co. New order Delivered",
      "Your commission rate on Setu Store Commission rate set Failed The mail service refused it (422): Invalid `to` field Send again",
      "Not sent No mail service is set up, so this was not sent.", "new@seller.example", "Sign-up received",
    ]) expect(log, part).toContain(part);
    // Only the failed mail can be sent again: one is still waiting, one carried a one-time link.
    expect(log.match(/Send again/g)).toHaveLength(1);
    expect(log).toContain("Waiting");
    const failed = await draw("mail", "/app/mail?view=log&status=failed", "mail-log-failed");
    expect(failed).toContain("1 mail match");
    expect(failed).toContain("Your commission rate on Setu Store");
    expect(failed).not.toContain("New order #1003");
    expect(await draw("mail", "/app/mail?view=log&to=nobody", "mail-log-none")).toContain("No mails match.");

    const team = await draw("mail", "/app/mail?view=team", "mail-team");
    for (const part of ["Team addresses", "Email addresses, one on each line (up to 10)", "alerts@setustore.test", "Save", "Sellers never see these addresses."]) expect(team, part).toContain(part);
  });

  it("Settings: the sign-in pages with a preview, the seller terms from draft to published, and where the other settings are", async () => {
    const pagesView = await draw("settings", "/app/settings", "settings");
    for (const part of [
      "Settings", "Sign-in pages Seller terms Products Other settings", "Brand colour", "Small label under “Setu Store”", "Side panel", "Headline", "Up to three points under it",
      "Sign-in page", "Registration page", "Help line under the form", "Save", "Preview", "Your Setu Store orders, in one place.", "A sketch of the page as you type.",
    ]) expect(pagesView, part).toContain(part);
    expect(pagesView).not.toContain("Go back to the built-in look");

    const empty = await draw("settings", "/app/settings?view=terms", "settings-terms-empty");
    for (const part of [
      "No seller terms are published. Sellers can register without accepting anything.", "Title", "The terms", "Start from an outline", "It is not legal advice",
      "How sellers will read it", "Nothing written yet.", "Save draft", "Publish as version 1", "This is the first version", "Publish version 1",
    ]) expect(empty, part).toContain(part);
    expect(empty).not.toContain("Published versions");

    const { publishTerms, saveTermsDraft } = await import("../app/lib/terms/terms.server");
    const { saveLook } = await import("../app/lib/settings/look.server");
    const text = "# 1. About these terms\nThese terms are the agreement between Setu Store and the business that sells through it. By creating a seller account you accept them on its behalf.\n\n# 2. Orders\n- Pack each order within the processing time you gave.\n- Mark an order as shipped only once it has been handed over.";
    await publishTerms(db, shop, "", text, true, "admin:team@setustore.test");
    await saveTermsDraft(db, shop, "", `${text}\n\n# 3. Payment\nCommission is [rate]% of sales.`, "admin:team@setustore.test");
    await saveLook(db, shop, { brandColor: "#1f3a5f", signInTitle: "Welcome back" }, "admin:team@setustore.test");
    try {
      const terms = await draw("settings", "/app/settings?view=terms&read=1", "settings-terms");
      for (const part of [
        "Version 1 is in effect since", "New sellers must accept it to register.", "have accepted what they need to.",
        "1 part in [square brackets] is still to be filled in.", "Publish as version 2", "Ask everyone who already has an account to accept this version when they next sign in",
        "Published versions", "In effect", "team@setustore.test", "Read", "1. About these terms", "Pack each order within the processing time you gave.",
        "Still to accept", "haven't accepted version 1 yet", "owner@urban.example", "Nothing yet",
      ]) expect(terms, part).toContain(part);
      // The terms are text: nothing in them becomes markup.
      expect(terms).not.toMatch(/<script/i);
      const changed = await draw("settings", "/app/settings", "settings-own");
      for (const part of ["Welcome back", "Go back to the built-in look", "Last changed"]) expect(changed, part).toContain(part);
    } finally {
      await db.termsAcceptance.deleteMany({ where: { shop } });
      await db.termsVersion.deleteMany({ where: { shop } });
      await db.portalSetting.deleteMany({ where: { shop } });
    }

    const other = await draw("settings", "/app/settings?view=other", "settings-other");
    for (const part of ["Other settings", "Mail settings", "Team addresses", "Delivery time", "Commission"]) expect(other, part).toContain(part);
  });

  it("Language / Translations: every section with its number of texts, a section's texts with their keys, and the team's wording once saved", async () => {
    const { saveTexts, CATALOG } = await import("../app/lib/i18n/texts.server");
    await db.portalText.deleteMany({ where: { shop } });
    try {
      const closed = await draw("translations", "/app/translations", "translations");
      for (const part of ["Language / Translations", "The Vendor Panel's written text", "Find a text", "Only texts with my own wording", "No unsaved changes.", "none changed yet",
        "Menu and layout", "Dashboard", "Orders", "Products", "Bulk edit", "Import and export", "Earnings", "Reviews", "Profile / Account", "Login / Registration", "Shared text"]) expect(closed, part).toContain(part);
      expect(closed).toContain(`${CATALOG.entries.length.toLocaleString("en-IN")} texts`);
      expect(closed).not.toContain("orders.my_orders"); // a closed section draws none of its texts

      const key = CATALOG.entries.find((e) => e.text === "My orders")!.key;
      await saveTexts(db, shop, { [key]: "All my orders" }, "admin:team@setustore.test");
      const open = await draw("translations", `/app/translations?open=${key.split(".")[0]}`, "translations-open");
      for (const part of [key, "Built-in: My orders", "Use the built-in wording", "1 with your own wording", "by team@setustore.test"]) expect(open, part).toContain(part);
      expect(readFileSync(".cache/admin-preview/translations-open.html", "utf8")).toContain('value="All my orders"'); // the box holds the wording in use
      expect(open).toMatch(/Keep \{[a-zA-Z]+\}/); // a text with a value says which to keep
    } finally {
      await db.portalText.deleteMany({ where: { shop } });
    }
  });

  it("Recommendations: the same five tabs on every page, tracking figures, visitors, hand-picked products and the catalogue's coverage", async () => {
    const clear = async () => {
      await db.catalogueProduct.deleteMany({ where: { shop } });
      await db.visitor.deleteMany({ where: { shop } });
      await db.firstVisitList.deleteMany({ where: { shop } });
      forgetCatalogue(shop);
      forgetFirstVisit(shop);
    };
    await clear();
    try {
      await db.catalogueProduct.create({ data: { ...catalogueRow(shop, 11n, "Bubble Candle"), attributes: { create: [{ dimension: "material", value: "Soy wax", source: "title" }] } } });
      await db.catalogueProduct.create({ data: catalogueRow(shop, 12n, "Turquoise Ring", { vendor: "Art Palace", category: "Jewellery", type: "Rings" }) });
      await db.firstVisitList.create({ data: { shop, heading: "Our picks this week", productIds: [12n], loggedInHeading: "Picked for you, {name}" } });
      const vid = "11111111-1111-4111-8111-111111111111";
      await db.visitor.create({ data: { shop, id: vid, customerId: 777n, eventCount: 1 } });
      await db.visitorSession.create({ data: { shop, id: "22222222-2222-4222-8222-222222222222", visitorId: vid } });
      await db.visitorEvent.create({ data: { shop, id: "ev-00000001", visitorId: vid, sessionId: "22222222-2222-4222-8222-222222222222", name: "product_viewed", occurredAt: new Date(), path: "/products/p-12", productId: 12n, payload: {} } });
      const TABS = "Tracking Visitors First-time visitors Logged-in customers Catalogue";

      const tracking = await draw("tracking", "/app/recommendations", "reco-tracking");
      for (const part of [TABS, "1 visitors (1 seen logged in, 0 marked as bots)", "product_viewed", "/products/p-12"]) expect(tracking, part).toContain(part);
      const visitors = await draw("recoVisitors", "/app/recommendations/visitors", "reco-visitors");
      for (const part of [TABS, "logged-in customer", "Interests and recommendations", "Our picks this week", "Turquoise Ring", "Hand-picked"]) expect(visitors, part).toContain(part);
      const first = await draw("recoFirstVisit", "/app/recommendations/first-visit", "reco-first-visit");
      for (const part of [TABS, "Products shown first (1 of at most 24)", "Turquoise Ring", "Art Palace"]) expect(first, part).toContain(part);
      const loggedIn = await draw("recoLoggedIn", "/app/recommendations/logged-in", "reco-logged-in");
      for (const part of [TABS, "a customer called Priya reads", "Picked for you, Priya"]) expect(loggedIn, part).toContain(part);
      const catalogue = await draw("recoCatalogue", "/app/recommendations/catalogue", "reco-catalogue");
      for (const part of [TABS, "2 products copied, 2 of them available", "Art Palace", "Soy wax"]) expect(catalogue, part).toContain(part);
    } finally {
      await clear();
    }
  });

  it("Mail settings: every value with where it comes from, and never the key itself", async () => {
    const empty = await draw("mail", "/app/mail?view=settings", "mail-settings-empty");
    for (const part of [
      "Settings", "Resend API key", "None is set.", "Sender", "Name", "Address", "Reply address", "Test list", "Webhook signing secret", "Save",
      "Who gets mail", "Test Only the addresses on the test list get mail.", "Live Every seller and the team get their mails.", "Who gets mail while Test is chosen.",
      "Not set.", "Check these settings", "It sends nothing.",
    ]) expect(empty, part).toContain(part);
    expect(empty).not.toContain("Remove the saved key");

    // With values saved in the app (the key sealed with a server secret, as the app would).
    const { saveMailSettings } = await import("../app/lib/mail/config.server");
    process.env.SHOPIFY_API_SECRET = "render-test-secret";
    try {
      await saveMailSettings(db, shop, { apiKey: "re_RenderTestKey_4321", fromName: "Setu Store", fromAddress: "support@setustore.test", replyTo: "", onlyTo: "me@setustore.test" }, "admin:team@setustore.test");
      const page = pages.mail;
      const data = await (page.loader as (a: unknown) => Promise<unknown>)({ request: new Request("https://app.test/app/mail?view=settings"), params: {}, context: {} });
      expect(JSON.stringify(data)).not.toContain("re_RenderTestKey_4321");
      const saved = await draw("mail", "/app/mail?view=settings", "mail-settings");
      for (const part of [
        "Test: mails are really sent only to me@setustore.test.", "One is saved here, ending in 4321. Leave this empty to keep it.", "Remove the saved key",
        "Saved here.", "Last changed", "by team@setustore.test", "me@setustore.test",
      ]) expect(saved, part).toContain(part);
      expect(saved).not.toContain("re_RenderTestKey");
      expect(saved).not.toContain("Open Settings");
      // Nothing on the Mail page says "development" in either state.
      expect(`${empty} ${saved}`).not.toMatch(/develop/i);
    } finally {
      delete process.env.SHOPIFY_API_SECRET;
      await db.mailSetting.deleteMany({ where: { shop } });
    }
  });
});
