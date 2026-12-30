import { describe, expect, it } from "vitest";
import { patient } from "../app/lib/shopify-admin.server";
import type { AdminGraphql } from "../app/lib/orders/sync.server";

const refusal = (left: number) => ({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }], extensions: { cost: { requestedQueryCost: 10, throttleStatus: { currentlyAvailable: left, restoreRate: 100 } } } });
/** Answers "Throttled" the first `times` times, the way Shopify does (`thrown`: the way its library passes it on). */
function busy(times: number, thrown = false) {
  let asked = 0;
  const graphql = (async () => {
    if (asked++ < times) {
      if (thrown) throw Object.assign(new Error("Throttled"), { body: refusal(0) });
      return { json: async () => refusal(0) };
    }
    return { json: async () => ({ data: { ok: true } }) };
  }) as AdminGraphql;
  return { graphql, asked: () => asked };
}

describe("asking Shopify when its allowance is used up", () => {
  it("asks again until there is room, however Shopify says it, and passes on the answer", async () => {
    for (const thrown of [false, true]) {
      const s = busy(2, thrown);
      expect(await (await patient(s.graphql)("query A { x }")).json()).toEqual({ data: { ok: true } });
      expect(s.asked()).toBe(3);
    }
  });

  it("gives up in time and passes on what Shopify said", async () => {
    const returned = busy(99);
    expect(await (await patient(returned.graphql, 600)("query A { x }")).json()).toMatchObject({ errors: [{ message: "Throttled" }] });
    const threw = busy(99, true);
    await expect(patient(threw.graphql, 600)("query A { x }")).rejects.toThrow("Throttled");
    expect(threw.asked()).toBeLessThan(5);
  });

  it("asks once when the answer is an error of another kind", async () => {
    let asked = 0;
    const refused = (async () => { asked++; return { json: async () => ({ errors: [{ message: "Access denied" }] }) }; }) as AdminGraphql;
    expect(await (await patient(refused)("mutation B { x }")).json()).toEqual({ errors: [{ message: "Access denied" }] });
    const down = (async () => { asked++; throw new Error("fetch failed"); }) as AdminGraphql;
    await expect(patient(down)("mutation B { x }")).rejects.toThrow("fetch failed");
    expect(asked).toBe(2);
  });
});
