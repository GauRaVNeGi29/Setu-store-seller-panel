// @vitest-environment jsdom
/**
 * The First-time visitors page in a simulated browser: picking products with
 * Shopify's picker (stood in for here), reordering, and saving.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import Page from "../../app/routes/app.recommendations.first-visit";

// Made-up app credentials, set before the app's own files load, so that the tests can sign app proxy requests the way Shopify does.
vi.hoisted(() => {
  Object.assign(process.env, { SHOPIFY_API_KEY: "test-key", SHOPIFY_API_SECRET: "test-secret", SHOPIFY_APP_URL: "https://seller-panel.test", SCOPES: "read_products" });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Saved = { heading: string; fill: boolean; productIds: string[] };
const CATALOGUE: Record<string, { title: string; vendor: string }> = {
  "11": { title: "Bubble Candle", vendor: "Ashnur" },
  "22": { title: "Turquoise Ring", vendor: "Art Palace" },
  "33": { title: "Brass Bangle", vendor: "RAJSONS IMPEX" },
};
const picked = (id: string) => ({ id: `gid://shopify/Product/${id}`, ...CATALOGUE[id] });

async function open(initial: Saved, reply: (input: Saved) => { ok: true; error: null } | { ok: false; error: string } = () => ({ ok: true, error: null })) {
  let stored = initial;
  const saves: Saved[] = [];
  const data = () => ({
    shop: "seller-panel-dev.myshopify.com",
    heading: stored.heading,
    defaultHeading: "Popular and new",
    fill: stored.fill,
    picks: stored.productIds.map((id) => ({ id, ...CATALOGUE[id], state: "ok" as const })),
    maxPicks: 24,
    maxHeading: 60,
    preview: [],
  });
  const Stub = createRoutesStub([
    {
      id: "page",
      path: "/",
      Component: Page,
      loader: () => data(),
      action: async ({ request }) => {
        const input = JSON.parse(String((await request.formData()).get("payload"))) as Saved;
        saves.push(input);
        const result = reply(input);
        if (result.ok) stored = { ...input, heading: input.heading.trim() };
        return result;
      },
    },
  ]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: { page: data() } } })));

  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
  const button = (label: string) => [...host.querySelectorAll("s-button")].find((b) => b.textContent?.trim() === label || b.getAttribute("accessibilityLabel") === label) as HTMLElement;
  const press = async (label: string) => {
    await act(async () => button(label).click());
    await settle();
  };
  const titles = () => [...host.querySelectorAll("tbody tr")].map((row) => row.children[1].textContent);
  const heading = host.querySelector("s-text-field") as HTMLElement & { value?: string };
  const fill = host.querySelector("s-checkbox") as HTMLElement & { checked?: boolean };
  // Stand-ins for what the real components do: hold the current value, announce a change.
  heading.value = initial.heading;
  fill.checked = initial.fill;
  const type = (text: string) => act(async () => { heading.value = text; heading.dispatchEvent(new Event("input", { bubbles: true })); });
  const tick = (on: boolean) => act(async () => { fill.checked = on; fill.dispatchEvent(new Event("change", { bubbles: true })); });
  return { host, saves, press, button, titles, type, tick, text: () => host.textContent ?? "", close: () => act(async () => root.unmount()) };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("First-time visitors page", () => {
  it("adds products with the picker, lets the team order them, and saves heading, order and the fill choice", async () => {
    const resourcePicker = vi.fn().mockResolvedValue([picked("11"), picked("22"), picked("33")]);
    vi.stubGlobal("shopify", { resourcePicker });
    const page = await open({ heading: "", fill: true, productIds: [] });
    expect(page.text()).toContain("No products picked");
    expect(page.text()).not.toContain("not saved yet");

    await page.press("Add products");
    expect(resourcePicker).toHaveBeenCalledWith({ type: "product", action: "select", multiple: 24, filter: { variants: false, draft: false, archived: false }, selectionIds: [] });
    expect(page.titles()).toEqual(["Bubble Candle", "Turquoise Ring", "Brass Bangle"]);
    expect(page.text()).toContain("Added, not saved yet");
    expect(page.text()).toContain("You have changes that are not saved yet.");
    expect(page.host.querySelector(`s-section[heading="Products shown first (3 of at most 24)"]`)).not.toBeNull();

    await page.press("Move Brass Bangle up");
    await page.press("Move Brass Bangle up");
    expect(page.titles()).toEqual(["Brass Bangle", "Bubble Candle", "Turquoise Ring"]);
    await page.press("Move Brass Bangle up"); // already first: nothing happens
    await page.press("Remove Bubble Candle");
    expect(page.titles()).toEqual(["Brass Bangle", "Turquoise Ring"]);

    await page.type("Our favourites ");
    await page.tick(false);
    await page.press("Save");
    expect(page.saves).toEqual([{ heading: "Our favourites ", fill: false, productIds: ["33", "22"] }]);
    expect(page.text()).toContain("Saved. The storefront shows it from the next page view.");
    expect(page.text()).not.toContain("not saved yet");
    expect(page.titles()).toEqual(["Brass Bangle", "Turquoise Ring"]);
    await page.close();
  });

  it("opens the picker with the saved products ticked; unticking one removes it, cancelling changes nothing", async () => {
    const resourcePicker = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce([picked("22"), picked("33")]);
    vi.stubGlobal("shopify", { resourcePicker });
    const page = await open({ heading: "Our favourites", fill: true, productIds: ["11", "22"] });
    expect(page.titles()).toEqual(["Bubble Candle", "Turquoise Ring"]);

    await page.press("Add or change products"); // cancelled
    expect(resourcePicker.mock.calls[0][0].selectionIds).toEqual([{ id: "gid://shopify/Product/11" }, { id: "gid://shopify/Product/22" }]);
    expect(page.titles()).toEqual(["Bubble Candle", "Turquoise Ring"]);
    expect(page.text()).not.toContain("not saved yet");

    await page.press("Add or change products");
    expect(page.titles()).toEqual(["Turquoise Ring", "Brass Bangle"]);
    await page.press("Save");
    expect(page.saves).toEqual([{ heading: "Our favourites", fill: true, productIds: ["22", "33"] }]);
    await page.close();
  });

  it("says so when the save is refused or the picker cannot open, and keeps the changes on screen", async () => {
    vi.stubGlobal("shopify", { resourcePicker: vi.fn().mockRejectedValue(new Error("no picker")) });
    const page = await open({ heading: "", fill: true, productIds: ["11"] }, () => ({ ok: false, error: "The heading can be at most 60 characters." }));
    await page.press("Add or change products");
    expect(page.text()).toContain("The product picker could not be opened.");

    await page.type("x".repeat(70));
    await page.press("Save");
    expect(page.text()).toContain("The heading can be at most 60 characters.");
    expect(page.text()).not.toContain("Saved.");
    expect(page.text()).toContain("You have changes that are not saved yet.");
    await page.close();
  });
});
