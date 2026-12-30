import type { AdminGraphql } from "./orders/sync.server";

/**
 * Shopify gives the app one allowance of requests per store, which fills up
 * again by so much a second. A busy moment (a sale, a stock take, an import)
 * can use it up, and Shopify then answers "Throttled" to everyone, also to a
 * seller saving a product or a buyer leaving a review. That isn't a failure:
 * the same call works a moment later.
 */

type Cost = { requestedQueryCost?: number; throttleStatus?: { currentlyAvailable?: number; restoreRate?: number } };
type Answer = { errors?: unknown; extensions?: { cost?: Cost } };

const isThrottled = (errors: unknown) => /throttl/i.test(typeof errors === "string" ? errors : JSON.stringify(errors ?? ""));

/** How long until the allowance covers the call, as far as Shopify said. Between a quarter of a second and five. */
function msUntil(cost: Cost | undefined): number {
  const { currentlyAvailable, restoreRate } = cost?.throttleStatus ?? {};
  const missing = (cost?.requestedQueryCost ?? 0) - (currentlyAvailable ?? 0);
  return Math.min(5000, Math.max(250, restoreRate ? (missing / restoreRate) * 1000 : 1000));
}

/**
 * Shopify's Admin API, asked again when it says "Throttled", for up to `forMs`
 * in all; after that the answer is passed on as it is. A throttled call was
 * not carried out, so a change is never made twice.
 */
export function patient(graphql: AdminGraphql, forMs = 15_000): AdminGraphql {
  return async (query, options) => {
    const until = Date.now() + forMs;
    for (let attempt = 1; ; attempt++) {
      let answer: Answer | null = null, thrown: unknown = null;
      try {
        answer = (await (await graphql(query, options)).json()) as Answer;
        if (!isThrottled(answer.errors)) { const body = answer; return { json: async () => body }; }
      } catch (e) {
        // Shopify's library throws the answer's errors instead of returning them.
        if (!isThrottled(e instanceof Error ? e.message : e)) throw e;
        thrown = e;
      }
      const cost = answer?.extensions?.cost ?? (thrown as { body?: Answer } | null)?.body?.extensions?.cost;
      // Everyone who was refused comes back at different moments, and later each time.
      const pause = msUntil(cost) * Math.min(attempt, 4) * (0.75 + Math.random() / 2);
      if (Date.now() + pause > until) {
        if (thrown) throw thrown;
        const body = answer!;
        return { json: async () => body };
      }
      await new Promise((r) => setTimeout(r, pause));
    }
  };
}

/** Setu Store's Admin API, from the app's stored sign-in, for work without a person's Shopify session. Throws if there is none. */
export async function shopAdmin(shop: string, forMs?: number): Promise<AdminGraphql> {
  // Imported lazily: shopify.server needs the app's env at import time, which tests that never call Shopify don't have.
  const { unauthenticated } = await import("../shopify.server");
  return patient((await unauthenticated.admin(shop)).admin.graphql as unknown as AdminGraphql, forMs);
}
