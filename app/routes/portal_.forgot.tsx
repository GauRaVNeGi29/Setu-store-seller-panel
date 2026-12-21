import type { ActionFunctionArgs, LinksFunction, MetaFunction } from "react-router";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { clientIp, requestPasswordReset, RESETS_PER_EMAIL_PER_HOUR } from "../lib/portal/auth.server";
import { portalBaseUrl, portalTexts } from "../lib/portal/context.server";
import { sendPasswordReset, showDevEmailsOnPage, type DevPreview } from "../lib/portal/email.server";
import { AuthLayout, DevEmailPreview, DevNote, Field, portalLinks } from "../lib/portal/ui";
import { portalLook } from "../lib/settings/look.server";
import { tr } from "../lib/i18n/t";

/** /portal/forgot – emails a reset link. Same answer whether or not the email has an account. */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Reset password · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async () => ({ look: await portalLook(db, await portalTexts()) });

export const action = async ({ request }: ActionFunctionArgs) => {
  const shop = await portalTexts();
  const form = await request.formData();
  const email = String(form.get("email") ?? "").slice(0, 254);
  const r = await requestPasswordReset(db, email, { shop, ip: clientIp(request) });
  let devPreview: DevPreview | undefined;
  if (r.status === "sent") {
    const link = `${portalBaseUrl(request)}/portal/reset?token=${encodeURIComponent(r.token)}`;
    try {
      devPreview = (await sendPasswordReset(db, { shop, to: r.email, name: r.name }, link)).devPreview;
    } catch (e) {
      console.error("[vendor-portal] could not send reset email", e);
      return { sent: false, error: tr("The email couldn't be sent just now. Try again in a few minutes.") };
    }
  }
  // For testing on a PC only: say when nothing was sent and why, so a missing mail isn't a puzzle.
  // Never on the hosted app, where it would tell a stranger whether an address has an account.
  let devNote: string | undefined;
  if (r.status === "silent" && showDevEmailsOnPage()) {
    devNote = r.why === "limit"
      ? `No mail was sent: this address already asked for ${RESETS_PER_EMAIL_PER_HOUR} links in the last hour, which is the limit. Try again in about ${r.retryInMinutes} ${r.retryInMinutes === 1 ? "minute" : "minutes"}.`
      : r.why === "no_account"
        ? "No mail was sent: no account that can sign in uses this address."
        : "No mail was sent: that isn't a valid email address.";
  }
  return { sent: true, email, devPreview, devNote };
};

export default function Forgot() {
  const { look } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";

  if (data?.sent) {
    return (
      <AuthLayout
        look={look}
        title={tr("Check your email")}
        lead={<>{tr("If")}{" "}<b>{data.email}</b>{" "}{tr("has an account, a link to choose a new password is on its way. It works once and expires in 30 minutes.")}</>}
      >
        <DevEmailPreview preview={data.devPreview} />
        <DevNote text={data.devNote} />
        <p className="vp-small">{tr("No email after a few minutes? Check your spam folder, or")}{" "}<Link to="/portal/forgot">{tr("ask for another link")}</Link>.</p>
        <p className="vp-auth-alt"><Link to="/portal/login">{tr("Back to sign in")}</Link></p>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout look={look} title={tr("Forgot your password?")} lead={tr("Enter the email you sign in with and we'll send you a link to choose a new one.")}>
      {data?.error && <p className="vp-msg vp-msg--error" role="alert">{data.error}</p>}
      <Form method="post">
        <Field name="email" label={tr("Email")} type="email" autoComplete="email" inputMode="email" required />
        <button className="vp-btn vp-btn--block" type="submit" disabled={busy}>{busy ? tr("Sending…") : tr("Send reset link")}</button>
      </Form>
      <p className="vp-auth-alt"><Link to="/portal/login">{tr("Back to sign in")}</Link></p>
    </AuthLayout>
  );
}
