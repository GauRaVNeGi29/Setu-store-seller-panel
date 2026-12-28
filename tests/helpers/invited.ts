import type { PrismaClient } from "@prisma/client";
import { createInviteLink, resetPassword, signIn } from "../../app/lib/portal/auth.server";
import { acceptTerms } from "../../app/lib/terms/terms.server";

/**
 * An invited person opens their account the only way there is: the link from
 * the invitation mail, a password, and then signing in. Returns their session.
 */
export async function joinInvited(
  db: PrismaClient,
  p: { email: string; password: string; name?: string; phone?: string; termsVersion?: string },
  ctx: { shop: string; ip?: string; userAgent?: string },
) {
  const user = await db.vendorUser.findUniqueOrThrow({ where: { shop_email: { shop: ctx.shop, email: p.email.toLowerCase() } } });
  const set = await resetPassword(db, await createInviteLink(db, user.id, ctx), p.password, ctx);
  if (!set.ok) throw new Error(set.error);
  await db.vendorUser.update({ where: { id: user.id }, data: { name: p.name ?? user.name, phone: p.phone ?? user.phone } });
  if (p.termsVersion) await acceptTerms(db, ctx.shop, user.id, Number(p.termsVersion), "sign-in", {});
  await db.passwordReset.deleteMany({ where: { vendorUserId: user.id } }); // tests count the links they ask for themselves
  const r = await signIn(db, p.email, p.password, ctx);
  if (!r.ok) throw new Error(r.reason);
  return r;
}
