/**
 * Setu Store recommendations – web pixel.
 *
 * The only part of the system that sends visitor behaviour anywhere. Shopify
 * loads it in a sandbox, and only for visitors whose consent allows analytics
 * and preferences (see shopify.extension.toml). No consent: this code never
 * runs, no id is created, nothing is sent.
 *
 * It listens to Shopify's standard events and to the custom `setu:*` events
 * published by the tracking script (the app embed), and posts each one to the app's server.
 */
import { register } from "@shopify/web-pixels-extension";
import { CUSTOM_PREFIX, STANDARD_EVENTS, mapCustom, mapStandard } from "./map";
import { createTracker, type TrackedEvent } from "./tracker";

type AnyEvent = TrackedEvent & { name?: string; data?: unknown; customData?: unknown };

register(({ analytics, browser, init, settings }) => {
  const base = String((settings as { ingestUrl?: string }).ingestUrl ?? "").replace(/\/+$/, "");
  const shop = (init.data?.shop as { myshopifyDomain?: string } | undefined)?.myshopifyDomain;
  if (!/^https:\/\//.test(base) || !shop) return;
  const endpoint = `${base}/api/events`;

  /**
   * Fire and forget. sendBeacon is made for exactly this: the browser promises
   * to deliver it even if the page is closed straight afterwards. It sends text
   * as text/plain, which needs no CORS preflight. fetch with keepalive is the
   * fallback when the beacon is refused.
   */
  function post(body: string): void {
    const viaFetch = () => {
      try {
        void fetch(endpoint, { method: "POST", headers: { "Content-Type": "text/plain" }, body, keepalive: true }).catch(
          () => undefined,
        );
      } catch {
        // Nothing more to try; tracking must never break the page.
      }
    };
    try {
      browser.sendBeacon(endpoint, body).then((accepted) => {
        if (!accepted) viaFetch();
      }, viaFetch);
    } catch {
      viaFetch();
    }
  }

  const { track } = createTracker({
    shop,
    customerId: init.data?.customer?.id ?? null,
    cookie: { get: (name) => browser.cookie.get(name), set: (cookie) => browser.cookie.set(cookie) },
    localStorage: {
      getItem: (key) => browser.localStorage.getItem(key),
      setItem: (key, value) => browser.localStorage.setItem(key, value),
    },
    post,
  });

  for (const name of STANDARD_EVENTS) {
    analytics.subscribe(name, (event) => {
      const e = event as AnyEvent;
      void track(e, name, mapStandard(name, e.data as Record<string, unknown>)).catch(() => undefined);
    });
  }

  analytics.subscribe("all_custom_events", (event) => {
    const e = event as AnyEvent;
    if (!e.name?.startsWith(CUSTOM_PREFIX)) return;
    void track(e, e.name, mapCustom(e.customData)).catch(() => undefined);
  });
});
