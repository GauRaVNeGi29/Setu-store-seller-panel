import type { AdminGraphql } from "../../app/lib/orders/sync.server";

/**
 * A stand-in for the part of Shopify's Admin API that app/lib/products uses.
 * It keeps products in memory and behaves like Shopify where the app depends
 * on it:
 *  - productSet: one call creates or changes a product; a list that is sent
 *    (variants, files) replaces the whole list, a field left out is untouched;
 *    a rejected product saves nothing; a custom id finds the same product;
 *  - reads page variants and media, 100 at a time;
 *  - status, channels, the app's metafields, delete.
 * `fail` makes the next call of an operation fail, the way Shopify can.
 */

export type FakeVariant = {
  id: string; sku: string | null; barcode: string | null; price: string; compareAtPrice: string | null; taxable: boolean; inventoryPolicy: "DENY" | "CONTINUE";
  options: { name: string; value: string }[]; mediaId: string | null; quantity: number | null;
  item: { tracked: boolean; requiresShipping: boolean; countryCodeOfOrigin: string | null; harmonizedSystemCode: string | null; cost: string | null; weight: { value: number; unit: string } | null };
};
export type FakeProduct = {
  id: string; title: string; handle: string; vendor: string; status: string; productType: string; updatedAt: string;
  descriptionHtml: string; tags: string[]; category: string | null; seo: { title: string | null; description: string | null };
  options: { name: string; values: string[] }[]; media: { id: string; alt: string | null; url: string; type: string }[]; variants: FakeVariant[];
  published: Set<string>; metafields: Map<string, string>; collections: string[];
};

export const ONLINE = "gid://shopify/Publication/1";
export const POS = "gid://shopify/Publication/2";
export const LOCATION = "gid://shopify/Location/1";
export const RINGS = "gid://shopify/TaxonomyCategory/aa-6-9";
const CATEGORY_NAMES: Record<string, string> = { [RINGS]: "Apparel & Accessories > Jewelry > Rings", "gid://shopify/TaxonomyCategory/aa-6-6": "Apparel & Accessories > Jewelry > Earrings", "gid://shopify/TaxonomyCategory/hg-3-12": "Home & Garden > Decor > Candles" };

type Failure = "throttled" | "network" | "userError" | "topLevel" | "variantLimit";

export function fakeProductStore(opts: { pos?: boolean } = {}) {
  const products = new Map<string, FakeProduct>();
  const calls: { op: string; variables: Record<string, unknown> }[] = [];
  const failures = new Map<string, Failure[]>();
  const definitions = new Set<string>();
  let seq = 1000, clock = Date.parse("2026-12-17T06:00:00Z");
  const next = (kind: string) => `gid://shopify/${kind}/${++seq}`;
  const tick = () => new Date((clock += 1000)).toISOString();
  // Like Shopify, a picture fetched from somewhere else is kept under Shopify's own address, with its file name.
  const rehost = (source: string, type: string) =>
    type !== "IMAGE" || !/^https:\/\//.test(source) || source.includes("shopify.example") ? source : `https://cdn.shopify.example/s/files/1/0001/files/${source.split(/[?#]/)[0].split("/").pop()}?v=1`;
  const handleize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  /** Puts a product straight into the store, as if it had been made in Shopify admin. */
  function seed(p: Partial<FakeProduct> & { title: string; vendor: string }, variants: Partial<FakeVariant>[] = [{}]): FakeProduct {
    const id = p.id ?? next("Product");
    const full: FakeProduct = {
      id, handle: handleize(p.title), status: "ACTIVE", productType: "", updatedAt: tick(), descriptionHtml: "", tags: [], category: null,
      seo: { title: null, description: null }, options: [{ name: "Title", values: ["Default Title"] }], media: [], published: new Set(p.status === "DRAFT" || p.status === "ARCHIVED" ? [] : [ONLINE]),
      metafields: new Map(), collections: [], variants: [], ...p,
    };
    full.variants = variants.map((v, i) => ({
      id: next("ProductVariant"), sku: null, barcode: null, price: "100.00", compareAtPrice: null, taxable: true, inventoryPolicy: "DENY",
      options: full.options.map((o) => ({ name: o.name, value: o.values[i % o.values.length] })), mediaId: null, quantity: 10,
      item: { tracked: true, requiresShipping: true, countryCodeOfOrigin: null, harmonizedSystemCode: null, cost: null, weight: null }, ...v,
    }));
    products.set(id, full);
    return full;
  }

  /** The next `times` calls of this operation fail in the given way. */
  function fail(op: string, how: Failure, times = 1) {
    failures.set(op, [...(failures.get(op) ?? []), ...Array.from({ length: times }, () => how)]);
  }

  const summary = (p: FakeProduct, online: string) => {
    const prices = p.variants.map((v) => Number(v.price));
    return {
      id: p.id, title: p.title, handle: p.handle, vendor: p.vendor, status: p.status, productType: p.productType, updatedAt: p.updatedAt,
      totalInventory: p.variants.reduce((n, v) => n + (v.item.tracked ? v.quantity ?? 0 : 0), 0),
      tracksInventory: p.variants.some((v) => v.item.tracked),
      publishedOnPublication: p.published.has(online),
      featuredMedia: p.media[0] ? { preview: { image: { url: p.media[0].url } } } : null,
      variantsCount: { count: p.variants.length },
      priceRangeV2: prices.length ? { minVariantPrice: { amount: Math.min(...prices).toFixed(2) }, maxVariantPrice: { amount: Math.max(...prices).toFixed(2) } } : null,
      skuList: { nodes: p.variants.slice(0, 100).map((v) => ({ sku: v.sku, barcode: v.barcode })) },
    };
  };
  const page = <T,>(all: T[], after: unknown) => {
    const from = typeof after === "string" ? Number(after) : 0;
    const nodes = all.slice(from, from + 100);
    return { pageInfo: { hasNextPage: from + 100 < all.length, endCursor: from + 100 < all.length ? String(from + 100) : null }, nodes };
  };

  function productSet(v: Record<string, unknown>) {
    const input = v.input as Record<string, unknown>;
    const identifier = v.identifier as { id?: string; customId?: { namespace: string; key: string; value: string } } | null;
    const errors: { field: string[]; message: string; code: string }[] = [];
    let p: FakeProduct | undefined;
    if (identifier?.id) {
      p = products.get(identifier.id);
      if (!p) return { product: null, userErrors: [{ field: ["identifier"], message: "Product does not exist", code: "PRODUCT_DOES_NOT_EXIST" }] };
    } else if (identifier?.customId) {
      const k = `${identifier.customId.namespace}.${identifier.customId.key}`;
      p = [...products.values()].find((x) => x.metafields.get(k) === identifier.customId!.value);
    }
    if ((!p || "title" in input) && !String(input.title ?? "").trim()) errors.push({ field: ["input", "title"], message: "Title can't be blank", code: "INVALID" });
    const vs = input.variants as Record<string, unknown>[] | undefined;
    for (const [i, x] of (vs ?? []).entries()) {
      if (Number.isNaN(Number(x.price)) || Number(x.price) < 0) errors.push({ field: ["input", "variants", String(i), "price"], message: "Price must be a number of 0 or more", code: "INVALID" });
      if (x.id && !p?.variants.some((old) => old.id === x.id)) errors.push({ field: ["input", "variants", String(i), "id"], message: "Variant does not exist", code: "INVALID" });
    }
    // An address belongs to one product: a given one that is taken is refused.
    if ("handle" in input && [...products.values()].some((x) => x !== p && x.handle === String(input.handle))) errors.push({ field: ["input", "handle"], message: "Handle has already been taken", code: "TAKEN" });
    if (errors.length) return { product: null, userErrors: errors }; // nothing is saved

    const fresh = !p;
    p ??= { id: next("Product"), title: "", handle: "", vendor: "", status: "DRAFT", productType: "", updatedAt: "", descriptionHtml: "", tags: [], category: null, seo: { title: null, description: null }, options: [], media: [], variants: [], published: new Set(), metafields: new Map(), collections: [] };
    if (fresh && identifier?.customId) p.metafields.set(`${identifier.customId.namespace}.${identifier.customId.key}`, identifier.customId.value);
    for (const f of ["title", "descriptionHtml", "vendor", "productType", "status"] as const) if (f in input) p[f] = String(input[f] ?? "");
    if ("tags" in input) p.tags = [...(input.tags as string[])];
    if ("category" in input) p.category = (input.category as string) ?? null;
    if ("seo" in input) p.seo = { title: null, description: null, ...(input.seo as object) };
    // An address Shopify makes up itself gets a number added when it is taken.
    const taken = (h: string) => [...products.values()].some((x) => x !== p && x.handle === h);
    if ("handle" in input) p.handle = String(input.handle);
    else if (fresh) {
      let h = handleize(p.title), k = 0;
      while (taken(h)) h = `${handleize(p.title)}-${++k}`;
      p.handle = h;
    }
    if ("collections" in input) p.collections = [...(input.collections as string[])];
    if ("productOptions" in input) p.options = (input.productOptions as { name: string; values: { name: string }[] }[]).map((o) => ({ name: o.name, values: o.values.map((x) => x.name) }));
    if ("files" in input) {
      const old = new Map(p.media.map((m) => [m.id, m]));
      p.media = (input.files as { id?: string; originalSource?: string; alt?: string; contentType?: string }[]).map((f) =>
        f.id && old.has(f.id) ? { ...old.get(f.id)!, alt: f.alt ?? null } : { id: next("MediaImage"), alt: f.alt ?? null, url: rehost(f.originalSource ?? "", f.contentType ?? "IMAGE"), type: f.contentType ?? "IMAGE" });
    }
    if (vs) {
      const old = new Map(p.variants.map((x) => [x.id, x]));
      p.variants = vs.map((x) => {
        const was = x.id ? old.get(x.id as string) : undefined;
        const item = (x.inventoryItem ?? {}) as Record<string, unknown>;
        const qty = (x.inventoryQuantities as { quantity: number }[] | undefined)?.[0]?.quantity;
        const weight = (item.measurement as { weight?: { value: number; unit: string } } | undefined)?.weight;
        return {
          id: was?.id ?? next("ProductVariant"),
          sku: (x.sku as string) ?? null, barcode: (x.barcode as string) ?? null, price: Number(x.price).toFixed(2),
          compareAtPrice: x.compareAtPrice ? Number(x.compareAtPrice).toFixed(2) : null, taxable: (x.taxable as boolean) ?? true, inventoryPolicy: (x.inventoryPolicy as "DENY" | "CONTINUE") ?? "DENY",
          options: (x.optionValues as { optionName: string; name: string }[]).map((o) => ({ name: o.optionName, value: o.name })),
          mediaId: (x.file as { id?: string } | undefined)?.id ?? null,
          quantity: qty ?? was?.quantity ?? 0,
          item: {
            tracked: (item.tracked as boolean) ?? true, requiresShipping: (item.requiresShipping as boolean) ?? true,
            countryCodeOfOrigin: (item.countryCodeOfOrigin as string) ?? null, harmonizedSystemCode: (item.harmonizedSystemCode as string) ?? null,
            cost: item.cost ? Number(item.cost).toFixed(2) : null, weight: weight ?? was?.item.weight ?? null,
          },
        };
      });
    }
    p.updatedAt = tick();
    products.set(p.id, p);
    return { product: { id: p.id, status: p.status, handle: p.handle }, userErrors: [] };
  }

  const graphql: AdminGraphql = async (query, options) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
    const v = (options?.variables ?? {}) as Record<string, unknown>;
    calls.push({ op, variables: v });
    const json = (body: unknown) => ({ json: async () => body }) as unknown as Response;
    const data = (d: unknown) => json({ data: d });

    const how = failures.get(op)?.shift();
    if (how === "network") throw new Error("fetch failed");
    if (how === "throttled") return json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] });
    if (how === "variantLimit") return json({ errors: [{ message: "Daily variant creation limit reached. Please try again later.", extensions: { code: "VARIANT_THROTTLE_EXCEEDED" } }] });
    if (how === "topLevel") return json({ errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] });
    const refused = how === "userError" ? [{ field: ["base"], message: "Shopify refused this", code: "INVALID" }] : null;

    switch (op) {
      case "SetuProductChannels":
        return data({ publications: { nodes: [{ id: ONLINE, catalog: { apps: { nodes: [{ handle: "online_store" }] } } }, ...(opts.pos === false ? [] : [{ id: POS, catalog: { apps: { nodes: [{ handle: "pos" }] } } }])] } });
      case "SetuProductSummary": {
        const p = products.get(v.id as string);
        return data({ product: p ? summary(p, v.online as string) : null });
      }
      case "SetuProductSummaries": {
        // Like Shopify's search: case-insensitive, and a longer name that starts with the term matches too.
        const term = /vendor:'([^']*)'/.exec(String(v.query ?? ""))?.[1]?.toLowerCase();
        const all = [...products.values()].filter((p) => term === undefined || p.vendor.toLowerCase().startsWith(term)).sort((a, b) => a.id.localeCompare(b.id));
        const from = typeof v.cursor === "string" ? Number(v.cursor) : 0;
        return data({ products: { pageInfo: { hasNextPage: from + 50 < all.length, endCursor: from + 50 < all.length ? String(from + 50) : null }, nodes: all.slice(from, from + 50).map((p) => summary(p, v.online as string)) } });
      }
      case "SetuProduct": {
        const p = products.get(v.id as string);
        if (!p) return data({ product: null });
        return data({
          product: {
            ...summary(p, v.online as string), descriptionHtml: p.descriptionHtml, tags: p.tags, category: p.category ? { id: p.category, fullName: CATEGORY_NAMES[p.category] ?? null } : null, seo: p.seo, options: p.options,
            media: page(p.media.map((m) => ({ id: m.id, alt: m.alt, mediaContentType: m.type, preview: { image: { url: m.url } } })), v.mediaCursor),
            variants: page(p.variants.map((x) => ({
              id: x.id, sku: x.sku, barcode: x.barcode, price: x.price, compareAtPrice: x.compareAtPrice, taxable: x.taxable, inventoryPolicy: x.inventoryPolicy, inventoryQuantity: x.quantity,
              selectedOptions: x.options, media: { nodes: x.mediaId ? [{ id: x.mediaId }] : [] },
              inventoryItem: { tracked: x.item.tracked, requiresShipping: x.item.requiresShipping, countryCodeOfOrigin: x.item.countryCodeOfOrigin, harmonizedSystemCode: x.item.harmonizedSystemCode, unitCost: x.item.cost ? { amount: x.item.cost } : null, measurement: { weight: x.item.weight } },
            })), v.variantCursor),
          },
        });
      }
      case "SetuProductSet":
        return data({ productSet: refused ? { product: null, userErrors: refused } : productSet(v) });
      case "SetuProductStatus": {
        const input = v.product as { id: string; status: string };
        const p = products.get(input.id);
        if (refused || !p) return data({ productUpdate: { product: null, userErrors: refused ?? [{ field: ["id"], message: "Product does not exist" }] } });
        p.status = input.status; p.updatedAt = tick();
        return data({ productUpdate: { product: { id: p.id, status: p.status }, userErrors: [] } });
      }
      case "SetuProductPublish":
      case "SetuProductUnpublish": {
        const p = products.get(v.id as string);
        const key = op === "SetuProductPublish" ? "publishablePublish" : "publishableUnpublish";
        if (refused || !p) return data({ [key]: { userErrors: refused ?? [{ field: ["id"], message: "Product does not exist" }] } });
        for (const i of v.input as { publicationId: string }[]) if (op === "SetuProductPublish") p.published.add(i.publicationId); else p.published.delete(i.publicationId);
        p.updatedAt = tick();
        return data({ [key]: { userErrors: [] } });
      }
      case "SetuProductFields": {
        if (refused) return data({ metafieldsSet: { userErrors: refused } });
        for (const m of v.metafields as { ownerId: string; namespace: string; key: string; value: string }[]) products.get(m.ownerId)?.metafields.set(`${m.namespace}.${m.key}`, m.value);
        return data({ metafieldsSet: { userErrors: [] } });
      }
      case "SetuProductDelete": {
        const id = (v.input as { id: string }).id;
        if (refused) return data({ productDelete: { deletedProductId: null, userErrors: refused } });
        if (!products.delete(id)) return data({ productDelete: { deletedProductId: null, userErrors: [{ field: ["id"], message: "Product does not exist" }] } });
        return data({ productDelete: { deletedProductId: id, userErrors: [] } });
      }
      case "SetuProductHandle": {
        const hit = [...products.values()].find((x) => x.handle === v.handle);
        return data({ productByIdentifier: hit ? { id: hit.id, vendor: hit.vendor } : null });
      }
      case "SetuSyncPrimaryLocation":
        return data({ locations: { nodes: [{ id: LOCATION }] } });
      case "SetuStagedUpload": {
        if (refused) return data({ stagedUploadsCreate: { stagedTargets: null, userErrors: refused } });
        const f = (v.input as { filename: string }[])[0];
        const n = next("Upload").split("/").pop();
        return data({ stagedUploadsCreate: { stagedTargets: [{ url: "https://uploads.shopify.example/staged", resourceUrl: `https://uploads.shopify.example/staged/${n}/${f.filename}`, parameters: [{ name: "key", value: `tmp/${n}/${f.filename}` }, { name: "policy", value: "signed" }] }], userErrors: [] } });
      }
      case "SetuCategoryChildren": {
        const tree: Record<string, [string, string][]> = {
          "": [["gid://shopify/TaxonomyCategory/aa", "Apparel & Accessories"], ["gid://shopify/TaxonomyCategory/hg", "Home & Garden"]],
          "gid://shopify/TaxonomyCategory/aa": [["gid://shopify/TaxonomyCategory/aa-6", "Apparel & Accessories > Jewelry"]],
          "gid://shopify/TaxonomyCategory/aa-6": [[RINGS, "Apparel & Accessories > Jewelry > Rings"], ["gid://shopify/TaxonomyCategory/aa-6-6", "Apparel & Accessories > Jewelry > Earrings"]],
          "gid://shopify/TaxonomyCategory/hg": [["gid://shopify/TaxonomyCategory/hg-3", "Home & Garden > Decor"]],
          "gid://shopify/TaxonomyCategory/hg-3": [["gid://shopify/TaxonomyCategory/hg-3-12", "Home & Garden > Decor > Candles"]],
        };
        return data({ taxonomy: { categories: { nodes: (tree[String(v.parent ?? "")] ?? []).map(([id, fullName]) => ({ id, fullName, name: fullName.split(" > ").pop() })) } } });
      }
      case "SetuCategories": {
        const all = [{ id: RINGS, fullName: CATEGORY_NAMES[RINGS] }, { id: "gid://shopify/TaxonomyCategory/hg-3-12", fullName: "Home & Garden > Decor > Candles" }];
        return data({ taxonomy: { categories: { nodes: all.filter((c) => c.fullName.toLowerCase().includes(String(v.search).toLowerCase())) } } });
      }
      case "SetuProductDefinition": {
        const d = v.definition as { namespace: string; key: string };
        const k = `${d.namespace}.${d.key}`;
        if (definitions.has(k)) return data({ metafieldDefinitionCreate: { createdDefinition: null, userErrors: [{ field: ["definition", "key"], message: "Key is in use for Product metafields on the '$app:setu' namespace.", code: "TAKEN" }] } });
        definitions.add(k);
        return data({ metafieldDefinitionCreate: { createdDefinition: { id: next("MetafieldDefinition") }, userErrors: [] } });
      }
      case "DiscoveryProduct": { // the catalogue copy behind the storefront recommendations
        const p = products.get(v.id as string);
        return data({
          product: p ? {
            id: p.id, handle: p.handle, title: p.title, vendor: p.vendor, productType: p.productType, status: p.status, tags: p.tags, createdAt: p.updatedAt, updatedAt: p.updatedAt,
            onlineStoreUrl: null, publishedAt: p.published.has(ONLINE) ? p.updatedAt : null, totalInventory: p.variants.reduce((n, x) => n + (x.quantity ?? 0), 0), tracksInventory: p.variants.some((x) => x.item.tracked),
            description: p.descriptionHtml.replace(/<[^>]+>/g, " "), priceRangeV2: { minVariantPrice: { amount: Math.min(...p.variants.map((x) => Number(x.price))).toFixed(2), currencyCode: "INR" } },
            collections: { nodes: p.collections.map((title) => ({ title })) }, metafields: { nodes: [] },
          } : null,
        });
      }
      default:
        throw new Error(`fake-products: no stand-in for ${op}`);
    }
  };

  return { graphql, products, calls, seed, fail, definitions, callsOf: (op: string) => calls.filter((c) => c.op === op) };
}
