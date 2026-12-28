/**
 * Decides which visitor and session an event belongs to and hands it to the
 * network, without ever waiting for the network.
 *
 * Why no waiting: a visitor often leaves the page a second or two after acting
 * (add to cart, then straight to the cart). If each event waited for the one
 * before it to be answered, the later ones would still be queued when the page
 * went away, and would be lost.
 *
 * The only thing events wait for is the visitor id, which is read from the
 * cookie once per page. After that everything is immediate.
 */
import { SESSION_COOKIE, SESSION_IDLE_MS, VISITOR_COOKIE, sessionCookie, uuid, validUuid, visitorCookie } from "./ids";
import type { Payload } from "./map";

export type TrackedEvent = {
  id?: string;
  timestamp?: string;
  clientId?: string;
  context?: { document?: { location?: { href?: string }; referrer?: string } };
};

export type TrackerDeps = {
  shop: string;
  customerId?: string | null;
  cookie: { get(name: string): Promise<unknown>; set(cookie: string): Promise<unknown> };
  localStorage: { getItem(key: string): Promise<unknown>; setItem(key: string, value: string): Promise<unknown> };
  /** Sends one request body. Must not throw; its result is never awaited by the tracker. */
  post(body: string): void;
  now?: () => number;
  newId?: () => string;
};

export function createTracker(deps: TrackerDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? uuid;
  let sessionId: string | null = null;
  let lastTouch = 0;

  const read = async (get: () => Promise<unknown>): Promise<string | null> => {
    try {
      return validUuid(await get());
    } catch {
      return null;
    }
  };
  const quietly = (work: () => Promise<unknown>) => {
    try {
      void work().catch(() => undefined);
    } catch {
      // Storage blocked: the ids still work for this page.
    }
  };

  // Read once per page. Every event shares this one promise, so two events
  // arriving together cannot create two visitor ids.
  const stored: Promise<{ vid: string; sid: string | null }> = (async () => {
    const vid =
      (await read(() => deps.cookie.get(VISITOR_COOKIE))) ??
      (await read(() => deps.localStorage.getItem(VISITOR_COOKIE))) ??
      newId();
    // The session cookie expires by itself after 30 idle minutes.
    const sid = await read(() => deps.cookie.get(SESSION_COOKIE));
    return { vid, sid };
  })();

  async function track(event: TrackedEvent, name: string, data: Payload): Promise<void> {
    const href = event.context?.document?.location?.href;
    if (!event.id || !href) return;

    const { vid, sid } = await stored;
    const at = now();
    if (!sessionId) sessionId = sid ?? newId();
    else if (at - lastTouch > SESSION_IDLE_MS) sessionId = newId();
    lastTouch = at;
    const session = sessionId;

    deps.post(
      JSON.stringify({
        v: 1,
        shop: deps.shop,
        events: [
          {
            id: event.id,
            name,
            ts: event.timestamp,
            vid,
            sid: session,
            cid: event.clientId,
            cust: deps.customerId ?? undefined,
            url: href,
            ref: event.context?.document?.referrer || undefined,
            data,
          },
        ],
      }),
    );

    // Rolling expiry. Not awaited: it must never delay the next event.
    quietly(() => deps.cookie.set(visitorCookie(vid)));
    quietly(() => deps.cookie.set(sessionCookie(session)));
    quietly(() => deps.localStorage.setItem(VISITOR_COOKIE, vid));
  }

  return { track };
}
