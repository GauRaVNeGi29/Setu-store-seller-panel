import type { PrismaClient } from "@prisma/client";
import { sendSecret } from "../mail/queue.server";
import type { Env } from "../mail/transport.server";

/**
 * The two portal mails that carry a one-time link: password reset and staff
 * invite. They go out at once (the person is waiting) through the same mail
 * service and log as every other mail (app/lib/mail), but the log never keeps
 * the link.
 *
 * When the mail can't really be sent (no mail service, or Test is on and the
 * address isn't on the test list):
 *  - on a PC (`npm run dev`) the link is printed in the terminal, and with
 *    PORTAL_DEV_SHOW_EMAILS=true also shown on the page that sent it, because
 *    the Shopify CLI terminal doesn't always display app output;
 *  - on the hosted app it is refused and the page says the mail couldn't be
 *    sent, so a one-time link is never only written to a log there.
 */

/** Whether a link that wasn't really mailed may be shown on the page. Never in production. */
export function showDevEmailsOnPage(env: Env = process.env) {
  return env.NODE_ENV !== "production" && env.PORTAL_DEV_SHOW_EMAILS === "true";
}

/** `reason`: why the mail wasn't really sent (no mail service, or the address isn't on the test list). */
export type DevPreview = { subject: string; link?: string; reason?: string };
export type Sent = { delivered: "email" | "console"; devPreview?: DevPreview };

type Target = { shop: string; to: string; name: string | null; vendorId?: string | null };

async function finish(r: { delivered: boolean; note: string | null; subject: string; link: string | null }, to: string, env: Env): Promise<Sent> {
  if (r.delivered) return { delivered: "email" };
  if (env.NODE_ENV === "production") throw new Error(r.note ?? "The mail couldn't be sent");
  console.log(`\n[vendor-portal] not sent – mail to ${to}: ${r.subject}${r.link ? `\n  ${r.link}` : ""}\n`);
  return { delivered: "console", ...(showDevEmailsOnPage(env) ? { devPreview: { subject: r.subject, link: r.link ?? undefined, reason: r.note ?? undefined } } : {}) };
}

export async function sendPasswordReset(db: PrismaClient, t: Target, link: string, env: Env = process.env) {
  return finish(await sendSecret(db, t.shop, "password_reset", { email: t.to, name: t.name }, { link }, { vendorId: t.vendorId, env }), t.to, env);
}

export async function sendStaffInvite(db: PrismaClient, t: Target, brand: string, invitedBy: string, link: string, env: Env = process.env) {
  return finish(await sendSecret(db, t.shop, "staff_invite", { email: t.to, name: t.name }, { brand, invitedBy, link }, { vendorId: t.vendorId, env }), t.to, env);
}
