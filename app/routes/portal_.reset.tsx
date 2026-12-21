import type { ActionFunctionArgs, LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { clearSessionCookie, clientIp, resetLinkInfo, resetPassword } from "../lib/portal/auth.server";
import { portalTexts } from "../lib/portal/context.server";
import { MIN_PASSWORD } from "../lib/portal/rules";
import { AuthLayout, Field, portalLinks } from "../lib/portal/ui";
import { portalLook } from "../lib/settings/look.server";
import { tr } from "../lib/i18n/t";

/** /portal/reset?token=… – choose a new password. Ends every session of that person. */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Choose a new password · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const info = await resetLinkInfo(db, await portalTexts(), token);
  return { token, valid: info.valid, invite: info.valid && info.invite, email: info.valid ? info.email : null, look: await portalLook(db, await portalTexts()) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const shop = await portalTexts();
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const password = String(form.get("password") ?? "").slice(0, 300);
  if (password !== String(form.get("confirm") ?? "")) return { error: tr("The two passwords don't match.") };
  const r = await resetPassword(db, token, password, { shop, ip: clientIp(request) });
  if (!r.ok) return { error: r.error };
  return redirect(`/portal/login?${form.get("invite") === "1" ? "welcome" : "reset"}=1`, { headers: { "Set-Cookie": clearSessionCookie() } });
};

export default function Reset() {
  const { token, valid, invite, email, look } = useLoaderData<typeof loader>();
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";

  if (!valid) {
    return (
      <AuthLayout look={look} title={tr("This link has expired")} lead={tr("Links work once. Reset links expire after 30 minutes, invite links after 7 days. Ask for a new one with the email you were invited with.")}>
        <Link className="vp-btn vp-btn--block" to="/portal/forgot">{tr("Send a new link")}</Link>
        <p className="vp-auth-alt"><Link to="/portal/login">{tr("Back to sign in")}</Link></p>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout
      look={look}
      title={invite ? tr("Welcome – choose your password") : tr("Choose a new password")}
      lead={invite
        ? <>{tr("You'll sign in as")}{" "}<b>{email}</b>{tr(". Once your password is set, sign in to see your team's orders.")}</>
        : tr("You'll be signed out on every device, then you can sign in with the new password.")}
    >
      {data?.error && <p className="vp-msg vp-msg--error" role="alert">{data.error}</p>}
      <Form method="post">
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="invite" value={invite ? "1" : "0"} />
        <Field name="password" label={tr("New password")} type="password" autoComplete="new-password" required hint={tr("At least {min} characters, with letters as well as numbers.", { min: MIN_PASSWORD })} />
        <Field name="confirm" label={tr("Confirm new password")} type="password" autoComplete="new-password" required />
        <button className="vp-btn vp-btn--block" type="submit" disabled={busy}>{busy ? tr("Saving…") : invite ? tr("Set password") : tr("Save new password")}</button>
      </Form>
    </AuthLayout>
  );
}
