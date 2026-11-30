/**
 * Hands one mail to the mail service (Resend), or decides it must not really
 * go out.
 *
 * The values come from Mail → Settings in the app, or from the server's
 * environment where the app has none (see config.server.ts, which puts the
 * two together into the `env` these functions are given):
 *
 *  - No Resend key or sender address (RESEND_API_KEY, PORTAL_EMAIL_FROM):
 *    nothing can be sent. The mail is kept in the log only.
 *  - Mode (MAIL_MODE): "test" or "live". Test is the starting point and the
 *    fallback for anything else.
 *      test: only the test list (MAIL_ONLY_TO: addresses or @domains) really
 *            gets mail; every other mail is kept in the log only.
 *      live: everyone gets their mail. The test list is ignored.
 *    Where the app runs (a PC, a host) makes no difference to this.
 *  - Reply address (PORTAL_EMAIL_REPLY_TO): where replies go (defaults to the sender).
 */

export type Env = Record<string, string | undefined>;

export type Outgoing = { id: string; to: string; subject: string; text: string; html: string };
export type Handed =
  | { status: "sent"; providerId: string | null }
  | { status: "logged"; note: string }
  | { status: "error"; note: string; again: boolean };

export const mailConfigured = (env: Env = process.env) => Boolean(env.RESEND_API_KEY && env.PORTAL_EMAIL_FROM);

/** The portal's own address, for links in mails. "" when it isn't configured. */
export const mailBaseUrl = (env: Env = process.env) => (env.PORTAL_URL || env.SHOPIFY_APP_URL || "").replace(/\/+$/, "");

const onlyTo = (env: Env) => (env.MAIL_ONLY_TO ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

export type MailMode = "test" | "live";
export const mailMode = (env: Env = process.env): MailMode => (env.MAIL_MODE === "live" ? "live" : "test");

/** Why this address must not really be mailed, or null when it may be. */
export function heldBack(to: string, env: Env = process.env): string | null {
  if (!mailConfigured(env)) return "No mail service is set up, so this was not sent.";
  if (mailMode(env) === "live") return null;
  const allowed = onlyTo(env);
  const email = to.toLowerCase();
  if (!allowed.length) return "Not sent: Test is on and the test list is empty (Mail → Settings).";
  return allowed.some((a) => (a.startsWith("@") ? email.endsWith(a) : email === a)) ? null : "Not sent: Test is on and this address isn't on the test list (Mail → Settings).";
}

/** What the Mail page says about who gets mail right now. */
export function sendingMode(env: Env = process.env): { real: boolean; text: string } {
  if (!mailConfigured(env)) return { real: false, text: "No mail service is set up. Mails are kept in the log but not sent." };
  if (mailMode(env) === "live") return { real: true, text: `Live: every seller and the team get their mails, sent from ${env.PORTAL_EMAIL_FROM}.` };
  const allowed = onlyTo(env);
  if (allowed.length) return { real: true, text: `Test: mails are really sent only to ${allowed.join(", ")}. All others are kept in the log.` };
  return { real: false, text: "Test: the test list is empty, so no mail is really sent. Mails are kept in the log." };
}

export async function hand(mail: Outgoing, env: Env = process.env, fetcher: typeof fetch = fetch): Promise<Handed> {
  const held = heldBack(mail.to, env);
  if (held) return { status: "logged", note: held };
  try {
    const res = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      // The same id on a retry tells the service it has seen this mail before.
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": mail.id, "User-Agent": "setu-store-seller-panel" },
      body: JSON.stringify({
        from: env.PORTAL_EMAIL_FROM, to: [mail.to], reply_to: env.PORTAL_EMAIL_REPLY_TO || undefined,
        subject: mail.subject, text: mail.text, html: mail.html,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { id?: string } | null;
      return { status: "sent", providerId: body?.id ?? null };
    }
    const detail = ((await res.json().catch(() => null)) as { message?: string } | null)?.message;
    // 429 and 5xx pass with time; other refusals (bad address, bad key) won't.
    return { status: "error", note: `The mail service refused it (${res.status})${detail ? `: ${detail}` : ""}`, again: res.status === 429 || res.status >= 500 };
  } catch (e) {
    return { status: "error", note: `Couldn't reach the mail service: ${e instanceof Error ? e.message : String(e)}`, again: true };
  }
}
