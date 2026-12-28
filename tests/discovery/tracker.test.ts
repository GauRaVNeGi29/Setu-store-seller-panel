import { describe, expect, it } from "vitest";
import { SESSION_IDLE_MS } from "../../extensions/setu-recommendations-pixel/src/ids";
import { createTracker } from "../../extensions/setu-recommendations-pixel/src/tracker";
import { parseBatch } from "../../app/lib/discovery/ingest/schema";

const SHOP = "seller-panel-dev.myshopify.com";
const STORED_VID = "11111111-1111-4111-8111-111111111111";
const STORED_SID = "22222222-2222-4222-8222-222222222222";
const tick = () => new Promise((r) => setTimeout(r, 5));

let n = 0;
const event = (id = `sh-evt-${String(++n).padStart(6, "0")}`) => ({
  id,
  timestamp: new Date().toISOString(),
  clientId: "client-1",
  context: { document: { location: { href: `https://${SHOP}/products/ring` }, referrer: "" } },
});

function setup(options: { cookies?: Record<string, string>; local?: Record<string, string>; storageDelayMs?: number; blocked?: boolean } = {}) {
  const cookies: Record<string, string> = { ...options.cookies };
  const local: Record<string, string> = { ...options.local };
  const posted: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const clock = { now: 1_800_000_000_000 };
  let made = 0;
  const slow = <T>(value: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => (options.blocked ? reject(new Error("storage blocked")) : resolve(value())), options.storageDelayMs ?? 0),
    );

  const tracker = createTracker({
    shop: SHOP,
    customerId: null,
    cookie: {
      get: (name) => slow(() => cookies[name] ?? ""),
      set: (cookie) =>
        slow(() => {
          const [pair] = cookie.split(";");
          const [name, value] = pair.split("=");
          cookies[name] = value;
          return cookie;
        }),
    },
    localStorage: {
      getItem: (key) => slow(() => local[key] ?? null),
      setItem: (key, value) => slow(() => void (local[key] = value)),
    },
    post: (body) => posted.push(JSON.parse(body)),
    now: () => clock.now,
    newId: () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++made).padStart(12, "0")}`,
  });
  return { tracker, posted, cookies, local, clock };
}

describe("pixel tracker", () => {
  it("sends every event even though no request is ever answered", async () => {
    // `post` here never reports back, like a slow server. Nothing may wait for it.
    const { tracker, posted } = setup();
    void tracker.track(event(), "page_viewed", {});
    void tracker.track(event(), "product_viewed", { productId: "1" });
    void tracker.track(event(), "product_added_to_cart", { productId: "1", quantity: 2 });
    void tracker.track(event(), "product_removed_from_cart", { productId: "1", quantity: 2 });
    await tick();
    expect(posted.map((p) => p.events[0].name)).toEqual([
      "page_viewed",
      "product_viewed",
      "product_added_to_cart",
      "product_removed_from_cart",
    ]);
  });

  it("gives events that arrive together one visitor and one session", async () => {
    const { tracker, posted } = setup({ storageDelayMs: 10 });
    void tracker.track(event(), "page_viewed", {});
    void tracker.track(event(), "product_viewed", {});
    void tracker.track(event(), "product_added_to_cart", {});
    await new Promise((r) => setTimeout(r, 80));
    expect(posted).toHaveLength(3);
    expect(new Set(posted.map((p) => p.events[0].vid)).size).toBe(1);
    expect(new Set(posted.map((p) => p.events[0].sid)).size).toBe(1);
  });

  it("reuses the visitor and session ids already in the cookies", async () => {
    const { tracker, posted } = setup({ cookies: { _setu_vid: STORED_VID, _setu_sid: STORED_SID } });
    await tracker.track(event(), "page_viewed", {});
    expect(posted[0].events[0]).toMatchObject({ vid: STORED_VID, sid: STORED_SID });
  });

  it("falls back to the local copy when the visitor cookie is gone, and starts a new session", async () => {
    const { tracker, posted } = setup({ local: { _setu_vid: STORED_VID } });
    await tracker.track(event(), "page_viewed", {});
    expect(posted[0].events[0].vid).toBe(STORED_VID);
    expect(posted[0].events[0].sid).not.toBe(STORED_SID);
  });

  it("creates ids for a new visitor and saves them", async () => {
    const { tracker, posted, cookies, local } = setup();
    await tracker.track(event(), "page_viewed", {});
    await tick();
    const { vid, sid } = posted[0].events[0];
    expect(cookies).toEqual({ _setu_vid: vid, _setu_sid: sid });
    expect(local).toEqual({ _setu_vid: vid });
  });

  it("starts a new session after 30 idle minutes on the same page, keeping the visitor", async () => {
    const { tracker, posted, clock } = setup();
    await tracker.track(event(), "page_viewed", {});
    clock.now += SESSION_IDLE_MS - 1000;
    await tracker.track(event(), "product_viewed", {});
    clock.now += SESSION_IDLE_MS + 1000;
    await tracker.track(event(), "product_viewed", {});
    const [a, b, c] = posted.map((p) => p.events[0]);
    expect(b.sid).toBe(a.sid);
    expect(c.sid).not.toBe(a.sid);
    expect(c.vid).toBe(a.vid);
  });

  it("still sends when cookies and storage are blocked", async () => {
    const { tracker, posted } = setup({ blocked: true });
    await tracker.track(event(), "page_viewed", {});
    await tracker.track(event(), "product_viewed", {});
    expect(posted).toHaveLength(2);
    expect(posted[1].events[0].vid).toBe(posted[0].events[0].vid);
  });

  it("skips events without an id or a page address", async () => {
    const { tracker, posted } = setup();
    await tracker.track({ ...event(), id: undefined }, "page_viewed", {});
    await tracker.track({ ...event(), context: {} }, "page_viewed", {});
    expect(posted).toHaveLength(0);
  });

  it("produces bodies the server accepts", async () => {
    const { tracker, posted } = setup();
    await tracker.track(event(), "product_added_to_cart", { productId: "15502296285293", vendor: "Ashnur", quantity: 25 });
    const parsed = parseBatch(posted[0])!;
    expect(parsed.rejected).toBe(0);
    expect(parsed.events[0]).toMatchObject({ name: "product_added_to_cart", productId: 15502296285293n, seller: "Ashnur" });
  });
});
