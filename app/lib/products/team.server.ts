import { Prisma, type PrismaClient } from "@prisma/client";
import { runEach, type BulkResult } from "../admin/bulk.server";
import { mailProductDecided } from "../mail/notify.server";
import type { AdminGraphql } from "../orders/sync.server";
import { changedFields, fingerprint } from "./content.server";
import { cleanDescription } from "./html.server";
import { indexSummary, removeFromIndex, summaryFields } from "./index.server";
import { MARKET_STATUS_LABEL, isMarketStatus, isPublished, teamMove, type MarketStatus, type ProductContent, type ShopifyStatus } from "./rules";
import { ProductError, approvalChannels, deleteProduct, readProduct, readSummary, salesChannels, saveProduct, setShopifyStatus, publishTo, writeStatusCopy } from "./shopify.server";

/**
 * The team's side of vendor products, used only by the admin app (/app),
 * which needs a Shopify admin session for the store: the list of products
 * that need the team, the review page, and every decision.
 *
 * The rule for approval: Shopify first, then read back, then the database.
 * A product is recorded as Active or Unlisted only after Shopify confirms
 * both the status and the Online Store channel. If any step fails, the
 * product is put back to Draft in Shopify and listed under Problems.
 */

export const TEAM_TABS = ["waiting", "disapproved", "problems", "deleted", "all"] as const;
export type TeamTab = (typeof TEAM_TABS)[number];
export const isTeamTab = (v: unknown): v is TeamTab => typeof v === "string" && (TEAM_TABS as readonly string[]).includes(v);
export const TEAM_PAGE_SIZE = 25;
export const REASON_MAX = 1000;
export const COMMON_REASONS = [
  "The photos are too dark or blurry. Please add clear photos on a plain background.",
  "The description is too short. Please add the material, size and what is in the pack.",
  "The price or the quantity tiers look wrong. Please check them.",
  "The HS code or country of origin is missing.",
  "This product is not something Setu Store sells.",
];

export type TeamResult = { ok: true; message: string } | { ok: false; error: string };
const fail = (error: string): TeamResult => ({ ok: false, error });
const says = (e: unknown) => (e instanceof ProductError ? (e.userErrors.length ? [...new Set(e.userErrors.map((u) => u.message))].join(" ") : e.message) : e instanceof Error ? e.message : String(e));

const tabWhere = (shop: string, tab: TeamTab): Prisma.MarketplaceProductWhereInput =>
  tab === "waiting" ? { shop, status: "requires_approval", deletedAt: null }
  : tab === "disapproved" ? { shop, status: "disapproved", deletedAt: null }
  : tab === "problems" ? { shop, syncState: { in: ["failed", "out_of_step"] } }
  : tab === "deleted" ? { shop, deletedAt: { not: null } }
  : { shop };

/** How many products need the team, for the tabs and the Dashboard. */
export async function teamCounts(db: PrismaClient, shop: string) {
  const [waiting, disapproved, problems, deleted] = await Promise.all((["waiting", "disapproved", "problems", "deleted"] as const).map((t) => db.marketplaceProduct.count({ where: tabWhere(shop, t) })));
  return { waiting, disapproved, problems, deleted };
}

const NOTE: Record<string, string> = { new: "New product", edit: "Edit to a product that was on sale", resubmission: "Sent again after disapproval", status_request: "Asks to go on sale; content already approved" };

/** One page of a tab. "all" is the search over every product of every vendor, in any status. */
export async function listTeamProducts(db: PrismaClient, shop: string, o: { tab?: TeamTab; q?: string; vendorId?: string; page?: number } = {}) {
  const tab = o.tab ?? "waiting";
  const q = (o.q ?? "").trim().toLowerCase().slice(0, 100);
  const where: Prisma.MarketplaceProductWhereInput = {
    ...tabWhere(shop, tab),
    ...(o.vendorId ? { vendorId: o.vendorId } : {}),
    ...(q ? { searchText: { contains: q.replace(/[\\%_]/g, "\\$&") } } : {}),
  };
  const total = await db.marketplaceProduct.count({ where });
  const pages = Math.max(1, Math.ceil(total / TEAM_PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.floor(o.page ?? 1) || 1));
  const rows = await db.marketplaceProduct.findMany({
    where, skip: (page - 1) * TEAM_PAGE_SIZE, take: TEAM_PAGE_SIZE,
    // Waiting: the one that has waited longest comes first.
    orderBy: tab === "waiting" ? [{ updatedAt: "asc" }, { id: "asc" }] : [{ updatedAt: "desc" }, { id: "asc" }],
    include: { vendor: { select: { id: true, vendorName: true, displayName: true } }, submissions: { orderBy: { number: "desc" }, take: 1 } },
  });
  return {
    tab, q, vendorId: o.vendorId ?? "", page, pages, total,
    products: rows.map((r) => {
      const s = r.submissions[0];
      return {
        id: r.id, title: r.title, imageUrl: r.imageUrl, status: r.status as MarketStatus, productType: r.productType,
        vendor: { id: r.vendor.id, name: r.vendor.displayName || r.vendor.vendorName, vendorName: r.vendor.vendorName },
        sku: r.skus.length === 0 ? null : r.skus.length === 1 ? r.skus[0] : `${r.skus.length} SKUs`,
        priceMin: r.priceMin?.toFixed(2) ?? null, priceMax: r.priceMax?.toFixed(2) ?? null,
        updatedAt: r.updatedAt.toISOString(),
        submittedAt: s?.submittedAt.toISOString() ?? null,
        note: s ? (s.number > 1 && s.kind !== "status_request" ? `${NOTE[s.kind] ?? s.kind} (submission ${s.number})` : NOTE[s.kind] ?? s.kind) : r.source === "shopify" ? "Made in Shopify admin" : null,
        reason: r.status === "disapproved" ? s?.reason ?? null : null,
        problem: r.syncState === "out_of_step" || r.syncState === "failed" ? r.syncError ?? "Out of step with Shopify." : null,
        deleted: r.deletedAt ? { at: r.deletedAt.toISOString(), by: r.deletedBy } : null,
      };
    }),
  };
}

/** Everything the review page shows. The product is read from Shopify again, so the team reviews what is there now. */
export async function loadTeamProduct(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string) {
  const row = await db.marketplaceProduct.findFirst({ where: { id, shop }, include: { vendor: { select: { id: true, vendorName: true, displayName: true } }, submissions: { orderBy: { number: "desc" } } } });
  if (!row) return null;
  const read = row.shopifyProductId !== null ? await readProduct(graphql, shop, row.shopifyProductId) : null;
  if (read && row.syncState !== "writing") await db.marketplaceProduct.update({ where: { id: row.id }, data: summaryFields(read.summary) });
  const content = read?.content ?? null;
  const approved = row.approvedCopy as ProductContent | null;
  const status = row.status as MarketStatus;
  return {
    id: row.id, title: content?.title ?? row.title, status, deleted: row.deletedAt ? { at: row.deletedAt.toISOString(), by: row.deletedBy } : null,
    vendor: { id: row.vendor.id, name: row.vendor.displayName || row.vendor.vendorName, vendorName: row.vendor.vendorName },
    inShopify: read ? { status: read.summary.status, published: read.summary.published, vendor: read.summary.vendor, adminUrl: `https://admin.shopify.com/store/${shop.replace(/\.myshopify\.com$/, "")}/products/${row.shopifyProductId}` } : null,
    vendorMismatch: !!read && read.summary.vendor !== row.vendor.vendorName,
    problem: row.syncState === "failed" || row.syncState === "out_of_step" ? { kind: row.syncState, text: row.syncError ?? "Out of step with Shopify." } : null,
    content: content && { ...content, descriptionHtml: cleanDescription(content.descriptionHtml) },
    // For an edit: each changed field with its approved and its new value.
    changes: approved && content ? changedFields(approved, content).map((c) => ({ field: c.field, from: c.from.slice(0, 2000), to: c.to.slice(0, 2000), reviewFree: c.reviewFree })) : [],
    everApproved: row.everApproved, approvedAt: row.approvedAt?.toISOString() ?? null, approvedBy: row.approvedBy,
    canRestore: !!approved && !isPublished(status) && !row.deletedAt && !!content && fingerprint(content) !== row.approvedFingerprint,
    history: row.submissions.map((s) => ({
      number: s.number, kind: s.kind, note: NOTE[s.kind] ?? s.kind, submittedBy: s.submittedBy, submittedAt: s.submittedAt.toISOString(),
      decision: s.decision, decidedBy: s.decidedBy, decidedAt: s.decidedAt?.toISOString() ?? null, reason: s.reason,
      changed: Array.isArray(s.changes) ? (s.changes as { field?: string }[]).map((c) => String(c.field ?? "")).filter(Boolean).slice(0, 40) : [],
    })),
  };
}
export type TeamProduct = NonNullable<Awaited<ReturnType<typeof loadTeamProduct>>>;

// --------------------------------------------------------------------------
// Decisions
// --------------------------------------------------------------------------

const find = (db: PrismaClient, shop: string, id: string) => db.marketplaceProduct.findFirst({ where: { id, shop }, include: { vendor: { select: { id: true, vendorName: true } } } });
type Row = NonNullable<Awaited<ReturnType<typeof find>>>;
const target = (row: Row) => `product:${row.shopifyProductId ?? row.id}`;

const closeWaiting = (tx: Prisma.TransactionClient, productId: string, decision: "approved" | "disapproved" | "withdrawn", by: string, reason: string | null = null) =>
  tx.productSubmission.updateMany({ where: { waitingKey: productId }, data: { decision, decidedAt: new Date(), decidedBy: by, waitingKey: null, ...(decision === "disapproved" ? { reason } : {}) } });

async function teamSubmission(tx: Prisma.TransactionClient, row: Row, actor: string, data: Partial<Prisma.ProductSubmissionUncheckedCreateInput>) {
  const last = await tx.productSubmission.findFirst({ where: { productId: row.id }, orderBy: { number: "desc" }, select: { number: true } });
  return tx.productSubmission.create({ data: { shop: row.shop, productId: row.id, number: (last?.number ?? 0) + 1, kind: "status_request", submittedBy: actor, ...data } });
}

/**
 * Approve: Active (or Unlisted) in Shopify, published to Online Store and
 * Point of Sale, read back, and only then recorded here with the approved
 * copy. The product's Vendor in Shopify must be the owning vendor's.
 */
export async function approveProduct(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string, to: "active" | "unlisted" = "active"): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row) return fail("This product was not found.");
  if (row.deletedAt) return fail("The vendor deleted this product. Restore it first.");
  if (row.status === to) return fail(`The product is already ${MARKET_STATUS_LABEL[to]}.`);
  if (row.shopifyProductId === null) return fail("This product was never saved to Shopify, so there is nothing to approve.");
  const pid = row.shopifyProductId;
  const from = row.status as MarketStatus;
  const wanted: ShopifyStatus = to === "active" ? "ACTIVE" : "UNLISTED";

  let content: ProductContent;
  try {
    const read = await readProduct(graphql, shop, pid);
    if (!read) return fail("This product is no longer in Shopify.");
    if (read.summary.vendor !== row.vendor.vendorName) {
      await db.auditLog.create({ data: { shop, actor, action: "product.refused", target: target(row), detail: { why: "approval refused: the product's Vendor in Shopify is not the owning vendor", vendorInShopify: read.summary.vendor, vendor: row.vendor.vendorName } } });
      return fail(`In Shopify this product's Vendor is “${read.summary.vendor}”, not “${row.vendor.vendorName}”. Correct the Vendor in Shopify admin, then approve.`);
    }
    content = read.content;
  } catch (e) {
    return fail(`Shopify could not be read: ${says(e)}`);
  }

  await db.marketplaceProduct.update({ where: { id: row.id }, data: { syncState: "writing" } });
  let summary;
  try {
    const now = await setShopifyStatus(graphql, pid, wanted);
    if (now !== wanted) throw new ProductError(`Shopify reports the status as ${now}.`, [], true);
    await publishTo(graphql, pid, approvalChannels(await salesChannels(graphql, shop)));
    summary = await readSummary(graphql, shop, pid);
    if (!summary || summary.status !== wanted || !summary.published) throw new ProductError("Shopify did not confirm that the product is on sale on the Online Store.", [], true);
  } catch (e) {
    // Nothing unapproved stays reachable: back to Draft in Shopify, and onto the Problems list.
    const why = says(e);
    const back = await setShopifyStatus(graphql, pid, "DRAFT").then(() => true, () => false);
    await db.marketplaceProduct.update({
      where: { id: row.id },
      data: {
        status: isPublished(from) ? "draft" : from, ...(back ? { shopifyStatus: "DRAFT" } : {}),
        syncState: "failed", syncError: `Approval did not go through: ${why}`.slice(0, 500),
      },
    });
    await db.auditLog.create({ data: { shop, actor, action: "product.synced", target: target(row), detail: { title: row.title, failed: "approval", error: why.slice(0, 500), returnedToDraft: back } } });
    return fail(`Approval did not go through, and the product is ${back ? "back to Draft in Shopify" : "listed under Problems"}: ${why}`);
  }

  const sender = await db.productSubmission.findUnique({ where: { waitingKey: row.id }, select: { submittedBy: true } });
  await db.$transaction(async (tx) => {
    await tx.marketplaceProduct.update({
      where: { id: row.id },
      data: {
        ...summaryFields(summary), status: to, everApproved: true, approvedCopy: content as unknown as Prisma.InputJsonValue, approvedFingerprint: fingerprint(content),
        approvedAt: new Date(), approvedBy: actor, syncState: "in_step", syncError: null, pendingChange: Prisma.DbNull, version: { increment: 1 },
      },
    });
    await closeWaiting(tx, row.id, "approved", actor);
    await tx.auditLog.create({ data: { shop, actor, action: "product.approved", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, from, to } } });
  });
  await writeStatusCopy(graphql, pid, to).catch((e) => console.error(`[vendor-portal] status copy for product ${pid} not written`, e));
  if (!isPublished(from)) await mailProductDecided(db, shop, row.vendorId, { id: row.id, title: content.title, approved: true, reason: null, submittedBy: sender?.submittedBy ?? null });
  return { ok: true, message: to === "active" ? `“${content.title}” is approved and on sale.` : `“${content.title}” is now Unlisted: reachable by its link, not shown in the shop.` };
}

/** Disapprove, with or without a reason. Draft in Shopify; the reason is kept on the submission and shown to the vendor. */
export async function disapproveProduct(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string, reasonText: string): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row) return fail("This product was not found.");
  if (row.deletedAt) return fail("The vendor deleted this product.");
  if (row.status === "disapproved") return fail("The product is already Disapproved.");
  const reason = reasonText.trim().slice(0, REASON_MAX) || null;
  try {
    if (row.shopifyProductId !== null) {
      const now = await setShopifyStatus(graphql, row.shopifyProductId, "DRAFT");
      if (now !== "DRAFT") return fail("Shopify did not confirm the product as Draft. Nothing was changed here.");
    }
  } catch (e) {
    return fail(`Shopify did not take the change: ${says(e)}`);
  }
  let sender: string | null = null;
  await db.$transaction(async (tx) => {
    const waiting = await tx.productSubmission.findUnique({ where: { waitingKey: row.id }, select: { submittedBy: true } });
    sender = waiting?.submittedBy ?? null;
    if (waiting) await closeWaiting(tx, row.id, "disapproved", actor, reason);
    // Nothing was waiting (the team took a product off sale): the decision still gets a line of its own, so the reason is kept.
    else await teamSubmission(tx, row, actor, { decision: "disapproved", decidedAt: new Date(), decidedBy: actor, reason });
    await tx.marketplaceProduct.update({ where: { id: row.id }, data: { status: "disapproved", shopifyStatus: "DRAFT", syncState: "in_step", syncError: null, version: { increment: 1 } } });
    await tx.auditLog.create({ data: { shop, actor, action: "product.disapproved", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, from: row.status, ...(reason ? { reason } : {}) } } });
  });
  if (row.shopifyProductId !== null) await writeStatusCopy(graphql, row.shopifyProductId, "disapproved").catch(() => {});
  await mailProductDecided(db, shop, row.vendorId, { id: row.id, title: row.title, approved: false, reason, submittedBy: sender });
  return { ok: true, message: `“${row.title}” is disapproved${reason ? ", and the vendor will see your reason" : ""}.` };
}

/** Any status, set by the team. Active and Unlisted go through approval; Disapproved through disapproval. */
export async function setTeamStatus(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, to: unknown, actor: string, reason = ""): Promise<TeamResult> {
  if (!isMarketStatus(to)) return fail("Choose a status.");
  if (to === "active" || to === "unlisted") return approveProduct(db, graphql, shop, id, actor, to);
  if (to === "disapproved") return disapproveProduct(db, graphql, shop, id, actor, reason);
  const row = await find(db, shop, id);
  if (!row) return fail("This product was not found.");
  if (row.deletedAt) return fail("The vendor deleted this product. Restore it first.");
  const from = row.status as MarketStatus;
  const allowed = teamMove(from, to);
  if (!allowed.ok) return fail(allowed.error);
  if (row.shopifyProductId === null) return fail("This product was never saved to Shopify.");
  const wanted: ShopifyStatus = to === "archived" ? "ARCHIVED" : "DRAFT";
  try {
    const now = await setShopifyStatus(graphql, row.shopifyProductId, wanted);
    if (now !== wanted) return fail("Shopify did not confirm the change. Nothing was changed here.");
  } catch (e) {
    return fail(`Shopify did not take the change: ${says(e)}`);
  }
  await db.$transaction(async (tx) => {
    if (to === "requires_approval") {
      if (!(await tx.productSubmission.findUnique({ where: { waitingKey: row.id } }))) await teamSubmission(tx, row, actor, { waitingKey: row.id });
    } else await closeWaiting(tx, row.id, "withdrawn", actor);
    await tx.marketplaceProduct.update({ where: { id: row.id }, data: { status: to, shopifyStatus: wanted, syncState: "in_step", syncError: null, version: { increment: 1 } } });
    await tx.auditLog.create({ data: { shop, actor, action: "product.status_changed", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, from, to } } });
  });
  await writeStatusCopy(graphql, row.shopifyProductId, to).catch(() => {});
  return { ok: true, message: `“${row.title}” is now ${MARKET_STATUS_LABEL[to]}.` };
}

/**
 * Restore the last approved version of a product whose edit was not
 * approved: the approved copy is written back, then the product goes through
 * approval as usual. Stock is left as it is.
 */
export async function restoreApproved(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row) return fail("This product was not found.");
  const approved = row.approvedCopy as ProductContent | null;
  if (!approved || row.shopifyProductId === null) return fail("There is no approved version of this product to restore.");
  if (row.deletedAt) return fail("The vendor deleted this product. Restore it first.");
  if (isPublished(row.status as MarketStatus)) return fail("This product is on sale. There is nothing to restore.");
  try {
    const now = await readProduct(graphql, shop, row.shopifyProductId);
    if (!now) return fail("This product is no longer in Shopify.");
    // Ids that no longer exist in Shopify can't be sent back: those variants and pictures are made again.
    const variantIds = new Set(now.content.variants.map((v) => v.id)), mediaIds = new Set(now.content.media.map((m) => m.id));
    const copy: ProductContent = {
      ...approved, metafields: [],
      media: approved.media.flatMap((m) => (m.id && mediaIds.has(m.id) ? [m] : m.url ? [{ url: m.url, alt: m.alt, kind: m.kind }] : [])),
      variants: approved.variants.map((v) => ({ ...v, id: v.id && variantIds.has(v.id) ? v.id : null, mediaId: v.mediaId && mediaIds.has(v.mediaId) ? v.mediaId : null, quantity: null })),
    };
    await saveProduct(graphql, copy, { id: row.shopifyProductId, vendor: row.vendor.vendorName, status: "DRAFT", locationId: null, writeQuantities: false });
  } catch (e) {
    return fail(`The approved version could not be written back: ${says(e)}`);
  }
  await db.auditLog.create({ data: { shop, actor, action: "product.updated", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, restored: "last approved version" } } });
  const r = await approveProduct(db, graphql, shop, id, actor, "active");
  return r.ok ? { ok: true, message: `The last approved version of “${approved.title}” is back on sale.` } : r;
}

/** A product the vendor deleted: bring it back as a Draft. */
export async function restoreDeleted(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row?.deletedAt) return fail("This product is not one the vendor deleted.");
  try {
    if (row.shopifyProductId !== null && (await setShopifyStatus(graphql, row.shopifyProductId, "DRAFT")) !== "DRAFT") return fail("Shopify did not confirm the change.");
  } catch (e) {
    return fail(`Shopify did not take the change: ${says(e)}`);
  }
  await db.$transaction([
    db.marketplaceProduct.update({ where: { id: row.id }, data: { deletedAt: null, deletedBy: null, status: "draft", shopifyStatus: "DRAFT", version: { increment: 1 } } }),
    db.auditLog.create({ data: { shop, actor, action: "product.deleted", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, where: "restored by the team; it is a Draft again" } } }),
  ]);
  if (row.shopifyProductId !== null) await writeStatusCopy(graphql, row.shopifyProductId, "draft").catch(() => {});
  return { ok: true, message: `“${row.title}” is restored as a Draft. The vendor sees it again.` };
}

/** A product the vendor deleted: delete it from Shopify and from here, for good. */
export async function deleteForGood(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row?.deletedAt) return fail("Only a product the vendor deleted can be deleted for good here.");
  try {
    if (row.shopifyProductId !== null && (await readSummary(graphql, shop, row.shopifyProductId))) await deleteProduct(graphql, row.shopifyProductId);
  } catch (e) {
    return fail(`Shopify did not delete the product: ${says(e)}`);
  }
  await db.$transaction([
    db.marketplaceProduct.delete({ where: { id: row.id } }),
    db.auditLog.create({ data: { shop, actor, action: "product.deleted", target: target(row), detail: { title: row.title, vendor: row.vendor.vendorName, where: "deleted for good by the team" } } }),
  ]);
  return { ok: true, message: `“${row.title}” is deleted for good.` };
}

/**
 * A product under Problems: read it from Shopify again and settle it.
 * `toDraft` first puts a product that is live in Shopify without approval
 * back to Draft there.
 */
export async function settleProblem(db: PrismaClient, graphql: AdminGraphql, shop: string, id: string, actor: string, toDraft = false): Promise<TeamResult> {
  const row = await find(db, shop, id);
  if (!row) return fail("This product was not found.");
  try {
    if (row.shopifyProductId === null) {
      // The vendor's first save never reached Shopify, so only this line exists.
      await db.marketplaceProduct.delete({ where: { id: row.id } });
      await db.auditLog.create({ data: { shop, actor, action: "product.synced", target: target(row), detail: { title: row.title, removed: "never reached Shopify" } } });
      return { ok: true, message: `“${row.title}” never reached Shopify, so its line is removed.` };
    }
    if (toDraft && (await setShopifyStatus(graphql, row.shopifyProductId, "DRAFT")) !== "DRAFT") return fail("Shopify did not confirm the product as Draft.");
    const s = await readSummary(graphql, shop, row.shopifyProductId);
    if (!s) {
      await removeFromIndex(db, shop, row.shopifyProductId, actor);
      return { ok: true, message: `“${row.title}” is no longer in Shopify, so it is removed from the list.` };
    }
    await db.marketplaceProduct.update({ where: { id: row.id }, data: { syncState: "in_step", syncError: null } });
    await indexSummary(db, shop, s, actor);
    const after = await db.marketplaceProduct.findUnique({ where: { id: row.id }, select: { syncState: true } });
    if (after?.syncState === "out_of_step") return fail("In Shopify this product is on sale, but it has not been approved here. Approve it, or put it back to Draft.");
    return { ok: true, message: `“${row.title}” is in step with Shopify again.` };
  } catch (e) {
    return fail(`Shopify could not be read: ${says(e)}`);
  }
}

// --------------------------------------------------------------------------
// Several at once
// --------------------------------------------------------------------------

async function titles(db: PrismaClient, shop: string, ids: string[]) {
  const rows = await db.marketplaceProduct.findMany({ where: { shop, id: { in: ids } }, select: { id: true, title: true } });
  const by = new Map(rows.map((r) => [r.id, r.title]));
  return (id: string) => by.get(id) ?? "A product";
}
const n = (count: number) => `${count} ${count === 1 ? "product" : "products"}`;

export async function approveProducts(db: PrismaClient, graphql: AdminGraphql, shop: string, ids: string[], actor: string): Promise<BulkResult> {
  return runEach(ids, (id) => approveProduct(db, graphql, shop, id, actor), (k) => `${n(k)} approved and on sale.`, await titles(db, shop, ids));
}
export async function disapproveProducts(db: PrismaClient, graphql: AdminGraphql, shop: string, ids: string[], actor: string, reason: string): Promise<BulkResult> {
  return runEach(ids, (id) => disapproveProduct(db, graphql, shop, id, actor, reason), (k) => `${n(k)} disapproved.`, await titles(db, shop, ids));
}
export async function setTeamStatuses(db: PrismaClient, graphql: AdminGraphql, shop: string, ids: string[], to: unknown, actor: string): Promise<BulkResult> {
  if (!isMarketStatus(to)) return { ok: false, error: "Choose a status.", done: 0, failed: 0 };
  return runEach(ids, (id) => setTeamStatus(db, graphql, shop, id, to, actor), (k) => `${n(k)} set to ${MARKET_STATUS_LABEL[to]}.`, await titles(db, shop, ids));
}

// --------------------------------------------------------------------------
// The product-type list (Settings)
// --------------------------------------------------------------------------

export const TYPES_MAX = 300;
export async function saveProductTypes(db: PrismaClient, shop: string, text: string, actor: string): Promise<TeamResult> {
  const seen = new Set<string>();
  const types = text.split(/\r?\n/).map((t) => t.trim().replace(/\s+/g, " ")).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  if (types.length > TYPES_MAX) return fail(`The list can hold up to ${TYPES_MAX} types.`);
  if (types.some((t) => t.length > 255)) return fail("A product type can be up to 255 characters.");
  await db.portalSetting.upsert({ where: { shop }, create: { shop, productTypes: types }, update: { productTypes: types } });
  await db.auditLog.create({ data: { shop, actor, action: "settings.product_types_saved", detail: { count: types.length } } });
  return { ok: true, message: types.length ? `Saved. Vendors now choose from ${types.length} product ${types.length === 1 ? "type" : "types"}.` : "Saved. With an empty list, vendors type the product type themselves." };
}
