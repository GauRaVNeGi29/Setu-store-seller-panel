import { beforeEach, describe, expect, it } from "vitest";
import { forgetLocations, makeSetuWriter, primaryLocationId } from "../app/lib/sync/writer.server";
import type { AdminGraphql } from "../app/lib/orders/sync.server";

type Call = { query: string; variables: Record<string, unknown> };

function fakeSetu(opts: { userErrors?: { message: string }[]; noLocation?: boolean } = {}) {
  const calls: Call[] = [];
  const graphql: AdminGraphql = async (query, options) => {
    calls.push({ query, variables: (options?.variables ?? {}) as Record<string, unknown> });
    return {
      json: async () =>
        query.includes("SetuSyncPrimaryLocation")
          ? { data: { locations: { nodes: opts.noLocation ? [] : [{ id: "gid://shopify/Location/77" }] } } }
          : { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { reason: "correction" }, userErrors: opts.userErrors ?? [] } } },
    };
  };
  return { graphql, calls };
}

const writerWith = (fake: { graphql: AdminGraphql }) => makeSetuWriter(async () => fake.graphql);

describe("the Setu Store writer", () => {
  beforeEach(forgetLocations);

  it("asks for the location once for a burst of changes, and again after a write that failed", async () => {
    const fake = fakeSetu(), writer = writerWith(fake), asked = () => fake.calls.filter((c) => c.query.includes("SetuSyncPrimaryLocation")).length;
    for (let i = 1; i <= 5; i++) expect(await writer("shop.myshopify.com", [{ inventoryItemId: BigInt(i), newQty: 5, oldQty: 4 }])).toEqual({ ok: true });
    expect(asked()).toBe(1);
    await writer("other.myshopify.com", [{ inventoryItemId: 1n, newQty: 5, oldQty: 4 }]);
    expect(asked()).toBe(2);
    await writerWith(fakeSetu({ userErrors: [{ message: "The location could not be found." }] }))("shop.myshopify.com", [{ inventoryItemId: 1n, newQty: 5, oldQty: 4 }]);
    await writer("shop.myshopify.com", [{ inventoryItemId: 9n, newQty: 5, oldQty: 4 }]);
    expect(asked()).toBe(3);
  });

  it("sets available at the primary location with compare-and-swap on the read value", async () => {
    const fake = fakeSetu();
    const r = await writerWith(fake)("shop.myshopify.com", [{ inventoryItemId: 123n, newQty: 7, oldQty: 2 }]);
    expect(r).toEqual({ ok: true });
    const write = fake.calls.find((c) => c.query.includes("inventorySetQuantities"))!;
    expect(write.query).toContain("@idempotent(key: $idempotencyKey)");
    expect(String(write.variables.idempotencyKey)).toMatch(/[0-9a-f-]{36}/);
    const input = write.variables.input as { name: string; reason: string; quantities: Record<string, unknown>[] };
    expect(input.name).toBe("available");
    expect(input.reason).toBe("correction");
    expect(input.quantities).toEqual([
      { inventoryItemId: "gid://shopify/InventoryItem/123", locationId: "gid://shopify/Location/77", quantity: 7, changeFromQuantity: 2 },
    ]);
  });

  it("writes in batches of at most 200", async () => {
    const fake = fakeSetu();
    const many = Array.from({ length: 201 }, (_, i) => ({ inventoryItemId: BigInt(i + 1), newQty: 1, oldQty: 0 }));
    const r = await writerWith(fake)("shop.myshopify.com", many);
    expect(r).toEqual({ ok: true });
    const writes = fake.calls.filter((c) => c.query.includes("inventorySetQuantities"));
    expect(writes.length).toBe(2);
    expect((writes[0].variables.input as { quantities: unknown[] }).quantities.length).toBe(200);
    expect((writes[1].variables.input as { quantities: unknown[] }).quantities.length).toBe(1);
  });

  it("reports userErrors (a compare mismatch) instead of pretending success", async () => {
    const fake = fakeSetu({ userErrors: [{ message: "The quantity has changed since it was read." }] });
    const r = await writerWith(fake)("shop.myshopify.com", [{ inventoryItemId: 1n, newQty: 5, oldQty: 4 }]);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("changed since") });
  });

  it("fails plainly when the store has no active location", async () => {
    const fake = fakeSetu({ noLocation: true });
    const r = await writerWith(fake)("shop.myshopify.com", [{ inventoryItemId: 1n, newQty: 5, oldQty: 4 }]);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("location") });
  });

  it("primaryLocationId returns the gid", async () => {
    const fake = fakeSetu();
    expect(await primaryLocationId(fake.graphql)).toBe("gid://shopify/Location/77");
  });
});
