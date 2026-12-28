import type { PrismaClient } from "@prisma/client";

/**
 * Clears records that have done their job, once a day (mail/daily.server.ts).
 * Most of them hold a network address or an email address, which shouldn't be
 * kept for longer than they are of use, and the database is billed by size.
 *
 * The audit log is not touched: it is the record of who changed what.
 */
export const LOGIN_TRIES_KEPT_DAYS = 90;
export const FINISHED_KEPT_DAYS = 30;

export async function clearOldRecords(db: PrismaClient, now = new Date()) {
  const ago = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const finished = { lt: ago(FINISHED_KEPT_DAYS) };
  const done = await Promise.all([
    db.loginAttempt.deleteMany({ where: { createdAt: { lt: ago(LOGIN_TRIES_KEPT_DAYS) } } }),
    db.portalSession.deleteMany({ where: { expiresAt: finished } }),
    db.passwordReset.deleteMany({ where: { expiresAt: finished } }),
    db.portalHandoff.deleteMany({ where: { expiresAt: finished } }),
    db.syncOAuthState.deleteMany({ where: { expiresAt: finished } }),
    db.syncWebhookEvent.deleteMany({ where: { receivedAt: finished } }),
  ]);
  return done.reduce((n, r) => n + r.count, 0);
}
