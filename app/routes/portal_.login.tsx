import type { ActionFunctionArgs, LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation, useSearchParams } from "react-router";
import db from "../db.server";
import { clientIp, getIdentity, readSessionToken, sessionCookie, signIn } from "../lib/portal/auth.server";
import { portalTexts } from "../lib/portal/context.server";
import { AuthLayout, Field, portalLinks, useCaptcha } from "../lib/portal/ui";
import { captchaForPages, verifyCaptcha } from "../lib/portal/captcha.server";
import { portalLook } from "../lib/settings/look.server";
import { tr } from "../lib/i18n/t";

/** /portal/login – email + password. One generic error for every failure. */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Sign in · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await getIdentity(db, await portalTexts(), readSessionToken(request));
  if (me) throw redirect(me.user.status === "active" ? "/portal" : "/portal/pending");
  const shop = await portalTexts();
  const [look, captcha] = await Promise.all([portalLook(db, shop), captchaForPages(db, shop)]);
  return { look, captcha };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const shop = await portalTexts();
  const form = await request.formData();
  const email = String(form.get("email") ?? "").slice(0, 254);
  const password = String(form.get("password") ?? "").slice(0, 300);
  const human = await verifyCaptcha(db, shop, { token: String(form.get("captcha") ?? form.get("g-recaptcha-response") ?? ""), action: "login", ip: clientIp(request) });
  if (!human.ok) return { email, error: human.error };
  const r = await signIn(db, email, password, { shop, ip: clientIp(request), userAgent: request.headers.get("user-agent") });
  if (!r.ok) {
    return {
      email,
      error: r.reason === "locked"
        ? tr("Too many tries. Wait 15 minutes, or reset your password.")
        : tr("That email and password don't match an account."),
    };
  }
  return redirect(r.status === "active" ? "/portal" : "/portal/pending", { headers: { "Set-Cookie": sessionCookie(r.token, r.expiresAt) } });
};

export default function Login() {
  const { look, captcha } = useLoaderData<typeof loader>();
  const robot = useCaptcha(captcha, "portal_login");
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [params] = useSearchParams();
  const changed = params.get("reset") === "1";
  const welcome = params.get("welcome") === "1";

  return (
    <AuthLayout look={look} title={look.signInTitle} lead={look.signInLead}>
      {welcome && <p className="vp-msg vp-msg--ok" role="status">{tr("Your password is set. Sign in to get started.")}</p>}
      {changed && <p className="vp-msg vp-msg--ok" role="status">{tr("Your password has been changed. Sign in with the new one.")}</p>}
      {data?.error && <p className="vp-msg vp-msg--error" role="alert">{data.error}</p>}
      <Form method="post" {...robot.form}>
        {robot.field}
        <Field name="email" label={tr("Email")} type="email" autoComplete="email" inputMode="email" required defaultValue={data?.email} />
        <Field name="password" label={tr("Password")} type="password" autoComplete="current-password" required />
        <div className="vp-linkrow"><Link to="/portal/forgot">{tr("Forgot password?")}</Link></div>
        <button className="vp-btn vp-btn--block" type="submit" disabled={busy}>{busy ? tr("Signing in…") : tr("Sign in")}</button>
      </Form>
      <p className="vp-auth-alt">
        {tr("New to Setu Store, or invited by the Setu Store team?")}{" "}<Link to="/portal/signup">{tr("Create your account")}</Link>
      </p>
    </AuthLayout>
  );
}
