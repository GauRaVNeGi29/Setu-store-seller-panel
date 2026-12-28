import type { ActionFunctionArgs, LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { Form, Link, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import db from "../db.server";
import { clientIp, getIdentity, readSessionToken, sessionCookie, signUp, type SignupInput } from "../lib/portal/auth.server";
import { portalBaseUrl, portalTexts } from "../lib/portal/context.server";
import { sendInvite } from "../lib/portal/invite.server";
import { MIN_PASSWORD } from "../lib/portal/rules";
import { AuthLayout, DevEmailPreview, Field, portalLinks, TermsField, useCaptcha } from "../lib/portal/ui";
import { captchaForPages, verifyCaptcha } from "../lib/portal/captcha.server";
import { portalLook } from "../lib/settings/look.server";
import { currentTerms } from "../lib/terms/terms.server";
import { tr } from "../lib/i18n/t";

/**
 * /portal/signup – create an account with the seller's own details only.
 * Business and brand details are filled in later, on My brand.
 * Invited email (added by the Setu Store team) → a link to that address, which opens the account.
 * Any other email → "under review" until the team approves it.
 * With Seller Terms and Conditions published (Settings in the app), the
 * account is created only once the person has accepted the version in effect.
 */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Create your account · Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await getIdentity(db, await portalTexts(), readSessionToken(request));
  if (me) throw redirect(me.user.status === "active" ? "/portal" : "/portal/pending");
  const shop = await portalTexts();
  const [look, terms, captcha] = await Promise.all([portalLook(db, shop), currentTerms(db, shop), captchaForPages(db, shop)]);
  return { look, terms, captcha };
};

const FIELDS: (keyof SignupInput)[] = ["name", "brandName", "email", "phone", "password"];

export const action = async ({ request }: ActionFunctionArgs) => {
  const shop = await portalTexts();
  const form = await request.formData();
  const input = Object.fromEntries(FIELDS.map((k) => [k, String(form.get(k) ?? "").slice(0, 400)])) as SignupInput;
  // The version counts only together with the tick.
  const ticked = form.get("terms") === "on";
  input.termsVersion = ticked ? String(form.get("termsVersion") ?? "").slice(0, 10) : "";
  const human = await verifyCaptcha(db, shop, { token: String(form.get("captcha") ?? form.get("g-recaptcha-response") ?? ""), action: "signup", ip: clientIp(request) });
  if (!human.ok) return { values: { ...input, password: "" }, errors: { form: human.error }, ticked };
  const r = await signUp(db, input, { shop, ip: clientIp(request), userAgent: request.headers.get("user-agent"), brandRequired: true });
  // After an error the tick is kept only if it was for the version now in effect.
  if (!r.ok) return { values: { ...input, password: "" }, errors: r.errors, ticked: ticked && !r.errors.terms };
  if (r.status === "invited") {
    // Only the person who reads that mailbox gets in.
    try {
      const sent = await sendInvite(db, shop, r.userId, { baseUrl: portalBaseUrl(request), ip: clientIp(request) });
      return { invited: r.email, devPreview: sent?.devPreview, values: undefined, errors: undefined, ticked: false };
    } catch (e) {
      console.error("[vendor-portal] could not send invite", e);
      return { values: { ...input, password: "" }, errors: { form: tr("The email couldn't be sent just now. Try again in a few minutes.") } as Record<string, string>, ticked };
    }
  }
  return redirect("/portal/pending", { headers: { "Set-Cookie": sessionCookie(r.token, r.expiresAt) } });
};

export default function Signup() {
  const { look, terms, captcha } = useLoaderData<typeof loader>();
  const robot = useCaptcha(captcha, "portal_signup");
  const data = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const e = data?.errors ?? {};
  const v = (data?.values ?? {}) as Partial<SignupInput>;
  const formError = e.form ?? (Object.keys(e).length ? tr("Please check the highlighted fields.") : null);

  if (data && "invited" in data) {
    return (
      <AuthLayout
        look={look}
        title={tr("Check your email")}
        lead={<>{tr("The Setu Store team has already added")}{" "}<b>{data.invited}</b>{tr(". We've sent a link to that address. Open it to choose your password, then sign in. It works once and expires in 7 days.")}</>}
      >
        <DevEmailPreview preview={data.devPreview} />
        <p className="vp-small">{tr("No email after a few minutes? Check your spam folder, or")}{" "}<Link to="/portal/forgot">{tr("ask for another link")}</Link>.</p>
        <p className="vp-auth-alt"><Link to="/portal/login">{tr("Back to sign in")}</Link></p>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout look={look} title={look.signUpTitle} lead={look.signUpLead}>
      {formError && <p className="vp-msg vp-msg--error" role="alert">{formError}</p>}
      <Form method="post" noValidate {...robot.form}>
        {robot.field}
        <Field name="name" label={tr("Seller name")} required autoComplete="name" defaultValue={v.name} error={e.name} hint={tr("Your own full name.")} />
        <Field name="brandName" label={tr("Brand name")} required autoComplete="organization" maxLength={120} defaultValue={v.brandName} error={e.brandName}
          hint={tr("The name customers will see. It can be the same as your registered company name.")} />
        <Field name="email" label={tr("Email")} type="email" required autoComplete="email" inputMode="email" defaultValue={v.email} error={e.email} />
        <Field name="phone" label={tr("Phone")} type="tel" required autoComplete="tel" inputMode="tel" defaultValue={v.phone} error={e.phone}
          hint={tr("Add the country code if you're outside India, e.g. +91 98765 43210.")} />
        <Field name="password" label={tr("Password")} type="password" required autoComplete="new-password" error={e.password}
          hint={tr("At least {min} characters, with letters as well as numbers.", { min: MIN_PASSWORD })} />
        {terms && <TermsField key={terms.version} terms={terms} error={e.terms} defaultChecked={data?.ticked} />}
        <button className="vp-btn vp-btn--block" type="submit" disabled={busy}>{busy ? tr("Creating your account…") : tr("Create account")}</button>
      </Form>
      <p className="vp-small vp-signup-note">
        {tr("If the Setu Store team invited your email, we'll send you a link to finish. Otherwise the team will review your account first.")}
      </p>
      <p className="vp-auth-alt">{tr("Already have an account?")}{" "}<Link to="/portal/login">{tr("Sign in")}</Link></p>
    </AuthLayout>
  );
}
