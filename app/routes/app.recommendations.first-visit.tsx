import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { RecoSections } from "../lib/discovery/RecoSections";
import db from "../db.server";
import { assertAllowedShop } from "../lib/guard.server";
import { saveFirstVisit } from "../lib/discovery/reco/first-visit.server";
import { firstVisitPage, type Pick } from "../lib/discovery/reco/preview.server";
import { RecoTabs } from "../lib/discovery/tabs";
import { authenticate } from "../shopify.server";

/**
 * What a visitor we know nothing about sees in the main row: the heading, and
 * products the team picks by hand to come first. Everyone else is unaffected:
 * once a visitor has shown what they like, the row becomes "Recommended for you".
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  assertAllowedShop(session.shop);
  return { shop: session.shop, ...(await firstVisitPage(db, session.shop)) };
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
  const result = await saveFirstVisit(db, session.shop, input);
  return result.ok ? { ok: true as const, error: null } : { ok: false as const, error: result.error };
};

const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left", verticalAlign: "middle" } as const;
const STATE: Record<Pick["state"], string> = {
  ok: "",
  unavailable: "Not on sale right now (sold out, draft or unpublished): skipped until it is back",
  missing: "Not in the app's copy of the catalogue yet: skipped. Sync the catalogue on the Catalogue page",
};

type Row = Pick | (Omit<Pick, "state"> & { state: "new" });

/** The picker's selection as the new list: what was there keeps its place, new products go to the end. */
export function merge(current: Row[], selected: { id: string; title: string; vendor: string }[]): Row[] {
  const number = (gid: string) => gid.replace(/^.*\//, "");
  const chosen = new Map(selected.map((p) => [number(p.id), p]));
  const kept = current.filter((row) => chosen.has(row.id));
  const have = new Set(kept.map((row) => row.id));
  const added = [...chosen.entries()].filter(([id]) => !have.has(id)).map(([id, p]) => ({ id, title: p.title, vendor: p.vendor, state: "new" as const }));
  return [...kept, ...added];
}

export default function FirstVisit() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [list, setList] = useState<Row[]>(data.picks);
  const [headingNow, setHeadingNow] = useState(data.heading);
  const [fillNow, setFillNow] = useState(data.fill);
  const [pickerError, setPickerError] = useState("");
  const heading = useRef<HTMLElementTagNameMap["s-text-field"]>(null);
  const fill = useRef<HTMLElementTagNameMap["s-checkbox"]>(null);
  const saving = fetcher.state !== "idle";

  // The two fields are web components: listen to them directly, which works whatever React makes of their events.
  useEffect(() => {
    const field = heading.current;
    const box = fill.current;
    const typed = () => setHeadingNow(field?.value ?? "");
    const ticked = () => setFillNow(Boolean(box?.checked));
    field?.addEventListener("input", typed);
    box?.addEventListener("change", ticked);
    return () => {
      field?.removeEventListener("input", typed);
      box?.removeEventListener("change", ticked);
    };
  }, []);

  // A product that is in the saved list is shown as saved (with its note); the others are new.
  const saved = new Map(data.picks.map((p) => [p.id, p]));
  const rows: Row[] = list.map((row) => saved.get(row.id) ?? { ...row, state: "new" });
  const dirty =
    rows.map((row) => row.id).join() !== data.picks.map((p) => p.id).join() || headingNow.replace(/\s+/g, " ").trim() !== data.heading || fillNow !== data.fill;

  const change = setList;
  const move = (from: number, by: number) => {
    const to = from + by;
    if (to < 0 || to >= rows.length) return;
    const next = [...rows];
    [next[from], next[to]] = [next[to], next[from]];
    change(next);
  };

  async function pick() {
    setPickerError("");
    try {
      // Shopify's own product picker. Products already in the list come ticked; unticking one removes it.
      const selected = await shopify.resourcePicker({
        type: "product",
        action: "select",
        multiple: data.maxPicks,
        filter: { variants: false, draft: false, archived: false },
        selectionIds: rows.map((row) => ({ id: `gid://shopify/Product/${row.id}` })),
      });
      if (selected) change(merge(rows, selected as { id: string; title: string; vendor: string }[]));
    } catch {
      setPickerError("The product picker could not be opened. Reload the page and try again.");
    }
  }

  const save = () => {
    // Read from the fields themselves, so nothing typed can be missed.
    const typed = heading.current?.value ?? headingNow;
    const ticked = fill.current?.checked ?? fillNow;
    setHeadingNow(typed);
    setFillNow(ticked);
    fetcher.submit({ payload: JSON.stringify({ heading: typed, fill: ticked, productIds: rows.map((row) => row.id) }) }, { method: "post" });
  };

  return (
    <s-page heading="Recommendations">
      <RecoTabs current="first-visit" />
      <s-section heading="The main row for visitors we know nothing about">
        <s-paragraph>
          A visitor who has not looked at anything yet gets the row &quot;{data.defaultHeading}&quot;, chosen
          automatically. Here you can give that row your own heading and put products of your choice first. As soon as
          a visitor has shown what they like (three products viewed, searched or added to the cart), the row becomes
          &quot;Recommended for you&quot; and is chosen for them.
        </s-paragraph>
        {fetcher.data?.ok === false && <s-banner tone="critical">{fetcher.data.error}</s-banner>}
        {fetcher.data?.ok && !dirty && !saving && <s-banner tone="success">Saved. The storefront shows it from the next page view.</s-banner>}
        {pickerError && <s-banner tone="critical">{pickerError}</s-banner>}

        <s-text-field
          ref={heading}
          label="Heading of the row"
          value={data.heading}
          placeholder={data.defaultHeading}
          maxLength={data.maxHeading}
          details={`Leave empty for "${data.defaultHeading}". A heading typed into the block in the theme editor wins over this one.`}
        />
      </s-section>

      <s-section heading={`Products shown first (${rows.length} of at most ${data.maxPicks})`}>
        <s-paragraph>
          Shown in this order, before anything chosen automatically. A row on the storefront holds up to 12 products.
          A product that is sold out or unpublished is skipped until it is back, and one that is already in the
          visitor&apos;s cart is left out for them.
        </s-paragraph>
        {rows.length === 0 ? (
          <s-paragraph>No products picked: the whole row is chosen automatically.</s-paragraph>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>#</th>
                <th style={cell}>Product</th>
                <th style={cell}>Seller</th>
                <th style={cell}>Note</th>
                <th style={cell}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={row.id}>
                  <td style={cell}>{i + 1}</td>
                  <td style={cell}>{row.title}</td>
                  <td style={cell}>{row.vendor}</td>
                  <td style={cell}>{row.state === "new" ? "Added, not saved yet" : STATE[row.state]}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <s-button variant="tertiary" accessibilityLabel={`Move ${row.title} up`} onClick={() => move(i, -1)} {...(i === 0 ? { disabled: true } : {})}>
                      Up
                    </s-button>
                    <s-button variant="tertiary" accessibilityLabel={`Move ${row.title} down`} onClick={() => move(i, 1)} {...(i === rows.length - 1 ? { disabled: true } : {})}>
                      Down
                    </s-button>
                    <s-button variant="tertiary" tone="critical" accessibilityLabel={`Remove ${row.title}`} onClick={() => change(rows.filter((r) => r.id !== row.id))}>
                      Remove
                    </s-button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <s-button onClick={pick}>{rows.length ? "Add or change products" : "Add products"}</s-button>
        <s-checkbox
          ref={fill}
          label="Fill the remaining places automatically"
          details="With popular and new products. Switched off, the row shows only your picks."
          {...(data.fill ? { checked: true } : {})}
        />
      </s-section>

      <s-section>
        <s-button variant="primary" onClick={save} {...(saving ? { loading: true } : {})}>
          Save
        </s-button>
        {dirty && !saving && <s-paragraph>You have changes that are not saved yet.</s-paragraph>}
      </s-section>

      <s-section heading="What a first-time visitor gets on the home page now">
        <s-paragraph>The saved version. Automatic places change from day to day and between visitors.</s-paragraph>
        <RecoSections sections={data.preview} shop={data.shop} />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
