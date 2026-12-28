import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { PrismaClient, Prisma } from "@prisma/client";
import { normaliseEmail, isValidEmail } from "../vendors/vendors.server";
import { mailLoginLocked, mailPasswordChanged, mailSignupReceived } from "../mail/notify.server";
import { acceptTerms, currentTerms } from "../terms/terms.server";

/**
 * Vendor sign-in (email + password), sign-up, password reset and sessions.
 *
 * Passwords: scrypt (N=2^15, r=8, p=1) with a random 16-byte salt per password;
 *   only "scrypt$N$r$p$salt$hash" is stored. At least 10 characters.
 * Lockout: 5 wrong passwords for an email in 15 minutes locks that email for
 *   15 minutes; 30 failed tries from one IP per hour blocks that IP.
 * Sign-up: name, brand name, email, phone and password. A new account is "pending" and sees no order
 *   data until the team approves it and links it to a Shopify vendor.
 * Invited (added by the team, or as staff by an owner): the account opens only through the link mailed
 *   to that address (invite.server.ts). Typing an invited address into the sign-up form proves nothing,
 *   so it only sends that link again.
 * Reset: link with a random token (only its hash stored), single use, 30 minutes.
 *   Setting a new password ends every session of that person.
 * Sessions: random 256-bit token in an HttpOnly cookie; only its SHA-256 is
 *   stored. End after 12 h idle, 7 days, sign-out, password change, or when
 *   the team pauses the vendor or removes the person.
 */

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 32;

import { MAX_PASSWORD, MIN_PASSWORD } from "./rules";
import { tr } from "../i18n/t";
export { MAX_PASSWORD, MIN_PASSWORD };
export const LOCK_FAILS = 5;
export const LOCK_WINDOW_MS = 15 * 60 * 1000;
export const IP_FAILS_PER_HOUR = 30;
export const SIGNUPS_PER_IP_PER_HOUR = 5;
// High enough that a real person never meets it, low enough that the public
// forgot-password page can't be used to flood someone's inbox.
export const RESETS_PER_EMAIL_PER_HOUR = 10;
export const RESET_TTL_MS = 30 * 60 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const HANDOFF_TTL_MS = 60 * 1000;
export const TEAM_VIEW_MS = 60 * 60 * 1000;
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 5 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export const COOKIE_NAME = "__Host-vp_session";

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

export function passwordProblem(pw: string, email?: string): string | null {
  if (pw.length < MIN_PASSWORD) return tr("Use at least {min} characters.", { min: MIN_PASSWORD });
  if (pw.length > MAX_PASSWORD) return tr("That password is too long.");
  if (/^\d+$/.test(pw)) return tr("Use letters as well as numbers.");
  if (new Set(pw).size < 4) return tr("That password is too easy to guess.");
  if (email && pw.toLowerCase().includes(email.split("@")[0].toLowerCase()) && email.split("@")[0].length >= 4) {
    return tr("Don't use your email name in the password.");
  }
  return null;
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw.normalize("NFKC"), salt, KEYLEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function checkPassword(pw: string, stored: string | null | undefined): Promise<boolean> {
  // Always do the work, so a missing account takes as long as a wrong password.
  const parts = (stored ?? "").split("$");
  const ok = parts.length === 6 && parts[0] === "scrypt";
  const salt = ok ? Buffer.from(parts[4], "base64") : randomBytes(16);
  const opts = ok ? { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]), maxmem: SCRYPT.maxmem } : SCRYPT;
  const expected = ok ? Buffer.from(parts[5], "base64") : randomBytes(KEYLEN);
  const actual = await scrypt(pw.normalize("NFKC").slice(0, MAX_PASSWORD), salt, expected.length, opts);
  return ok && timingSafeEqual(actual, expected);
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

type Ctx = { shop: string; ip?: string | null; userAgent?: string | null; now?: Date };
/** `brandRequired`: the registration form asks every new applicant for a brand name; it is checked here, on the server. */
type SignupCtx = Ctx & { brandRequired?: boolean };

// ---------------------------------------------------------------------------
// Sign-up
// ---------------------------------------------------------------------------

/** Sign-up asks for the seller's own details and the brand name; business details and the rest of the brand details come later, on My brand. */
export type SignupInput = {
  /** The seller's own name: a person. */
  name: string;
  /** The brand customers will see. It may be the same as the registered company name, which is asked for later with the business details. */
  brandName?: string;
  email: string;
  password: string;
  phone: string;
  /** The version of the seller terms the person ticked "I accept" for; empty when they didn't. */
  termsVersion?: string;
};

export type SignupResult =
  | { ok: true; status: "pending"; token: string; expiresAt: Date }
  /** The address was invited: nobody is signed in, and the caller mails the link to choose a password (sendInvite). */
  | { ok: true; status: "invited"; userId: string; email: string }
  | { ok: false; errors: Record<string, string> };

const clip = (s: string | undefined, n: number) => (s ?? "").trim().slice(0, n);
export const GST = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PHONE = /^\+?[0-9 ()-]{8,20}$/;

export function validateSignup(raw: SignupInput) {
  const v = {
    name: clip(raw.name, 120),
    brandName: clip(raw.brandName ?? "", 120),
    email: normaliseEmail(clip(raw.email, 254)),
    phone: clip(raw.phone, 20),
  };
  const errors: Record<string, string> = {};
  if (!v.name) errors.name = tr("Enter your name.");
  if (!isValidEmail(v.email)) errors.email = tr("Enter a valid email address.");
  if (!PHONE.test(v.phone)) errors.phone = tr("Enter a phone number with at least 8 digits.");
  const pw = passwordProblem(raw.password ?? "", v.email);
  if (pw) errors.password = pw;
  return { v, errors };
}

/**
 * Creates the account: a pending application with no vendor and no order data,
 * and a session, so the applicant lands on "under review". For an invited
 * email nothing is created, stored or opened: whoever filled in the form has
 * not shown that the address is theirs.
 */
export async function signUp(db: PrismaClient, raw: SignupInput, ctx: SignupCtx): Promise<SignupResult> {
  const { v, errors } = validateSignup(raw);
  // With seller terms published, nobody registers without accepting the version in effect.
  const terms = await currentTerms(db, ctx.shop);
  if (terms && Number(raw.termsVersion) !== terms.version) {
    errors.terms = raw.termsVersion
      ? tr("The Seller Terms and Conditions were updated while you were filling this in. Please read the new version and accept it.")
      : tr("Please read and accept the Seller Terms and Conditions to create your account.");
  }
  // A new applicant says which brand they sell under. Someone the team invited to a vendor already has one.
  if (ctx.brandRequired && !v.brandName) {
    const invited = isValidEmail(v.email)
      ? await db.vendorUser.findUnique({ where: { shop_email: { shop: ctx.shop, email: v.email } }, select: { status: true, vendorId: true } })
      : null;
    if (!(invited && invited.status === "invited" && invited.vendorId)) errors.brandName = tr("Enter your brand name.");
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  const now = ctx.now ?? new Date();

  if (ctx.ip) {
    const recent = await db.auditLog.count({ where: { action: "signup.created", at: { gte: new Date(now.getTime() - HOUR) }, detail: { path: ["ip"], equals: ctx.ip } } });
    if (recent >= SIGNUPS_PER_IP_PER_HOUR) return { ok: false, errors: { form: tr("Too many sign-ups from this network. Please try again later.") } };
  }

  const existing = await db.vendorUser.findUnique({ where: { shop_email: { shop: ctx.shop, email: v.email } }, include: { vendor: true } });
  if (existing && existing.status !== "invited") {
    return { ok: false, errors: { email: tr("An account with this email already exists. Sign in, or use “Forgot password”.") } };
  }

  const audit = (target: string, invited: boolean) =>
    db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${v.email}`, action: "signup.created", target: `user:${target}`, detail: { status: invited ? "invited" : "pending", invited, ip: ctx.ip ?? null } } });

  // Never opens the account, and keeps nothing of what was typed, the password least of all.
  if (existing) {
    await audit(existing.id, true);
    return { ok: true, status: "invited", userId: existing.id, email: existing.email };
  }

  // The brand name is kept with the application: the team reads it when it links the person to a vendor.
  const application: Prisma.InputJsonValue = { submittedAt: now.toISOString(), ...(v.brandName ? { brandName: v.brandName } : {}) };
  const user = await db.vendorUser.create({
    data: { shop: ctx.shop, email: v.email, name: v.name, phone: v.phone, passwordHash: await hashPassword(raw.password), application, status: "pending" },
  });
  await audit(user.id, false);
  if (terms) await acceptTerms(db, ctx.shop, user.id, terms.version, "signup", { ip: ctx.ip, userAgent: ctx.userAgent, now });
  await mailSignupReceived(db, ctx.shop, user);
  return { ok: true, status: "pending", ...(await createSession(db, user.id, ctx)) };
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

export type SignInResult =
  | { ok: true; status: "active" | "pending"; token: string; expiresAt: Date }
  | { ok: false; reason: "wrong" | "locked" };

export async function signIn(db: PrismaClient, rawEmail: string, password: string, ctx: Ctx): Promise<SignInResult> {
  const email = normaliseEmail(rawEmail).slice(0, 254);
  const now = ctx.now ?? new Date();
  const lockSince = new Date(now.getTime() - LOCK_WINDOW_MS);

  const [emailFails, ipFails] = await Promise.all([
    db.loginAttempt.count({ where: { shop: ctx.shop, email, success: false, createdAt: { gte: lockSince } } }),
    ctx.ip ? db.loginAttempt.count({ where: { ip: ctx.ip, success: false, createdAt: { gte: new Date(now.getTime() - HOUR) } } }) : Promise.resolve(0),
  ]);
  if (emailFails >= LOCK_FAILS || ipFails >= IP_FAILS_PER_HOUR) {
    await db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${email}`, action: "login.locked", detail: { ip: ctx.ip ?? null } } });
    // Only when this address itself had too many wrong tries, not when a whole network is held back.
    if (emailFails >= LOCK_FAILS) await mailLoginLocked(db, ctx.shop, email, Math.round(LOCK_WINDOW_MS / 60000), now);
    return { ok: false, reason: "locked" };
  }

  const user = isValidEmail(email) ? await db.vendorUser.findUnique({ where: { shop_email: { shop: ctx.shop, email } }, include: { vendor: true } }) : null;
  const passwordOk = await checkPassword(password ?? "", user?.passwordHash);
  const allowed = Boolean(
    user && passwordOk &&
    (user.status === "pending" || (user.status === "active" && (user.vendor?.status === "active" || user.vendor?.status === "pending"))),
  );

  await db.loginAttempt.create({ data: { shop: ctx.shop, email, ip: ctx.ip ?? null, success: allowed, createdAt: now } });
  if (!allowed || !user) {
    await db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${email}`, action: "login.failed", detail: { ip: ctx.ip ?? null } } });
    return { ok: false, reason: "wrong" };
  }

  await db.vendorUser.update({ where: { id: user.id }, data: { lastLoginAt: now } });
  await db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${email}`, action: "login.success", detail: { vendor: user.vendor?.vendorName ?? null, status: user.status, ip: ctx.ip ?? null } } });
  // A vendor under review: its people get in, but only as far as the "under review" page.
  const full = user.status === "active" && user.vendor?.status === "active";
  return { ok: true, status: full ? "active" : "pending", ...(await createSession(db, user.id, ctx)) };
}

async function createSession(db: PrismaClient, vendorUserId: string, ctx: Ctx, teamViewer: string | null = null) {
  const now = ctx.now ?? new Date();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + (teamViewer ? TEAM_VIEW_MS : SESSION_MAX_MS));
  await db.portalSession.create({
    data: { tokenHash: hashToken(token), vendorUserId, expiresAt, createdAt: now, lastSeenAt: now, ip: ctx.ip ?? null, userAgent: ctx.userAgent?.slice(0, 300) ?? null, teamViewer },
  });
  return { token, expiresAt };
}

// ---------------------------------------------------------------------------
// Team view: the Setu Store team opens a vendor's portal from Shopify admin
// ---------------------------------------------------------------------------

export type HandoffResult = { ok: true; token: string } | { ok: false; error: string };

/**
 * Called only from a Shopify-admin action (the team is signed in to Shopify).
 * Makes a one-time token, valid 60 seconds, for a read-only view of this
 * vendor's portal as its owner sees it. Needs an active vendor with someone
 * who can sign in.
 */
export async function createTeamHandoff(db: PrismaClient, shop: string, vendorId: string, teamViewer: string, ctx: { now?: Date } = {}): Promise<HandoffResult> {
  const now = ctx.now ?? new Date();
  const vendor = await db.vendor.findFirst({ where: { id: vendorId, shop }, include: { users: { where: { status: "active" }, orderBy: { createdAt: "asc" } } } });
  if (!vendor) return { ok: false, error: "Vendor not found" };
  if (vendor.status === "paused") return { ok: false, error: "This vendor is paused. Make it active to view its portal." };
  if (vendor.status !== "active") return { ok: false, error: "This vendor needs approval, so its people see only the “under review” page. Make it active to view its portal." };
  const as = vendor.users.find((u) => u.role === "owner") ?? vendor.users[0];
  if (!as) return { ok: false, error: "No one from this vendor has an active account yet, so there's no portal to view." };
  const token = randomBytes(32).toString("base64url");
  await db.portalHandoff.create({ data: { tokenHash: hashToken(token), vendorUserId: as.id, teamViewer: teamViewer.slice(0, 200), expiresAt: new Date(now.getTime() + HANDOFF_TTL_MS), createdAt: now } });
  await db.auditLog.create({ data: { shop, actor: teamViewer, action: "portal.team_view_opened", target: `vendor:${vendor.id}`, detail: { as: as.email } } });
  return { ok: true, token };
}

/** Swaps a team-view token (once, within 60 s) for a read-only session lasting an hour. */
export async function redeemTeamHandoff(db: PrismaClient, token: string, ctx: Ctx): Promise<{ token: string; expiresAt: Date } | null> {
  const now = ctx.now ?? new Date();
  if (!token || token.length < 20 || token.length > 100) return null;
  const h = await db.portalHandoff.findUnique({ where: { tokenHash: hashToken(token) }, include: { vendorUser: { include: { vendor: true } } } });
  if (!h || h.usedAt || h.expiresAt <= now || h.vendorUser.shop !== ctx.shop) return null;
  const claimed = await db.portalHandoff.updateMany({ where: { id: h.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) return null;
  const u = h.vendorUser;
  if (u.status !== "active" || !u.vendor || u.vendor.status !== "active") return null;
  return createSession(db, u.id, ctx, h.teamViewer);
}

// ---------------------------------------------------------------------------
// Forgot / reset password
// ---------------------------------------------------------------------------

/**
 * `why` and `retryInMinutes` are for the server's log and the development
 * notice only. They must never reach a visitor in production: the page gives
 * the same answer whatever happened.
 */
export type ResetRequest =
  | { status: "sent"; email: string; token: string; name: string | null }
  | { status: "silent"; why: "invalid" | "no_account" | "limit"; retryInMinutes?: number };

/** Same outward result whether or not the email has an account. */
export async function requestPasswordReset(db: PrismaClient, rawEmail: string, ctx: Ctx): Promise<ResetRequest> {
  const email = normaliseEmail(rawEmail).slice(0, 254);
  const now = ctx.now ?? new Date();
  if (!isValidEmail(email)) return { status: "silent", why: "invalid" };
  const user = await db.vendorUser.findUnique({ where: { shop_email: { shop: ctx.shop, email } } });
  if (!user || !["active", "pending", "invited"].includes(user.status)) return { status: "silent", why: "no_account" };
  const recent = await db.passwordReset.findMany({ where: { vendorUserId: user.id, createdAt: { gte: new Date(now.getTime() - HOUR) } }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
  if (recent.length >= RESETS_PER_EMAIL_PER_HOUR) {
    // Another link is allowed once the oldest of the last ones that count is an hour old.
    const free = recent[recent.length - RESETS_PER_EMAIL_PER_HOUR].createdAt.getTime() + HOUR;
    return { status: "silent", why: "limit", retryInMinutes: Math.max(1, Math.ceil((free - now.getTime()) / 60000)) };
  }

  const token = randomBytes(32).toString("base64url");
  await db.$transaction([
    db.passwordReset.updateMany({ where: { vendorUserId: user.id, usedAt: null }, data: { usedAt: now } }),
    db.passwordReset.create({ data: { tokenHash: hashToken(token), vendorUserId: user.id, ip: ctx.ip ?? null, expiresAt: new Date(now.getTime() + RESET_TTL_MS), createdAt: now } }),
  ]);
  await db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${email}`, action: "password.reset_requested", detail: { ip: ctx.ip ?? null } } });
  return { status: "sent", email, token, name: user.name };
}

export async function resetTokenValid(db: PrismaClient, shop: string, token: string, now = new Date()) {
  if (!token || token.length > 100) return false;
  const r = await db.passwordReset.findUnique({ where: { tokenHash: hashToken(token) }, include: { vendorUser: true } });
  return Boolean(r && !r.usedAt && r.expiresAt > now && r.vendorUser.shop === shop);
}

/** What a reset/invite link is for: "invite" when the person hasn't set a password yet. */
export async function resetLinkInfo(db: PrismaClient, shop: string, token: string, now = new Date()) {
  if (!token || token.length > 100) return { valid: false as const };
  const r = await db.passwordReset.findUnique({ where: { tokenHash: hashToken(token) }, include: { vendorUser: true } });
  if (!r || r.usedAt || r.expiresAt <= now || r.vendorUser.shop !== shop) return { valid: false as const };
  return { valid: true as const, invite: r.vendorUser.status === "invited", email: r.vendorUser.email };
}

/**
 * A set-password link for someone who was invited: what the invitation mail
 * carries (invite.server.ts). Works once and lasts 7 days; after that they
 * can use "Forgot password" with the same email. Links sent earlier stay
 * valid until a password is set, so nobody can break the link a person
 * already has by asking for another.
 */
export async function createInviteLink(db: PrismaClient, vendorUserId: string, ctx: Ctx): Promise<string> {
  const now = ctx.now ?? new Date();
  const token = randomBytes(32).toString("base64url");
  await db.passwordReset.create({ data: { tokenHash: hashToken(token), vendorUserId, ip: ctx.ip ?? null, expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdAt: now } });
  return token;
}

export type ResetResult = { ok: true } | { ok: false; error: string };

export async function resetPassword(db: PrismaClient, token: string, password: string, ctx: Ctx): Promise<ResetResult> {
  const now = ctx.now ?? new Date();
  const r = token && token.length <= 100 ? await db.passwordReset.findUnique({ where: { tokenHash: hashToken(token) }, include: { vendorUser: true } }) : null;
  if (!r || r.usedAt || r.expiresAt <= now || r.vendorUser.shop !== ctx.shop) return { ok: false, error: tr("This link has expired or was already used. Ask for a new one.") };
  const problem = passwordProblem(password ?? "", r.vendorUser.email);
  if (problem) return { ok: false, error: problem };

  const claimed = await db.passwordReset.updateMany({ where: { id: r.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) return { ok: false, error: tr("This link has expired or was already used. Ask for a new one.") };
  await db.$transaction([
    db.vendorUser.update({
      where: { id: r.vendorUserId },
      data: {
        passwordHash: await hashPassword(password),
        // Staff invited by their owner become active once they set a password.
        ...(r.vendorUser.status === "invited" && r.vendorUser.vendorId ? { status: "active" as const } : {}),
      },
    }),
    db.portalSession.updateMany({ where: { vendorUserId: r.vendorUserId, revokedAt: null }, data: { revokedAt: now } }),
    // Any other link this person was sent stops working too.
    db.passwordReset.updateMany({ where: { vendorUserId: r.vendorUserId, usedAt: null }, data: { usedAt: now } }),
    db.loginAttempt.deleteMany({ where: { shop: ctx.shop, email: r.vendorUser.email, success: false } }),
  ]);
  await db.auditLog.create({ data: { shop: ctx.shop, actor: `portal:${r.vendorUser.email}`, action: "password.reset", detail: { ip: ctx.ip ?? null } } });
  // Not for a first password set from an invitation: nothing was changed there.
  if (r.vendorUser.passwordHash) await mailPasswordChanged(db, ctx.shop, r.vendorUser);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type PortalIdentity = {
  sessionId: string;
  /** Set for a Setu Store team member viewing this vendor's portal from Shopify admin: read-only. */
  teamViewer: string | null;
  user: {
    id: string; email: string; name: string | null; status: "active" | "pending"; role: "owner" | "staff"; access: "view" | "edit";
    /** The newest version of the seller terms this person has accepted, or null. */
    termsVersion: number | null;
  };
  vendor: { id: string; vendorName: string; displayName: string } | null; // null while pending
  /** Set when the person's vendor needs approval: they see only that it is under review. The brand name. */
  reviewBrand: string | null;
};

/** Resolves a session token to the signed-in person, or null. The only source of "who is this". */
export async function getIdentity(db: PrismaClient, shop: string, token: string | null, now = new Date()): Promise<PortalIdentity | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const s = await db.portalSession.findUnique({ where: { tokenHash: hashToken(token) }, include: { vendorUser: { include: { vendor: true } } } });
  if (!s || s.revokedAt || s.expiresAt <= now || now.getTime() - s.lastSeenAt.getTime() > SESSION_IDLE_MS) return null;
  const u = s.vendorUser;
  if (u.shop !== shop) return null;

  let vendor: PortalIdentity["vendor"] = null;
  let reviewBrand: string | null = null;
  let status: "active" | "pending" = u.status === "active" ? "active" : "pending";
  if (u.status === "active") {
    if (!u.vendor || u.vendor.shop !== shop || u.vendor.status === "paused") return null;
    if (u.vendor.status === "pending") {
      // Signed in, but the vendor is under review: treated like a sign-up waiting for approval.
      status = "pending";
      reviewBrand = u.vendor.displayName || u.vendor.vendorName;
    } else {
      vendor = { id: u.vendor.id, vendorName: u.vendor.vendorName, displayName: u.vendor.displayName };
    }
  } else if (u.status !== "pending") {
    return null; // invited (no password yet), rejected, disabled
  }

  if (now.getTime() - s.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
    await db.portalSession.update({ where: { id: s.id }, data: { lastSeenAt: now } });
  }
  return { sessionId: s.id, teamViewer: s.teamViewer, user: { id: u.id, email: u.email, name: u.name, status, role: u.role, access: u.access, termsVersion: u.termsVersion }, vendor, reviewBrand };
}

export async function endSession(db: PrismaClient, token: string | null) {
  if (!token) return;
  await db.portalSession.updateMany({ where: { tokenHash: hashToken(token), revokedAt: null }, data: { revokedAt: new Date() } });
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

export function readSessionToken(request: Request): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== COOKIE_NAME) continue;
    try { return decodeURIComponent(v.join("=")); } catch { return null; } // not a cookie this app made
  }
  return null;
}

export const sessionCookie = (token: string, expiresAt: Date) =>
  `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=${expiresAt.toUTCString()}`;
export const clearSessionCookie = () => `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export { clientIp } from "./client-ip.server";
