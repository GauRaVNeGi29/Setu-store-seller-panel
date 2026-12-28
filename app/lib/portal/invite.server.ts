import type { PrismaClient } from "@prisma/client";
import { sendSecret } from "../mail/queue.server";
import { mailEnv } from "../mail/config.server";
import { mailBaseUrl, type Env } from "../mail/transport.server";
import { finishSecret, type Sent } from "./email.server";
import { createInviteLink, RESETS_PER_EMAIL_PER_HOUR } from "./auth.server";

/**
 * Mails an invited person the link that opens their account: choosing a
 * password through it is what proves the address is theirs. Sent when the
 * team adds someone, and again when someone fills in the sign-up form with an
 * invited address.
 *
 * Returns null when the address has had its share of links this hour.
 * Throws if the mail couldn't be handed over, so the page can say so.
 */
export async function sendInvite(db: PrismaClient, shop: string, userId: string, o: { baseUrl?: string; ip?: string | null; now?: Date; env?: Env } = {}): Promise<Sent | null> {
  const env = o.env ?? process.env;
  const now = o.now ?? new Date();
  const user = await db.vendorUser.findFirst({ where: { id: userId, shop, status: "invited" }, include: { vendor: true } });
  if (!user?.vendor) return null;
  const recent = await db.passwordReset.count({ where: { vendorUserId: user.id, createdAt: { gte: new Date(now.getTime() - 60 * 60 * 1000) } } });
  if (recent >= RESETS_PER_EMAIL_PER_HOUR) return null;

  const token = await createInviteLink(db, user.id, { shop, ip: o.ip, now });
  const base = o.baseUrl || mailBaseUrl(await mailEnv(db, shop, env));
  const link = `${base}/portal/reset?token=${encodeURIComponent(token)}`;
  const brand = user.vendor.displayName || user.vendor.vendorName;
  const inviter = user.invitedById ? await db.vendorUser.findUnique({ where: { id: user.invitedById }, select: { name: true, email: true } }) : null;
  const to = { email: user.email, name: user.name };
  const opts = { vendorId: user.vendorId, env };
  const mail = inviter
    ? await sendSecret(db, shop, "staff_invite", to, { brand, invitedBy: inviter.name || inviter.email, link }, opts)
    : await sendSecret(db, shop, "person_added", to, { brand, role: user.role, link }, opts);
  return finishSecret(mail, user.email, env);
}
