/**
 * A small marketplace for the recommendation tests: 117 products from ten
 * sellers, one of them holding over a third of the catalogue, as on Setu Store.
 * Titles follow the real catalogue's patterns and go through the same clean-up
 * rules as real products, so the attributes are what production would see.
 */
import { normalise } from "../../../app/lib/discovery/catalogue/normalise";
import { buildIndex, type CatalogueIndex, type IndexedProduct, type PopularityRow, type ProductRow } from "../../../app/lib/discovery/reco/catalogue";
import type { EventRow } from "../../../app/lib/discovery/reco/profile";

export const NOW = Date.parse("2026-12-14T08:00:00Z");
export const DAY = 86_400_000;
export const MINUTE = 60_000;

const STONES = ["Turquoise", "Amethyst", "Moonstone", "Garnet", "Opal", "Labradorite", "Citrine", "Peridot", "Onyx", "Lapis Lazuli", "Blue Topaz"];
const FORMS = ["Stud Earrings", "Drop Earrings", "Ring", "Pendant Necklace"];
const artPalace: [string, string][] = STONES.flatMap((stone) => FORMS.map((form): [string, string] => [`${stone} ${form} 925 Sterling Silver for Women`, ""]));

const SELLERS: Record<string, [string, string][]> = {
  "Art Palace": artPalace, // 44
  "Urban Store": [
    ["Gold Tone Herringbone Chain Necklace ― Minimalist Flat Snake", "Necklaces"],
    ["Gold Chunky Chain Link Bracelet ― Elegant Statement Bracelet", "Bracelets"],
    ["Silver Spike Hoop Earrings ― Edgy Drop Earrings", "Earrings"],
    ["Gold Star Nose Stud with Gemstone Accents", "Earrings"],
    ["Golden Knot Statement Ring ― Twisted Rope Design", "Rings"],
    ["Silver Moon Pendant Layered Necklace", "Necklaces"],
    ["Gold Heart Stud Earrings", "Earrings"],
    ["Pearl Drop Earrings Gold Tone", "Earrings"],
    ["Gold Butterfly Charm Bracelet", "Bracelets"],
    ["Silver Sun Pendant Necklace ― Celestial", "Necklaces"],
    ["Gold Tone Evil Eye Bracelet", "Bracelets"],
    ["Gold Floral Double-Wrap Armlet", "Bracelets"],
    ["Gold Leaf Hoop Earrings", "Earrings"],
    ["Silver Minimalist Bar Necklace", "Necklaces"],
    ["Gold Geometric Triangle Stud Earrings", "Earrings"],
    ["Gold Cuban Chain Anklet", "Anklets"],
  ],
  "Wear Zing": [
    ["18K Gold Plated Huggie Hoop Earrings", "Earrings"],
    ["Gold Plated Stainless Steel Tennis Bracelet", "Bracelets"],
    ["18K Gold Plated Emerald Pendant Necklace", "Necklace"],
    ["Gold Plated Moonstone Ring", "Rings"],
    ["Gold Plated Layered Chain Necklace", "Necklace"],
    ["Gold Plated Pearl Stud Earrings", "Earrings"],
    ["Rose Gold Plated Heart Ring", "Rings"],
    ["Gold Plated Evil Eye Anklet", "Anklets"],
    ["925 Sterling Silver Minimalist Stud Earrings", "Earrings"],
  ],
  "Pyramid and Precious": [
    ["Amethyst Bead Bracelet 8mm", "Beaded Bracelet"],
    ["Rose Quartz Bead Bracelet 8mm", "Beaded Bracelet"],
    ["Tiger Eye Bead Bracelet 8mm", "Beaded Bracelet"],
    ["Lapis Lazuli Bead Bracelet 8mm", "Beaded Bracelet"],
    ["Gemstone Cluster Beads Charms", "Pendants & Necklaces"],
    ["Seven Chakra Gemstone Bracelet", "Beaded Bracelet"],
    ["Turquoise Bead Necklace", "Pendants & Necklaces"],
    ["Moonstone Bezel Charm", "Pendants & Necklaces"],
  ],
  Ashnur: [
    ["Bubble Candle", "Shaped Candle"],
    ["Rose Ball Candle", "Floral Candle"],
    ["Peony & Heart Candle Set", "Floral Candle"],
    ["Lavender Soy Wax Candle in Glass Jar", "Jar Candle"],
    ["Shell Shaped Candle", "Shaped Candle"],
    ["Christmas Tree Candle", "Shaped Candle"],
    ["Vanilla Soy Wax Candle", "Jar Candle"],
    ["Sunflower Candle", "Floral Candle"],
  ],
  "The Bamboo Bae": [
    ["Bamboo Toothbrush | Pack of 4", ""],
    ["Bamboo Cutlery Set with Canvas Pouch – Reusable Travel Essentials", "Bamboo Cutlery"],
    ["Coconut Shell Bowl | Handcrafted & Natural", ""],
    ["Cork Coasters Set of 4 | Eco-Friendly", ""],
    ["Bamboo Tumbler with Lid | Reusable", ""],
    ["Mandala Cork Soy Wax Candle with Bamboo Lid | Eco-Friendly", ""],
    ["Bamboo Pen Stand | Desk Organizer", ""],
    ["Neem Wood Comb | Handmade", ""],
  ],
  "Optima Bags": [
    ["Organic Cotton Canvas Tote Bag", "Tote Bags"],
    ["Jute Shopping Tote Bag", "Tote Bags"],
    ["Recycled Cotton Market Tote", "Tote Bags"],
    ["Canvas Tote Bag with Zip", "Tote Bags"],
    ["Non-Woven Promo Tote Bag", "Tote Bags"],
    ["Cotton Drawstring Backpack", "Bags"],
    ["Waterproof Travel Duffel Bag", "Duffel Bags"],
    ["Canvas Zip Pouch", "Bags"],
  ],
  "JAI AMAR PAPERS": [
    ["Handmade Paper Journal", "Journal"],
    ["Traditional print Paper Bahi book", "Bahi Book"],
    ["Paper mache Floral Wall Hanging with handpainted design", "Paper Mache & Handmade Paper Decor"],
    ["Paper mache Christmas Star Hanging", "Paper Mache & Handmade Paper Decor"],
    ["Printed Fabric Book mark with hanging loop", "Paper Mache & Handmade Paper Decor"],
    ["Handmade Paper Notebook", "Journal"],
  ],
  "SHRIJI CRAFTS": [
    ["Handmade Wooden Tic Tac Toe Game", "Wooden Toys"],
    ["Wooden Jigsaw Puzzle", "Wooden Toys"],
    ["Wooden Spectacle Holder Stand", "Wooden Toys"],
    ["Wooden Chess Game", "Wooden Toys"],
    ["Sheesham Wood Coasters", "Wooden Toys"],
    ["Wooden Brain Teaser Puzzle", "Wooden Toys"],
  ],
  "RAJSONS IMPEX": [
    ["Brass Gold Plated Jhumka Earrings", "Earring"],
    ["Brass Kundan Necklace with Stud Earrings", "Necklace"],
    ["Brass Bangle Gold Plated", "Bangle"],
    ["Brass Temple Pendant Necklace", "Necklace"],
  ],
};

function makeRows(): ProductRow[] {
  const rows: ProductRow[] = [];
  let id = 1000;
  for (const [vendor, products] of Object.entries(SELLERS)) {
    products.forEach(([title, productType], i) => {
      id++;
      const attributes = normalise({ title, productType });
      const of = (dimension: string) => attributes.find((a) => a.dimension === dimension)!.value;
      rows.push({
        id: String(id),
        handle: `p-${id}`,
        title,
        vendor,
        category: of("category"),
        type: of("type"),
        available: true,
        price: 400 + ((id * 37) % 23) * 110,
        // Every seventh product went on sale in the last 30 days; the rest are older.
        createdAt: new Date(NOW - 120 * DAY),
        publishedAt: new Date(NOW - (i % 7 === 3 ? 2 + (id % 20) : 90 + (id % 40)) * DAY),
        attrs: attributes.filter((a) => ["material", "stone", "style"].includes(a.dimension)).map((a) => `${a.dimension}:${a.value}`),
      });
    });
  }
  // Price bands as the full sync draws them: thirds within a category, small categories all "mid".
  const byCategory = new Map<string, ProductRow[]>();
  for (const row of rows) byCategory.set(row.category, [...(byCategory.get(row.category) ?? []), row]);
  for (const list of byCategory.values()) {
    list.sort((a, b) => a.price! - b.price! || a.id.localeCompare(b.id));
    list.forEach((row, i) => row.attrs.push(`price_band:${list.length < 6 ? "mid" : ["low", "mid", "high"][Math.floor((i * 3) / list.length)]}`));
  }
  return rows;
}

export const ROWS: ProductRow[] = makeRows();

const idOf = (title: string) => {
  const row = ROWS.find((r) => r.title.startsWith(title));
  if (!row) throw new Error(`No fixture product starts with "${title}"`);
  return row.id;
};

/** A handful of products other (pretend) buyers have looked at. */
export const POPULARITY: PopularityRow[] = [
  { id: idOf("Turquoise Drop Earrings"), viewers: 9, carters: 2 },
  { id: idOf("Gold Tone Herringbone"), viewers: 6, carters: 1 },
  { id: idOf("Bubble Candle"), viewers: 5, carters: 0 },
  { id: idOf("Organic Cotton Canvas Tote"), viewers: 4, carters: 1 },
  { id: idOf("Amethyst Bead Bracelet"), viewers: 3, carters: 0 },
];

export const INDEX: CatalogueIndex = buildIndex(ROWS, POPULARITY, NOW);
/** The same catalogue as the engine sees it with seller spreading switched on (off by default, see config). */
export const SPREAD_INDEX: CatalogueIndex = buildIndex(ROWS, POPULARITY, NOW, true);

/** The fixture product whose title starts with `title`. */
export function product(title: string): IndexedProduct {
  return INDEX.byId.get(idOf(title))!;
}

// --- Events ------------------------------------------------------------------

export const event = (name: string, at: number, over: Partial<EventRow> = {}): EventRow => ({
  name,
  at,
  sessionId: "earlier-visit",
  productId: null,
  collectionId: null,
  seller: null,
  query: null,
  payload: {},
  ...over,
});
const on = (name: string) => (title: string, at: number, over: Partial<EventRow> = {}) => {
  const p = product(title);
  return event(name, at, { productId: p.id, seller: p.vendor, ...over });
};
export const view = on("product_viewed");
export const addToCart = on("product_added_to_cart");
export const removeFromCart = on("product_removed_from_cart");
export const search = (query: string, at: number, over: Partial<EventRow> = {}) => event("search_submitted", at, { query, payload: { query }, ...over });
export const sellerPage = (handle: string, at: number, over: Partial<EventRow> = {}) => event("page_viewed", at, { seller: handle, ...over });
export const checkout = (name: "checkout_started" | "checkout_completed", titles: string[], at: number, over: Partial<EventRow> = {}) =>
  event(name, at, { payload: { lines: titles.map((t) => ({ productId: `gid://shopify/Product/${product(t).id}` })) }, ...over });

/**
 * The proposal's worked example: searches "silver earrings", views three silver
 * earring products, visits the Art Palace storefront and adds one pair to the
 * cart, all in one visit that ended at `end`.
 */
export function silverEarringsVisit(end: number, sessionId = "earlier-visit"): EventRow[] {
  const s = { sessionId };
  return [
    search("silver earrings", end - 10 * MINUTE, s),
    view("Turquoise Stud Earrings", end - 8 * MINUTE, s),
    view("Amethyst Drop Earrings", end - 6 * MINUTE, s),
    view("925 Sterling Silver Minimalist Stud Earrings", end - 4 * MINUTE, s), // another seller
    sellerPage("art-palace", end - 2 * MINUTE, s),
    addToCart("Turquoise Stud Earrings", end, s),
  ];
}
