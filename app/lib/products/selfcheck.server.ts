import type { AdminGraphql } from "../orders/sync.server";
import { LIVE_STORE } from "../guard.server";
import { primaryLocationId } from "../sync/writer.server";
import type { ProductContent } from "./rules";
import {
  approvalChannels, deleteProduct, ensureProductDefinitions, publishTo, readProduct, salesChannels, saveProduct, setShopifyStatus, writeStatusCopy,
} from "./shopify.server";

/**
 * A check of product writing against the real store, for the development
 * store only: it creates one Draft product named "Setu Store write check",
 * exercises every call the product pages will make, and deletes the product
 * again. It confirms on a real Shopify what the automated tests can only
 * assume from the documentation: that a custom id finds the same product,
 * that a rejected save leaves nothing behind, and that variant ids survive
 * an edit. Refused on the live store.
 */

export type CheckLine = { check: string; ok: boolean; detail?: string };
export const CHECK_TITLE = "Setu Store write check (safe to delete)";

const sample = (): ProductContent => ({
  title: CHECK_TITLE, descriptionHtml: "<p>Made by the Setu Store Seller Panel to check product writing. It deletes itself.</p>", productType: "Write check", categoryId: null,
  tags: ["setu-write-check"], handle: null, seoTitle: "Write check", seoDescription: null,
  options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units"] }],
  media: [],
  variants: [
    { options: ["5-49 units"], sku: "SETU-CHECK-1", barcode: "8900000000017", price: "100.00", compareAtPrice: "120.00", quantity: 3, hsCode: "711790", weight: 5, weightUnit: "GRAMS", countryOfOrigin: "IN" },
    { options: ["50-99 units"], sku: "SETU-CHECK-1", price: "90.00", quantity: 3, hsCode: "711790", weight: 5, weightUnit: "GRAMS", countryOfOrigin: "IN" },
  ],
  metafields: [],
});

export async function checkProductWriting(graphql: AdminGraphql, shop: string): Promise<CheckLine[]> {
  if (shop.toLowerCase() === LIVE_STORE) return [{ check: "Development store only", ok: false, detail: "This check creates and deletes a product, so it never runs on the live store." }];
  const lines: CheckLine[] = [];
  const customId = `check_${Date.now()}`;
  let id: bigint | null = null;
  const step = async (check: string, run: () => Promise<string | void>) => {
    try {
      const detail = await run();
      lines.push({ check, ok: true, ...(detail ? { detail } : {}) });
      return true;
    } catch (e) {
      lines.push({ check, ok: false, detail: (e instanceof Error ? e.message : String(e)).slice(0, 400) });
      return false;
    }
  };
  const must = (ok: boolean, why: string) => { if (!ok) throw new Error(why); };

  try {
    const locationId = await primaryLocationId(graphql).catch(() => null);
    const save = { vendor: "Setu Store write check", status: "DRAFT" as const, locationId, writeQuantities: true };

    await step("The app's two product fields are defined", () => ensureProductDefinitions(graphql, shop));
    const made = await step("A product is created as Draft, not published", async () => {
      const saved = await saveProduct(graphql, sample(), { ...save, customId });
      id = saved.id;
      const read = await readProduct(graphql, shop, saved.id);
      must(!!read, "The product could not be read back.");
      must(read!.summary.status === "DRAFT" && !read!.summary.published, `Status ${read!.summary.status}, published ${read!.summary.published}.`);
      must(read!.content.variants.length === 2 && read!.content.variants[0].barcode === "8900000000017" && read!.content.variants[0].hsCode === "711790", "Variants, barcode or HS code did not read back as written.");
      return `Product ${saved.id}`;
    });
    if (!made || id === null) return lines;
    const productId: bigint = id;

    await step("Saving again with the same custom id finds the same product (no duplicate)", async () => {
      const again = await saveProduct(graphql, sample(), { ...save, customId });
      if (again.id !== productId) {
        await deleteProduct(graphql, again.id).catch(() => {});
        throw new Error(`A second product ${again.id} was created.`);
      }
    });
    await step("A rejected save leaves the product exactly as it was", async () => {
      const before = (await readProduct(graphql, shop, productId))!.content;
      const bad: ProductContent = { ...before, descriptionHtml: "<p>This must not be saved.</p>", variants: before.variants.map((v, i) => (i === 1 ? { ...v, price: "-5" } : v)) };
      let refused = false;
      try { await saveProduct(graphql, bad, { ...save, id: productId }); } catch { refused = true; }
      must(refused, "Shopify accepted a negative price.");
      const after = (await readProduct(graphql, shop, productId))!.content;
      must(after.descriptionHtml === before.descriptionHtml && after.variants[1].price === before.variants[1].price, "Part of the rejected save was kept.");
    });
    await step("An edit keeps the variant ids, and adds a third variant", async () => {
      const before = (await readProduct(graphql, shop, productId))!.content;
      const edited: ProductContent = {
        ...before, options: [{ name: "Order Quantity", values: ["5-49 units", "50-99 units", "100+ units"] }],
        variants: [...before.variants, { options: ["100+ units"], sku: "SETU-CHECK-1", price: "80.00", quantity: 1 }],
      };
      await saveProduct(graphql, edited, { ...save, id: productId });
      const after = (await readProduct(graphql, shop, productId))!.content;
      must(after.variants.length === 3, `${after.variants.length} variants after the edit.`);
      must(after.variants[0].id === before.variants[0].id && after.variants[1].id === before.variants[1].id, "Variant ids changed.");
    });
    await step("Approval: Active, published to the channels, confirmed by reading back", async () => {
      const channels = await salesChannels(graphql, shop);
      must((await setShopifyStatus(graphql, productId, "ACTIVE")) === "ACTIVE", "Status was not Active.");
      await publishTo(graphql, productId, approvalChannels(channels));
      const read = (await readProduct(graphql, shop, productId))!;
      must(read.summary.status === "ACTIVE" && read.summary.published, `Status ${read.summary.status}, published ${read.summary.published}.`);
      return channels.pos ? "Online Store and Point of Sale" : "Online Store (this store has no Point of Sale channel)";
    });
    await step("One call takes a live product back to Draft together with an edit", async () => {
      const before = (await readProduct(graphql, shop, productId))!.content;
      const saved = await saveProduct(graphql, { ...before, tags: [...before.tags, "edited"] }, { ...save, id: productId, status: "DRAFT" });
      must(saved.status === "DRAFT", `Status ${saved.status} after the edit.`);
    });
    await step("The status copy is written on the product", () => writeStatusCopy(graphql, productId, "requires_approval"));
  } finally {
    if (id !== null) {
      const productId: bigint = id;
      await step("The check product is deleted again", async () => {
        await deleteProduct(graphql, productId);
        must((await readProduct(graphql, shop, productId)) === null, "The product is still there. Delete it by hand in Shopify admin.");
      });
    }
  }
  return lines;
}
