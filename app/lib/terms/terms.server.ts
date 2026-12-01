import type { PrismaClient } from "@prisma/client";
import { TERMS_BODY_MAX, TERMS_BODY_MIN, TERMS_DEFAULT_TITLE, TERMS_TITLE_MAX } from "./format";

/**
 * Seller Terms and Conditions.
 *
 * The team writes a draft on the Settings page and publishes it. Each publish
 * is a new numbered version that is never changed afterwards. A person
 * accepts the current version when they register; someone who already has an
 * account is asked to accept at their next sign-in when a version says so.
 * Every acceptance is kept with its version, time and where it came from.
 *
 * With nothing published there is nothing to accept, and the portal behaves
 * as it did before.
 */

export type Terms = { version: number; title: string; body: string; publishedAt: string };
type Result = { ok: true; message: string } | { ok: false; error: string; errors?: Record<string, string> };

const shape = (t: { version: number; title: string; body: string; publishedAt: Date }): Terms =>
  ({ version: t.version, title: t.title, body: t.body, publishedAt: t.publishedAt.toISOString() });

/** The terms in effect: the newest published version, or null when none is published. */
export async function currentTerms(db: PrismaClient, shop: string): Promise<Terms | null> {
  const t = await db.termsVersion.findFirst({ where: { shop }, orderBy: { version: "desc" } });
  return t && shape(t);
}

/**
 * The version a person who already has an account must have accepted to use
 * the portal: the newest one published with "everyone must accept". 0 when
 * there is none.
 */
export async function requiredVersion(db: PrismaClient, shop: string): Promise<number> {
  const t = await db.termsVersion.findFirst({ where: { shop, mustAccept: true }, orderBy: { version: "desc" }, select: { version: true } });
  return t?.version ?? 0;
}

/** Whether this person has to accept the terms before going further. */
export async function owesAcceptance(db: PrismaClient, shop: string, accepted: number | null): Promise<boolean> {
  return (accepted ?? 0) < (await requiredVersion(db, shop));
}

/**
 * Records that a person accepts the current terms. `version` is the version
 * they were shown: if a newer one was published in between, nothing is
 * recorded and they are asked to read the new one.
 */
export async function acceptTerms(
  db: PrismaClient, shop: string, vendorUserId: string, version: number, via: "signup" | "sign-in",
  ctx: { ip?: string | null; userAgent?: string | null; now?: Date } = {},
): Promise<{ ok: true; version: number } | { ok: false; reason: "none" | "outdated" }> {
  const current = await currentTerms(db, shop);
  if (!current) return { ok: false, reason: "none" };
  if (version !== current.version) return { ok: false, reason: "outdated" };
  const user = await db.vendorUser.findFirst({ where: { id: vendorUserId, shop }, select: { id: true, email: true, termsVersion: true } });
  if (!user) return { ok: false, reason: "none" };
  const now = ctx.now ?? new Date();
  await db.$transaction([
    db.termsAcceptance.upsert({
      where: { vendorUserId_version: { vendorUserId, version } },
      create: { shop, vendorUserId, version, via, ip: ctx.ip?.slice(0, 64) ?? null, userAgent: ctx.userAgent?.slice(0, 300) ?? null, acceptedAt: now },
      update: {},
    }),
    db.vendorUser.update({ where: { id: vendorUserId }, data: { termsVersion: Math.max(user.termsVersion ?? 0, version) } }),
    db.auditLog.create({ data: { shop, actor: `portal:${user.email}`, action: "terms.accepted", target: `user:${vendorUserId}`, detail: { version, via } } }),
  ]);
  return { ok: true, version };
}

// ---------------------------------------------------------------------------
// The team's side (Settings page)
// ---------------------------------------------------------------------------

function cleanDraft(rawTitle: unknown, rawBody: unknown) {
  const title = String(rawTitle ?? "").replace(/\s+/g, " ").trim();
  const body = String(rawBody ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").trim();
  const errors: Record<string, string> = {};
  if (title.length > TERMS_TITLE_MAX) errors.title = `Keep the title under ${TERMS_TITLE_MAX} characters.`;
  if (body.length > TERMS_BODY_MAX) errors.body = `The terms are too long (${body.length.toLocaleString("en-IN")} characters; the limit is ${TERMS_BODY_MAX.toLocaleString("en-IN")}).`;
  return { title, body, errors };
}

export async function saveTermsDraft(db: PrismaClient, shop: string, rawTitle: unknown, rawBody: unknown, actor: string, now = new Date()): Promise<Result> {
  const { title, body, errors } = cleanDraft(rawTitle, rawBody);
  if (Object.keys(errors).length) return { ok: false, error: "The draft wasn't saved.", errors };
  const data = { termsDraftTitle: title || null, termsDraftBody: body || null, termsDraftAt: now, termsDraftBy: actor, updatedBy: actor };
  await db.portalSetting.upsert({ where: { shop }, create: { shop, ...data }, update: data });
  return { ok: true, message: body ? "Draft saved. Sellers don't see it until you publish it." : "Draft cleared." };
}

/**
 * Publishes the given text as the next version. The first version always
 * applies to everyone; for a later one the team chooses whether people who
 * already have an account must accept it again.
 */
export async function publishTerms(
  db: PrismaClient, shop: string, rawTitle: unknown, rawBody: unknown, mustAccept: boolean, actor: string, now = new Date(),
): Promise<Result & { version?: number }> {
  const { title, body, errors } = cleanDraft(rawTitle, rawBody);
  if (!errors.body && body.length < TERMS_BODY_MIN) errors.body = "Write the terms before you publish them.";
  if (!errors.body && /\[[^\]\n]{2,}\]/.test(body)) errors.body = "Some parts in [square brackets] are still to be filled in. Replace them, then publish.";
  if (Object.keys(errors).length) return { ok: false, error: "Not published.", errors };

  const last = await db.termsVersion.findFirst({ where: { shop }, orderBy: { version: "desc" } });
  if (last && last.body === body && last.title === (title || TERMS_DEFAULT_TITLE)) {
    return { ok: false, error: `Nothing has changed since version ${last.version}, so there is nothing new to publish.` };
  }
  const version = (last?.version ?? 0) + 1;
  const everyone = version === 1 ? true : mustAccept;
  await db.$transaction([
    db.termsVersion.create({ data: { shop, version, title: title || TERMS_DEFAULT_TITLE, body, mustAccept: everyone, publishedBy: actor, publishedAt: now } }),
    // The published text stays in the editor as the starting point for the next change.
    db.portalSetting.upsert({
      where: { shop },
      create: { shop, termsDraftTitle: title || null, termsDraftBody: body, termsDraftAt: now, termsDraftBy: actor, updatedBy: actor },
      update: { termsDraftTitle: title || null, termsDraftBody: body, termsDraftAt: now, termsDraftBy: actor, updatedBy: actor },
    }),
    db.auditLog.create({ data: { shop, actor, action: "terms.published", target: "terms", detail: { version, mustAccept: everyone } } }),
  ]);
  return {
    ok: true, version,
    message: `Version ${version} is published. New sellers must accept it to register${everyone ? ", and everyone who already has an account is asked to accept it when they next sign in" : "; people who already have an account are not asked again"}.`,
  };
}

/** What the Settings page shows about the terms. */
export async function termsOverview(db: PrismaClient, shop: string) {
  const [setting, versions, people] = await Promise.all([
    db.portalSetting.findUnique({ where: { shop }, select: { termsDraftTitle: true, termsDraftBody: true, termsDraftAt: true, termsDraftBy: true } }),
    db.termsVersion.findMany({ where: { shop }, orderBy: { version: "desc" } }),
    db.vendorUser.findMany({
      where: { shop, status: { in: ["active", "pending"] } },
      select: { id: true, email: true, name: true, termsVersion: true, vendor: { select: { displayName: true, vendorName: true } } },
      orderBy: { email: "asc" },
    }),
  ]);
  const counts = new Map((await db.termsAcceptance.groupBy({ by: ["version"], where: { shop }, _count: { _all: true } })).map((c) => [c.version, c._count._all]));
  const current = versions[0] ?? null;
  const required = versions.find((v) => v.mustAccept)?.version ?? 0;
  const waiting = people.filter((p) => (p.termsVersion ?? 0) < required);
  const draftBody = setting?.termsDraftBody ?? "";
  const draftTitle = setting?.termsDraftTitle ?? "";
  return {
    current: current && shape(current),
    required,
    draft: {
      title: draftTitle, body: draftBody,
      savedAt: setting?.termsDraftAt?.toISOString() ?? null, savedBy: setting?.termsDraftBy?.replace(/^admin:/, "") ?? null,
      // Whether the editor holds something that isn't what sellers see now.
      differs: !!draftBody && (!current || current.body !== draftBody || current.title !== (draftTitle || TERMS_DEFAULT_TITLE)),
    },
    versions: versions.map((v) => ({
      version: v.version, title: v.title, publishedAt: v.publishedAt.toISOString(), publishedBy: v.publishedBy?.replace(/^admin:/, "") ?? null,
      mustAccept: v.mustAccept, accepted: counts.get(v.version) ?? 0, length: v.body.length,
    })),
    people: { total: people.length, accepted: people.length - waiting.length },
    waiting: waiting.slice(0, 50).map((p) => ({ email: p.email, name: p.name, brand: p.vendor?.displayName || p.vendor?.vendorName || null, accepted: p.termsVersion })),
    waitingMore: Math.max(0, waiting.length - 50),
  };
}

/** One published version in full, for the team to read. */
export async function termsVersionText(db: PrismaClient, shop: string, version: number): Promise<Terms | null> {
  const t = Number.isInteger(version) ? await db.termsVersion.findUnique({ where: { shop_version: { shop, version } } }) : null;
  return t && shape(t);
}
