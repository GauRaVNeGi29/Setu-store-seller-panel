/**
 * Turns a product's raw Shopify fields into clean attributes the
 * recommendation engine can compare: category, type, material, stone, style.
 *
 * Why this exists: the catalogue's own fields are thin and inconsistent.
 * Most products have no tags, the 98 product types include duplicates
 * ("Earring", "Earrings", "Stud/Post Earrings") and some are simply wrong
 * (a necklace filed under "Rings"). The title is the most reliable field, so
 * it is read first; product type, tags and collections fill the gaps.
 *
 * Pure functions, no database and no Shopify calls. The rules were written
 * against real titles from every seller; tests/normalise.test.ts holds them.
 */

export type Dimension = "category" | "type" | "material" | "stone" | "style";
export type AttributeSource = "title" | "type" | "tags" | "collection" | "metafield" | "description" | "default";
export type Attribute = { dimension: Dimension; value: string; source: AttributeSource };

export type RawProduct = {
  title: string;
  productType?: string | null;
  tags?: string[] | null;
  collections?: string[] | null; // collection titles
  description?: string | null;
  /** Labels of Shopify taxonomy metafields, e.g. { "jewelry-material": ["Sterling silver"] }. */
  metafields?: Record<string, string[]> | null;
};

export const OTHER = "Other";

/** Normalised type → category. Every type the rules can produce is listed here. */
export const CATEGORY_OF: Record<string, string> = {
  "Jewellery Sets": "Jewellery",
  Earrings: "Jewellery",
  "Nose Rings": "Jewellery",
  Rings: "Jewellery",
  Anklets: "Jewellery",
  Bracelets: "Jewellery",
  Brooches: "Jewellery",
  "Necklaces & Pendants": "Jewellery",
  "Charms & Beads": "Jewellery",
  "Gift Sets": "Gifts",
  Candles: "Home & Living",
  "Home Decor": "Home & Living",
  "Kitchen & Dining": "Home & Living",
  "Tote Bags": "Bags",
  Bags: "Bags",
  "Journals & Notebooks": "Stationery",
  "Desk Accessories": "Stationery",
  "Toys & Games": "Toys & Games",
  "Personal Care": "Personal Care",
  Accessories: "Accessories",
  [OTHER]: OTHER,
};

type Rule = { value: string; pattern: RegExp };

/**
 * A holder or stand *for* jewellery, glasses or keys is a home item, not the
 * thing it holds ("Bangle Holder Stand", "Key Chain Holder").
 */
const HOLDER_RULE =
  /\b(?:bangle|ring|ear ?ring|necklace|jewel(?:le)?ry|sunglass(?:es)?|spectacle|specs|eyeglass(?:es)?|watch|key ?chain|key)s? (?:\w+ ){0,2}(?:holders?|stands?|organi[sz]ers?|displays?|racks?)\b/;

/** Two or more pieces sold together: "Earrings & Pendant Set", "Necklace with Stud Earrings". */
const JEWELLERY_SET_RULE =
  /\bjewel(?:le)?ry sets?\b|\bnecklace (?:and|&|with) (?:\w+ )?earrings?\b|\b(?:necklace|pendant|earring|ring|bracelet)s?,? (?:and|&) (?:\w+ )?(?:necklace|pendant|earring|ring|bracelet)s? sets?\b|\bnecklace sets?\b|\bbridal sets?\b/;

/** Wording that marks a gift set wherever it appears in the title. A bare "gifting" does not: sellers add it to single items. */
const GIFT_SET_RULE =
  /\bhampers?\b|\bgift (?:sets?|hampers?|combo)\b|\bcorporate set\b|\bgifting (?:combo|sets?|hampers?)\b|\b(?:sets?|combo|kit) - festive gifting\b/;

/** The seller's festive range: a hamper when the words before it name two or more kinds of product. */
const FESTIVE_GIFTING = /\s-\sfestive gifting\b/;

/** The seller filed the product under jewellery without saying which kind. */
const JEWELLERY_HINT = /\bjewel(?:le)?ry\b/;

/**
 * Type rules, most specific first: the first match wins. Order matters:
 * "nose ring" and "earrings" before "rings", "anklet" before "bracelet",
 * "hamper" before "candle", "duffel" before "tote" before "bag".
 */
const STRONG_TYPE_RULES: Rule[] = [
  { value: "Jewellery Sets", pattern: JEWELLERY_SET_RULE },
  { value: "Accessories", pattern: /\bkey ?(?:chains?|rings?)\b|\bsunglass(?:es)?\b/ },
  { value: "Nose Rings", pattern: /\bnose (?:rings?|pins?|studs?)\b/ },
  { value: "Earrings", pattern: /\bear ?rings?\b|\bearings\b|\bstuds?\b|\bhuggies?\b|\bhoops?\b|\bjhumk[ai]s?\b|\bear ?cuffs?\b|\bear (?:jackets?|climbers?)\b|\bdanglers?\b/ },
  { value: "Anklets", pattern: /\banklets?\b|\bpayal\b/ },
  { value: "Bracelets", pattern: /\bbracelets?\b|\bbangles?\b|\bcuffs?\b|\barmlets?\b|\bkada\b/ },
  { value: "Brooches", pattern: /\bbrooch(?:es)?\b|\blapel pins?\b/ },
  { value: "Rings", pattern: /\brings?\b/ },
  { value: "Necklaces & Pendants", pattern: /\bnecklaces?\b|\bpendants?\b|\bchokers?\b|\blockets?\b|\bmangalsutra\b/ },
  { value: "Gift Sets", pattern: /\bhampers?\b|\bgifting\b|\bgift (?:sets?|box(?:es)?|combo)\b|\bcorporate set\b|\bessentials set\b/ },
  { value: "Candles", pattern: /\bcandles?\b|\bdiyas?\b|\btealights?\b/ },
  { value: "Bags", pattern: /\bduff(?:el|le)s?\b|\bbackpacks?\b|\bweekenders?\b/ },
  { value: "Tote Bags", pattern: /\btotes?\b/ },
  { value: "Bags", pattern: /\bbags?\b|\bpurses?\b|\bpouch(?:es)?\b|\bwallets?\b|\bclutch(?:es)?\b|\bpotli\b/ },
  { value: "Journals & Notebooks", pattern: /\bjournals?\b|\bnotebooks?\b|\bdiar(?:y|ies)\b|\bbahi\b|\bplanners?\b|\bnotepads?\b/ },
  { value: "Toys & Games", pattern: /\bpuzzles?\b|\bgames?\b|\btoys?\b|\btic tac toe\b|\bskittles\b|\bjigsaw\b|\btangram\b|\bbrain teasers?\b|\bplaying cards?\b|\bchess\b|\bludo\b|\bcarrom\b|\bdominoes\b/ },
  { value: "Personal Care", pattern: /(?<!honey )\bcombs?\b|\bhair ?brush(?:es)?\b|\btoothbrush(?:es)?\b|\btongue cleaners?\b|\brazors?\b|\bcotton swabs?\b|\bloofah\b|\bscrubbers?\b|\bsoaps?\b|\btowels?\b|\bskin ?care\b|\bself-care\b/ },
  { value: "Kitchen & Dining", pattern: /\bmugs?\b|\bbottles?\b|\btumblers?\b|\btrays?\b|\bcoasters?\b|\bcutlery\b|\bjuicers?\b|\bspice box\b|\bsippers?\b|\bplatters?\b|\b(?:feeding|dinner|serving|snack) plates?\b|\bplacemats?\b|\b(?:dining|table) mats?\b|\bbowls?\b|\bspoons?\b|\bstraws?\b|\blunch ?box\b|\b(?:wine|shot|drinking|beer) glass(?:es)?\b/ },
  { value: "Desk Accessories", pattern: /\bpens?\b|\bpencils?\b|\bcalendars?\b|\bmouse ?pads?\b|\bstaplers?\b|\b(?:pen|mobile|phone|laptop|speaker) ?stands?\b|\bdesk organi[sz]ers?\b|\bbook ?marks?\b/ },
  { value: "Accessories", pattern: /\bluggage tags?\b|\bscar(?:f|ves)\b|\bhair (?:clips?|pins?|bands?)\b|\bscrunchies?\b|\bbelts?\b/ },
  { value: "Home Decor", pattern: /\bwall hangings?\b|\bhangings?\b|\bdecor\b|\bpots?\b|\bplanters?\b|\bclocks?\b|\bbaskets?\b|\bashtrays?\b|\bmagnets?\b|\bdoor tags?\b|\bvases?\b|\bfigurines?\b|\bstatues?\b|\bshowpieces?\b|\bphoto frames?\b|\blanterns?\b|\bcushions?\b(?! (?:cut|shaped?))|\btissue box(?:es)?\b|\bpegs?\b|\bchairs?\b|\btables?\b|\bstools?\b|\bhoney ?combs?\b|\bfans?\b/ },
];

/**
 * Words that only hint at a type: a bag can have a chain strap, a bracelet can
 * carry a charm. Used on a title only when nothing stronger was found.
 */
const CHARM_RULE = /\bcharms?\b|\bbeads?\b|\bstrands?\b|\bconnectors?\b/;
const WEAK_TYPE_RULES: Rule[] = [
  { value: "Necklaces & Pendants", pattern: /\bchains?\b/ },
  { value: "Charms & Beads", pattern: CHARM_RULE },
];
const ALL_TYPE_RULES: Rule[] = [...STRONG_TYPE_RULES, ...WEAK_TYPE_RULES];

/**
 * The part of a title that names the product itself: everything before the
 * first "with", "for", "in" or "by", or a separator such as "|", " - ", "(" or ",".
 * "Underarm Bag With Star Pendant" is a bag; "Opal Pendant in 925 Silver | Gifting"
 * is a pendant, not a gift set.
 */
const QUALIFIER = /\s+[|:\-\u2010-\u2015]+\s+|[|([,;\uFFFD]|\s+(?:with|w\/|for|in|by)\s+/i;

function headOf(title: string): string {
  // An aside in brackets is not the name: "Greek Key (Meander) Gold Cuff Bracelet".
  const plain = title.replace(/\([^()]*\)/g, " ");
  // The first part with at least two words: a lone first word is a brand ("OMID, Kids Jewelry Set").
  for (const part of plain.split(QUALIFIER)) {
    if (part && part.trim().split(/\s+/).length >= 2) return part;
  }
  return title;
}

/**
 * Raw product types that the title rules cannot place (the title has no type
 * word, e.g. "Moon Line Gold Band" filed under Bracelets). Lower-cased.
 */
const RAW_TYPE_MAP: Record<string, string> = {
  accesssories: "Accessories",
  accessories: "Accessories",
  gift: "Gift Sets",
  gifting: "Gift Sets",
  "home decor": "Home Decor",
  kitchen: "Kitchen & Dining",
  "personal care": "Personal Care",
  "skin care": "Personal Care",
  stationery: "Desk Accessories",
  cork: "Home Decor",
  jewellery: OTHER,
  jewelry: OTHER,
  "jewelry - men's": OTHER,
};

const MATERIAL_RULES: Rule[] = [
  { value: "Sterling Silver", pattern: /\b925\b|\bsterling\b/ },
  { value: "Rose Gold Plated", pattern: /\brose[- ]gold\b/ },
  { value: "Gold Plated", pattern: /\bgold[- ](?:plated|plating|vermeil|electroplated|finish|filled)\b|\b(?:14|18|22|24) ?k(?:t|arat)?\b(?: gold)?|\bvermeil\b|\bgold electroplated\b/ },
  { value: "Silver Plated", pattern: /\bsilver[- ](?:plated|plating|finish)\b|\brhodium\b/ },
  { value: "Gold Tone", pattern: /\bgold(?:en)?(?:[- ]tone)?\b/ },
  { value: "Silver Tone", pattern: /\bsilver(?:[- ]tone)?\b/ },
  { value: "Brass", pattern: /\bbrass\b/ },
  { value: "Copper", pattern: /\bcopper\b/ },
  { value: "Stainless Steel", pattern: /\bstainless\b|\b316l?\b|\bsteel\b/ },
  { value: "Alloy", pattern: /\balloy\b/ },
  { value: "Mother of Pearl", pattern: /\bmother[- ]of[- ]pearl\b/ },
  { value: "Pearl", pattern: /\bpearls?\b/ },
  { value: "Shell", pattern: /\b(?:sea ?)?shells?\b|\babalone\b|\bcowrie\b/ },
  { value: "Bamboo", pattern: /\bbamboo\b/ },
  { value: "Cork", pattern: /\bcork\b/ },
  { value: "Coconut Shell", pattern: /\bcoconut\b/ },
  { value: "Wood", pattern: /\bwood(?:en)?\b|\bneem\b|\bteak\b|\bsheesham\b/ },
  { value: "Vegan Leather", pattern: /\bvegan leather\b|\bfaux leather\b/ },
  { value: "Leather", pattern: /\bleather\b/ },
  { value: "Canvas", pattern: /\bcanvas\b|\bpolycanvas\b/ },
  { value: "Cotton", pattern: /\bcotton\b|\bcorduroy\b/ },
  { value: "Jute", pattern: /\bjute\b/ },
  { value: "Synthetic Fabric", pattern: /\bnon[- ]woven\b|\bpolyester\b|\bnylon\b|\brpet\b|\bpolypropylene\b/ },
  { value: "Paper", pattern: /\bpaper\b|\bpapier\b/ },
  { value: "Soy Wax", pattern: /\bsoy\b/ },
  { value: "Wax", pattern: /\bwax\b/ },
  { value: "Glass", pattern: /\bglass\b/ },
  { value: "Ceramic", pattern: /\bceramic\b|\bterracotta\b/ },
  { value: "Resin", pattern: /\bresin\b/ },
  { value: "Enamel", pattern: /\benamel\b|\bmeenakari\b/ },
  { value: "Acrylic", pattern: /\bacrylic\b/ },
];

/** A more specific material makes the general one redundant. */
const MATERIAL_SUPERSEDES: [string, string[]][] = [
  ["Sterling Silver", ["Silver Tone", "Silver Plated"]],
  ["Silver Plated", ["Silver Tone"]],
  ["Rose Gold Plated", ["Gold Tone", "Gold Plated"]],
  ["Gold Plated", ["Gold Tone"]],
  ["Mother of Pearl", ["Pearl", "Shell"]],
  ["Coconut Shell", ["Shell"]],
  ["Vegan Leather", ["Leather"]],
  ["Soy Wax", ["Wax"]],
];

const STONE_RULES: Rule[] = [
  ["Turquoise", /\bturquoise\b|\bmo[hj]ave\b/],
  ["Moonstone", /\bmoonstone\b/],
  ["Rose Quartz", /\brose quartz\b|\bpink quartz\b/],
  ["Amethyst", /\bamethyst\b/],
  ["Emerald", /\bem[ea]rald\b/],
  ["Opal", /\bopal\b/],
  ["Coral", /\bcoral\b/],
  ["Tiger Eye", /\btiger'?s? eye\b/],
  ["Malachite", /\bmalachite\b/],
  ["Pyrite", /\bpyrite\b/],
  ["Labradorite", /\blabradorite\b/],
  ["Citrine", /\bcitrine\b/],
  ["Ruby", /\bruby\b/],
  ["Sapphire", /\bsapphire\b/],
  ["Agate", /\bagate\b/],
  ["Onyx", /\bon[yi]x\b|\boynx\b/],
  ["Garnet", /\bgarnet\b/],
  ["Peridot", /\bperidot\b/],
  ["Aquamarine", /\baquamarine\b/],
  ["Carnelian", /\bcarnelian\b/],
  ["Lapis Lazuli", /\blapis\b/],
  ["Jasper", /\bjasper\b/],
  ["Tourmaline", /\btourmaline\b/],
  ["Aventurine", /\baventurine\b/],
  ["Topaz", /\btopaz\b/],
  ["Chalcedony", /\bchalcedony\b/],
  ["Marcasite", /\bmarcasite\b/],
  ["Iolite", /\biolite\b/],
  ["Amber", /\bamber\b/],
  ["Sandstone", /\bsandstone\b|\bgoldstone\b/],
  ["Tanzanite", /\btanzanite\b/],
  ["Kyanite", /\bkyanite\b/],
  ["Larimar", /\blarimar\b/],
  ["Sodalite", /\bsodalite\b/],
  ["Prehnite", /\bprehnite\b/],
  ["Apatite", /\bapatite\b/],
  ["Rhodochrosite", /\brhodochrosite\b|\brhodonite\b/],
  ["Kunzite", /\bkunzite\b/],
  ["Hessonite", /\bhessonite\b|\bgomed\b/],
  ["Unakite", /\bunakite\b/],
  ["Obsidian", /\bobsidian\b/],
  ["Hematite", /\bhematite\b/],
  ["Howlite", /\bhowlite\b/],
  ["Amazonite", /\bamazonite\b/],
  ["Fluorite", /\bfluorite\b/],
  ["Sunstone", /\bsunstone\b/],
  ["Jade", /\bjade\b/],
  ["Chrysoprase", /\bchrysoprase\b/],
  ["Morganite", /\bmorganite\b/],
  ["Spinel", /\bspinel\b/],
  ["Alexandrite", /\balexandrite\b/],
  ["Druzy", /\bdruzy\b/],
  ["Diamond", /(?<!american )\bdiamonds?\b(?![- ](?:cut|shaped?|pattern|design))/], // an "American diamond" is cubic zirconia
  ["Quartz", /\bquartz\b/],
  ["Cubic Zirconia", /\bcz\b|\bcubic zirconia\b|\bzircon\b|\bad stone\b|\bamerican diamonds?\b/],
  ["Moissanite", /\bmoissanite\b/],
  ["Crystal", /\bcrystals?\b|\bswarovski\b|\brhinestones?\b/],
  ["Gemstone", /\bgemstones?\b|\bbirthstones?\b|\bstones?\b/],
].map(([value, pattern]) => ({ value: value as string, pattern: pattern as RegExp }));

const STYLE_RULES: Rule[] = [
  { value: "Minimalist", pattern: /\bminimal(?:ist)?\b|\bdainty\b|\bsimple\b/ },
  { value: "Statement", pattern: /\bstatement\b|\bchunky\b|\bbold\b|\boversized\b/ },
  { value: "Boho", pattern: /\bboho\b|\bbohemian\b/ },
  { value: "Vintage", pattern: /\bvintage\b|\bantique\b|\bretro\b|\boxidi[sz]ed\b/ },
  { value: "Gothic", pattern: /\bgothic\b|\bedgy\b|\bspikes?\b|\bskull\b/ },
  { value: "Korean", pattern: /\bkorean\w*\b/ },
  { value: "Traditional", pattern: /\btraditional\b|\bethnic\b|\bkundan\b|\btemple\b|\bjhumk[ai]s?\b|\bmeenakari\b/ },
  { value: "Floral", pattern: /\bfloral\b|\bflowers?\b|\bblossom\b|\bbloom\b|\bleaf\b|\bleaves\b|\bbotanical\b|\brose\b(?![- ](?:gold|quartz))|\blotus\b|\bpeony\b|\bdaisy\b|\bsunflower\b|\bclover\b/ },
  { value: "Geometric", pattern: /\bgeometric\b|\bhexagon(?:al)?\b|\btriangle\b|\brectang(?:le|ular)\b|\bchevron\b/ },
  { value: "Celestial", pattern: /\bcelestial\b|\bmoon\b|\bstars?\b|\bsun(?:burst)?\b|\bcrescent\b|\blunar\b|\bsolar\b/ },
  { value: "Hearts", pattern: /\bhearts?\b|\bsweetheart\b/ },
  { value: "Spiritual", pattern: /\bevil eye\b|\bchakras?\b|\bzodiac\b|\bastrolog\w*\b|\bhamsa\b|\bom\b|\bbuddha\b|\bprotection\b|\btree of life\b|(?<!criss[- ])\bcross\b(?![- ]?body)|\bceltic\b|\bpentagram\b|\byin[- ]yang\b/ },
  { value: "Animals", pattern: /\bbutterfl(?:y|ies)\b|\bdragonfl(?:y|ies)\b|\bstarfish\b|\bbees?\b|\bbirds?\b|\bfeathers?\b|\bbunn(?:y|ies)\b|\bteddy\b|\bcats?\b(?!'?s? eye)|\bowls?\b|\belephants?\b|\bpeacocks?\b|\bdragons?\b|\bswans?\b|\bturtles?\b|\bdolphins?\b|\beagles?\b|\bpandas?\b|\breindeers?\b/ },
  { value: "Festive", pattern: /\bfestive\b|\bchristmas\b|\bsanta\b|\bvalentine'?s?\b|\bhalloween\b|\bdiwali\b|\brakhi\b/ },
  { value: "Handmade", pattern: /\bhand[- ]?(?:made|crafted|painted)\b|\bartisan\b/ },
  { value: "Eco-Friendly", pattern: /\beco[- ]?friendly\b|\bsustainable\b|\brecycled\b|\bupcycled\b|\borganic\b|\bbiodegradable\b|\bplantable\b|\bplastic[- ]free\b|\breusable\b/ },
  { value: "Customisable", pattern: /\bpersonali[sz]ed\b|\bcustom(?:i[sz]ed|i[sz]able)?\b|\bbrand(?:ed|able|ing)\b|\bpromotional\b/ },
];

const clean = (text: string | null | undefined): string =>
  (text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents, so an accented "decor" still matches
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-") // typographic dashes
    .replace(/[^a-z0-9&'/+\- ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function firstMatch(rules: Rule[], text: string): string | null {
  if (!text) return null;
  for (const rule of rules) if (rule.pattern.test(text)) return rule.value;
  return null;
}

function allMatches(rules: Rule[], text: string): string[] {
  if (!text) return [];
  return rules.filter((rule) => rule.pattern.test(text)).map((rule) => rule.value);
}

/** Category names as people type them in a search box or see them on a collection. */
const CATEGORY_WORDS: [string, RegExp][] = [
  ["Jewellery", JEWELLERY_HINT],
  ["Home & Living", /\bhome(?: (?:and|&))? living\b|\bhome ?ware\b|\bhomeware\b/],
  ["Stationery", /\bstationer?y\b/],
  ["Bags", /\bbags?\b/],
  ["Gifts", /\bgifts?\b|\bgifting\b/],
  ["Toys & Games", /\btoys?\b|\bgames?\b/],
  ["Personal Care", /\bpersonal care\b|\bself[- ]care\b/],
  ["Accessories", /\baccessor(?:y|ies)\b/],
];

export type TextReading = { type: string | null; category: string | null; materials: string[]; stones: string[]; styles: string[] };

/**
 * Reads text that is not a product title: a search query, a filter value, the
 * name of a collection. Returns whatever the rules recognise in it, so that
 * "silver earrings" can count towards Earrings and silver.
 */
export function describeText(text: string | null | undefined): TextReading {
  const t = clean(text);
  if (!t) return { type: null, category: null, materials: [], stones: [], styles: [] };

  const type = firstMatch(ALL_TYPE_RULES, t);
  const category = type ? CATEGORY_OF[type] : (CATEGORY_WORDS.find(([, pattern]) => pattern.test(t))?.[0] ?? null);

  let materials = allMatches(MATERIAL_RULES, t);
  for (const [specific, general] of MATERIAL_SUPERSEDES) {
    if (materials.includes(specific)) materials = materials.filter((m) => !general.includes(m));
  }
  let stones = allMatches(STONE_RULES, t);
  if (stones.length > 1) stones = stones.filter((s) => s !== "Gemstone");
  if (stones.includes("Rose Quartz")) stones = stones.filter((s) => s !== "Quartz");

  return { type, category, materials, stones, styles: allMatches(STYLE_RULES, t) };
}

/**
 * The single best type for a product, and which field decided it.
 *
 * Checked against the full live catalogue (8,635 products, December 2026):
 * the name at the head of the title is right far more often than Shopify's
 * product type, which in turn is more reliable than words further along the
 * title ("... with Star Pendant", "... for Bracelet").
 */
export function classifyType(product: RawProduct): { type: string; source: AttributeSource } {
  const title = clean(product.title);
  const head = clean(headOf(product.title ?? ""));
  const rawType = clean(product.productType);
  const tags = clean((product.tags ?? []).join(" "));

  // 1. Sets. A tag or product type that says "jewellery set" is trusted over a
  //    title that names only the main piece; so is set wording anywhere in the title.
  if (/\bjewel(?:le)?ry sets?\b/.test(rawType)) return { type: "Jewellery Sets", source: "type" };
  if (/\bjewel(?:le)?ry sets?\b/.test(tags)) return { type: "Jewellery Sets", source: "tags" };
  if (JEWELLERY_SET_RULE.test(title)) return { type: "Jewellery Sets", source: "title" };

  const fromHead = firstMatch(STRONG_TYPE_RULES, head);
  const fromRawType = firstMatch(ALL_TYPE_RULES, rawType) ?? RAW_TYPE_MAP[rawType] ?? null;
  const jewellery = (type: string | null) => type !== null && CATEGORY_OF[type] === "Jewellery";

  // 2. A stand for bangles is not a bangle, unless the seller files it as jewellery.
  if (HOLDER_RULE.test(title) && !jewellery(fromRawType)) return { type: "Home Decor", source: "title" };

  // 3. Gift sets: set wording anywhere in the title, or the seller's "Gifting"
  //    type backed by the title. Never for a title that leads with a piece of jewellery.
  if (!jewellery(fromHead)) {
    if (GIFT_SET_RULE.test(title)) return { type: "Gift Sets", source: "title" };
    if (fromRawType === "Gift Sets" && /\bgift(?:s|ing)?\b/.test(title)) return { type: "Gift Sets", source: "type" };
    // "Tumbler, Tree Candle and Speaker Stand - Festive Gifting" is a hamper;
    // "Feeding Plate with Fork & Spoon - Festive Gifting" is one product.
    if (FESTIVE_GIFTING.test(title)) {
      const kinds = allMatches(STRONG_TYPE_RULES, title.split(FESTIVE_GIFTING)[0]).filter((kind) => kind !== "Gift Sets");
      if (new Set(kinds).size >= 2) return { type: "Gift Sets", source: "title" };
    }
  }

  // 4. The head of the title, then Shopify's product type, then the rest of the title.
  //    A seller who files a product as a bangle is not overruled by a stray word
  //    such as "cushion" (a gemstone cut) at the head of the title.
  if (fromHead && !(jewellery(fromRawType) && !jewellery(fromHead))) return { type: fromHead, source: "title" };
  //    A head that names a charm or a bead is one, even when filed with pendants.
  const pendantLike = fromRawType === null || fromRawType === OTHER || fromRawType === "Necklaces & Pendants" || fromRawType === "Charms & Beads";
  if (!fromHead && pendantLike && CHARM_RULE.test(head)) return { type: "Charms & Beads", source: "title" };
  if (fromRawType && fromRawType !== OTHER) return { type: fromRawType, source: "type" };

  const fromTitle = firstMatch(STRONG_TYPE_RULES, title) ?? firstMatch(WEAK_TYPE_RULES, title);
  if (fromTitle) return { type: fromTitle, source: "title" };

  const fromTags = firstMatch(ALL_TYPE_RULES, tags);
  if (fromTags) return { type: fromTags, source: "tags" };

  const fromCollections = firstMatch(ALL_TYPE_RULES, clean((product.collections ?? []).join(" ")));
  if (fromCollections) return { type: fromCollections, source: "collection" };

  return { type: OTHER, source: "default" };
}

function withSource(
  dimension: Dimension,
  rules: Rule[],
  fields: [AttributeSource, string][],
  limit: number,
): Attribute[] {
  const found = new Map<string, AttributeSource>();
  for (const [source, text] of fields) {
    for (const value of allMatches(rules, text)) if (!found.has(value)) found.set(value, source);
  }
  return [...found].slice(0, limit).map(([value, source]) => ({ dimension, value, source }));
}

/** Every clean attribute of one product. Always includes exactly one category and one type. */
export function normalise(product: RawProduct): Attribute[] {
  const { type, source } = classifyType(product);
  let category = CATEGORY_OF[type] ?? OTHER;
  let categorySource = source;
  // "Elegant Red Tulip", filed under "Jewelry": the kind of piece is unknown,
  // but it can still be recommended alongside other jewellery.
  if (category === OTHER) {
    if (JEWELLERY_HINT.test(clean(product.productType))) [category, categorySource] = ["Jewellery", "type"];
    else if (JEWELLERY_HINT.test(clean((product.tags ?? []).join(" ")))) [category, categorySource] = ["Jewellery", "tags"];
  }

  const metafieldText = clean(Object.values(product.metafields ?? {}).flat().join(" "));
  const fields: [AttributeSource, string][] = [
    ["title", clean(product.title)],
    ["metafield", metafieldText],
    ["tags", clean((product.tags ?? []).join(" "))],
    ["type", clean(product.productType)],
  ];
  // Descriptions are long and chatty: read only for material, where sellers state it plainly.
  const materialFields: [AttributeSource, string][] = [...fields, ["description", clean(product.description).slice(0, 400)]];

  // Every match first: the limit of six is applied after the general values have given way to the specific ones.
  let materials = withSource("material", MATERIAL_RULES, materialFields, MATERIAL_RULES.length);
  const present = new Set(materials.map((m) => m.value));
  for (const [specific, general] of MATERIAL_SUPERSEDES) {
    if (present.has(specific)) materials = materials.filter((m) => !general.includes(m.value));
  }
  // Outside jewellery, "gold" and "silver" describe a colour, not what the product is made of.
  if (category !== "Jewellery") materials = materials.filter((m) => m.value !== "Gold Tone" && m.value !== "Silver Tone");
  // A candle is made of wax even when the title does not say so.
  if (type === "Candles" && !materials.some((m) => m.value === "Wax" || m.value === "Soy Wax")) {
    materials.push({ dimension: "material", value: "Wax", source: "type" });
  }
  materials = materials.slice(0, 6);

  let stones = category === "Jewellery" ? withSource("stone", STONE_RULES, fields, 5) : [];
  if (stones.length > 1) stones = stones.filter((s) => s.value !== "Gemstone"); // a named stone beats the generic word
  if (stones.some((s) => s.value === "Rose Quartz")) stones = stones.filter((s) => s.value !== "Quartz");

  const styles = withSource("style", STYLE_RULES, fields, 5);

  return [
    { dimension: "category", value: category, source: categorySource },
    { dimension: "type", value: type, source },
    ...materials,
    ...stones,
    ...styles,
  ];
}

/** Convenience for tests and the admin page: attributes grouped by dimension. */
export function summarise(attributes: Attribute[]): Record<Dimension, string[]> {
  const out: Record<Dimension, string[]> = { category: [], type: [], material: [], stone: [], style: [] };
  for (const a of attributes) out[a.dimension].push(a.value);
  return out;
}
