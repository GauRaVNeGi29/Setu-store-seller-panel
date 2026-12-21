/** Stand-in for the team's actions in Shopify admin, for the browser walk-through. */
import { PrismaClient } from "@prisma/client";
import fixture from "../fixtures/dev-orders-2026-11-20.json";
import { saveOrder } from "../../app/lib/orders/sync.server";
import { enableVendor, addVendorUser, approveSignup, setVendorStatus } from "../../app/lib/vendors/vendors.server";
import { reviewBusinessChange } from "../../app/lib/vendors/team.server";
import { setCommissionRate } from "../../app/lib/commission/commission.server";
import { signUp, signIn, createTeamHandoff } from "../../app/lib/portal/auth.server";
import { submitReview, setReviewHidden } from "../../app/lib/reviews/reviews.server";
import { publishTerms } from "../../app/lib/terms/terms.server";
import { TERMS_STARTER } from "../../app/lib/terms/format";
import { saveLook } from "../../app/lib/settings/look.server";
import { CATALOG, resetTexts, saveTexts } from "../../app/lib/i18n/texts.server";
const db = new PrismaClient(); const shop = "seller-panel-dev.myshopify.com";
const [cmd, a, b, c, d, e, f] = process.argv.slice(2);
if (cmd === "seed" && /neon\.tech|q0zr1f/.test(process.env.DATABASE_URL ?? "")) throw new Error("Refusing to wipe a real database");
if (cmd === "seed") {
  await db.portalSession.deleteMany({}); await db.passwordReset.deleteMany({}); await db.vendorChangeRequest.deleteMany({});
  await db.termsAcceptance.deleteMany({}); await db.termsVersion.deleteMany({}); await db.portalSetting.deleteMany({}); await db.portalText.deleteMany({});
  await db.vendorUser.deleteMany({}); await db.vendor.deleteMany({}); await db.loginAttempt.deleteMany({}); await db.vendorOrderLine.deleteMany({}); await db.auditLog.deleteMany({});
  for (const o of fixture.orders as any) await saveOrder(db, shop, o, "seed");
  const urban = await enableVendor(db, shop, "Urban Store", "admin:e2e");
  await addVendorUser(db, shop, urban.id, "owner@urban.example", "Harpreet", "admin:e2e");
  console.log("ok");
} else if (cmd === "approve-signup") {
  const u = await db.vendorUser.findFirstOrThrow({ where: { shop, email: a } });
  console.log(JSON.stringify(await approveSignup(db, shop, u.id, b, "admin:e2e")));
} else if (cmd === "review-change") {
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  const r = await db.vendorChangeRequest.findFirstOrThrow({ where: { vendorId: v.id, status: "pending" } });
  console.log(JSON.stringify(await reviewBusinessChange(db, shop, r.id, b === "approve" ? "approve" : "reject", b === "approve" ? null : "Please send proof of the new address.", "admin:e2e")));
} else if (cmd === "mkowner") {
  const r = await signUp(db, { name: "Harpreet", email: "owner@urban.example", password: "Demo-password-2026", phone: "+91 98140 12345", brandName: "Urban Store", city: "Ludhiana", state: "Punjab" }, { shop });
  console.log(JSON.stringify({ ok: r.ok }));
} else if (cmd === "signin") {
  const r = await signIn(db, a, b, { shop });
  console.log(JSON.stringify(r.ok ? { ok: true, status: r.status } : r));
} else if (cmd === "teamview") {
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  console.log(JSON.stringify(await createTeamHandoff(db, shop, v.id, "admin:team@setustore.test")));
} else if (cmd === "commission") {
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  console.log(JSON.stringify(await setCommissionRate(db, shop, v.id, b, "admin:team@setustore.test")));
} else if (cmd === "review") {
  // review <vendor> <buyer number> <order id> <stars> [comment] [name]: a buyer's review, as the storefront will send it
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  console.log(JSON.stringify(await submitReview(db, shop, { vendorId: v.id, customerId: BigInt(b), orderIds: [BigInt(c)], rating: d, comment: e, authorName: f })));
} else if (cmd === "hide-review") {
  // hide-review <vendor> <buyer number> <reason>
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  const r = await db.vendorReview.findFirstOrThrow({ where: { shop, vendorId: v.id, customerId: BigInt(b) } });
  console.log(JSON.stringify(await setReviewHidden(db, shop, v.id, r.id, true, "admin:team@setustore.test", c)));
} else if (cmd === "clear-logins") {
  await db.loginAttempt.deleteMany({});
} else if (cmd === "publish-terms") {
  // publish-terms [extra line]: the team publishes the seller terms (the outline with its blanks filled in), for everyone to accept
  const text = TERMS_STARTER.replace(/\[[^\]\n]+\]/g, (m) => (/email/.test(m) ? "the Setu Store team" : /rate/.test(m) ? "15" : /city/.test(m) ? "Ludhiana" : "as agreed with you in writing")) + (a ? `\n${a}\n` : "");
  console.log(JSON.stringify(await publishTerms(db, shop, "", text, true, "admin:team@setustore.test")));
} else if (cmd === "look") {
  // look <colour> <sign-in title> <help line>: the team changes how the sign-in pages look
  console.log(JSON.stringify(await saveLook(db, shop, { brandColor: a, signInTitle: b, helpText: c }, "admin:team@setustore.test")));
} else if (cmd === "vendor-status") {
  // vendor-status <vendor> <active|pending|paused>: the team changes a vendor's status
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  console.log(JSON.stringify(await setVendorStatus(db, shop, v.id, b as "active" | "pending" | "paused", "admin:team@setustore.test")));
} else if (cmd === "products") {
  // products <vendor>: fills the product list as "Read products from the store" would (32 rows, every status), plus one row of another vendor
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  await db.marketplaceProduct.deleteMany({ where: { shop } });
  const statuses = ["active", "active", "active", "draft", "requires_approval", "unlisted", "archived", "active"] as const;
  for (let i = 1; i <= 32; i++) {
    const status = i === 4 ? "disapproved" : statuses[i % statuses.length];
    const title = i === 4 ? "Brass Diya, set of 4" : `Handloom Cushion Cover ${String(i).padStart(2, "0")}`;
    const p = await db.marketplaceProduct.create({ data: {
      shop, vendorId: v.id, shopifyProductId: BigInt(9000 + i), title, handle: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), status,
      shopifyStatus: status === "active" ? "ACTIVE" : status === "unlisted" ? "UNLISTED" : status === "archived" ? "ARCHIVED" : "DRAFT", published: status === "active" || status === "unlisted",
      skus: i % 5 === 0 ? [`URB-${i}-A`, `URB-${i}-B`, `URB-${i}-C`] : [`URB-${i}`], variantCount: i % 5 === 0 ? 3 : 1, priceMin: 200 + i * 10, priceMax: i % 5 === 0 ? 260 + i * 10 : 200 + i * 10,
      inventoryTotal: i % 7 === 0 ? null : i * 3, searchText: `${title} urb-${i}`.toLowerCase(), shopifyUpdatedAt: new Date(Date.UTC(2026, 11, 1 + (i % 16), 6)),
    } });
    if (i === 4) await db.productSubmission.create({ data: { shop, productId: p.id, number: 1, kind: "new", submittedBy: "owner@urban.example", changes: [], copy: {}, decision: "disapproved", reason: "The photos show a different finish from the description. Please add photos of the antique finish.", decidedAt: new Date(), decidedBy: "team@setustore.test" } });
  }
  const other = await enableVendor(db, shop, "Ashnur", "admin:e2e");
  await db.marketplaceProduct.create({ data: { shop, vendorId: other.id, shopifyProductId: 8001n, title: "Ashnur Pillar Candle", status: "active", shopifyStatus: "ACTIVE", published: true, skus: ["ASH-PIL-01"], searchText: "ashnur pillar candle ash-pil-01" } });
  console.log(JSON.stringify({ ok: true }));
} else if (cmd === "texts-set") {
  // texts-set <built-in text> <the team's wording> [more pairs…]: the team rewords texts on Language / Translations
  const pairs = process.argv.slice(3); const input: Record<string, string> = {};
  for (let i = 0; i + 1 < pairs.length; i += 2) input[CATALOG.entries.find((x) => x.text === pairs[i])?.key ?? `missing:${pairs[i]}`] = pairs[i + 1];
  console.log(JSON.stringify(await saveTexts(db, shop, input, "admin:team@setustore.test")));
} else if (cmd === "texts-mark") {
  // texts-mark: every text of the panel gets a marked wording (⟦…⟧), to find wording that is still fixed in the code
  console.log(JSON.stringify(await saveTexts(db, shop, Object.fromEntries(CATALOG.entries.map((x) => [x.key, `⟦${x.text}⟧`])), "admin:team@setustore.test")));
} else if (cmd === "texts-clear") {
  console.log(JSON.stringify(await resetTexts(db, shop, null, "admin:team@setustore.test")));
} else if (cmd === "user") {
  const u = await db.vendorUser.findFirst({ where: { shop, email: a } });
  console.log(JSON.stringify(u && { status: u.status, role: u.role, access: u.access, name: u.name, brandName: (u.application as { brandName?: string } | null)?.brandName ?? null, ...(u.termsVersion ? { termsVersion: u.termsVersion } : {}) }));
} else if (cmd === "vendor") {
  const v = await db.vendor.findFirstOrThrow({ where: { shop, vendorName: a } });
  console.log(JSON.stringify({ displayName: v.displayName, companyName: v.companyName, city: v.city, description: v.description }));
}
await db.$disconnect();
