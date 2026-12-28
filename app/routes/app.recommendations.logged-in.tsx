import { useRef } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { saveLoggedInHeading } from "../lib/discovery/reco/first-visit.server";
import { loggedInPage } from "../lib/discovery/reco/preview.server";
import { RecoTabs } from "../lib/discovery/tabs";
import { authenticate } from "../shopify.server";

/**
 * Logged-in customers: the heading of their main row, and what else being
 * logged in changes.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  return loggedInPage(db, session.shop);
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  let input: unknown = null;
  try {
    input = JSON.parse(String((await request.formData()).get("payload") ?? ""));
  } catch {
    /* handled below: nothing readable was sent */
  }
  const result = await saveLoggedInHeading(db, session.shop, input);
  return result.ok ? { ok: true as const, error: null } : { ok: false as const, error: result.error };
};

export default function LoggedIn() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const heading = useRef<HTMLElementTagNameMap["s-text-field"]>(null);
  const saving = fetcher.state !== "idle";
  // Read from the field itself, so nothing typed can be missed.
  const save = () => fetcher.submit({ payload: JSON.stringify({ heading: heading.current?.value ?? data.heading }) }, { method: "post" });

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="logged-in" />
      <s-section heading="Heading of the main row for a logged-in customer">
        <s-paragraph>
          A logged-in customer gets this heading on the main row instead of &quot;Recommended for you&quot; or the
          first-time heading. Write {data.nameMark} where their first name should go, for example &quot;Picked for
          you, {data.nameMark}&quot;. A customer whose first name is not known gets the heading without it.
        </s-paragraph>
        {fetcher.data?.ok === false && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
        {fetcher.data?.ok && !saving && <s-banner tone="success">Saved. The storefront shows it from the next page view.</s-banner>}
        <s-text-field
          ref={heading}
          label="Heading"
          value={data.heading}
          placeholder={`Picked for you, ${data.nameMark}`}
          maxLength={data.maxHeading}
          details="Leave empty to give logged-in customers the same headings as everyone else. A heading typed into the block in the theme editor wins over this one."
        />
        {data.example ? (
          <s-paragraph>
            Saved now: a customer called Priya reads &quot;{data.example.named}&quot;; a customer whose name is not
            known reads &quot;{data.example.unnamed}&quot;.
          </s-paragraph>
        ) : (
          <s-paragraph>Nothing saved: logged-in customers get the same headings as everyone else.</s-paragraph>
        )}
        <s-button variant="primary" onClick={save} {...(saving ? { loading: true } : {})}>
          Save
        </s-button>
      </s-section>

      <s-section heading="What else being logged in changes">
        <s-paragraph>
          What a logged-in customer did in other browsers and on other devices counts too, as long as this browser
          accepted tracking. Their name is filled in by Shopify when the page is shown; this app never receives it.
        </s-paragraph>
        <s-paragraph>
          For the products a customer ordered or put in the cart before, add a second Recommendations block in the
          theme editor and choose &quot;Ordered or added to the cart before&quot; under What to show. That row is for
          returning visitors as well as logged-in customers, and hides itself for anyone with no such products.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
