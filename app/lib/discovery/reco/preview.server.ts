/**
 * What the team's Visitors pages show: a visitor's profile and the lists the
 * engine would give them, as plain JSON. Nothing here is logged or changes anything.
 */
import type { PrismaClient } from "@prisma/client";
import { getCatalogue } from "./catalogue.server";
import { FIRST_VISIT_HEADING, MAX_FIRST_VISIT_PICKS, MAX_HEADING_LENGTH, SELLER_SPREAD } from "./config";
import { getFirstVisit } from "./first-visit.server";
import { DIMENSIONS, topValues, type Dim } from "./profile";
import { DEFAULT_SECTIONS, NAME, sellerLimit, sellerSpread, withoutName, type Section } from "./rank";
import { recommendFor } from "./recommend.server";

export type PreviewSection = Section & { spread: { sellers: [string, number][]; mostInFirstSlots: number; most: number; limit: number | null } };

function withSpread(sections: Section[]): PreviewSection[] {
  return sections.map((section) => {
    const spread = sellerSpread(section.items);
    return {
      ...section,
      spread: {
        sellers: Object.entries(spread.sellers).sort((a, b) => b[1] - a[1]),
        mostInFirstSlots: spread.mostInFirstSlots,
        most: spread.most,
        // Null: no limit per seller (seller spreading is off).
        limit: SELLER_SPREAD ? sellerLimit() : null,
      },
    };
  });
}

/** The home page as someone with no history sees it. */
export async function newVisitorPreview(db: PrismaClient, shop: string): Promise<PreviewSection[]> {
  const answer = await recommendFor(db, { shop, placement: "home", log: "off" });
  return withSpread(answer.sections);
}

// --- The First-time visitors page --------------------------------------------

export type Pick = {
  id: string;
  title: string;
  vendor: string;
  /** "ok": shown. "unavailable": sold out, draft or unpublished, skipped until it is back. "missing": not in our copy of the catalogue. */
  state: "ok" | "unavailable" | "missing";
};

export type FirstVisitPage = {
  heading: string;
  defaultHeading: string;
  fill: boolean;
  picks: Pick[];
  maxPicks: number;
  maxHeading: number;
  /** The home page's main row as a first-time visitor gets it right now. */
  preview: PreviewSection[];
};

export async function firstVisitPage(db: PrismaClient, shop: string): Promise<FirstVisitPage> {
  const [set, index, preview] = await Promise.all([getFirstVisit(db, shop), getCatalogue(db, shop), newVisitorPreview(db, shop)]);
  return {
    heading: set?.heading ?? "",
    defaultHeading: FIRST_VISIT_HEADING,
    fill: set?.fill ?? true,
    picks: (set?.productIds ?? []).map((id) => {
      const p = index.byId.get(id);
      return p ? { id, title: p.title, vendor: p.vendor, state: p.available ? "ok" : "unavailable" } : { id, title: `Product ${id}`, vendor: "", state: "missing" };
    }),
    maxPicks: MAX_FIRST_VISIT_PICKS,
    maxHeading: MAX_HEADING_LENGTH,
    preview: preview.filter((section) => section.key === "for_you"),
  };
}

// --- The Logged-in customers page ---------------------------------------------

export type LoggedInPage = {
  heading: string;
  maxHeading: number;
  nameMark: string;
  /** The saved heading as a customer called Priya, and as one whose name is not known, would read it. */
  example: { named: string; unnamed: string } | null;
};

export async function loggedInPage(db: PrismaClient, shop: string): Promise<LoggedInPage> {
  const heading = (await getFirstVisit(db, shop))?.loggedInHeading ?? "";
  return {
    heading,
    maxHeading: MAX_HEADING_LENGTH,
    nameMark: NAME,
    example: heading ? { named: heading.split(NAME).join("Priya"), unnamed: withoutName(heading) } : null,
  };
}

export type VisitorList = { id: string; firstSeenAt: string; lastSeenAt: string; events: number; isBot: boolean; loggedIn: boolean }[];

export async function recentVisitors(db: PrismaClient, shop: string, take = 30): Promise<VisitorList> {
  const visitors = await db.visitor.findMany({ where: { shop }, orderBy: { lastSeenAt: "desc" }, take });
  return visitors.map((v) => ({
    id: v.id,
    firstSeenAt: v.firstSeenAt.toISOString(),
    lastSeenAt: v.lastSeenAt.toISOString(),
    events: v.eventCount,
    isBot: v.isBot,
    loggedIn: v.customerId !== null,
  }));
}

const EVENT_LABEL: Record<string, string> = {
  page_viewed: "Opened a page",
  product_viewed: "Viewed a product",
  collection_viewed: "Viewed a collection",
  search_submitted: "Searched",
  cart_viewed: "Opened the cart",
  product_added_to_cart: "Added to cart",
  product_removed_from_cart: "Removed from cart",
  checkout_started: "Started checkout",
  checkout_completed: "Placed an order",
  "setu:search_update": "Typed or filtered a search",
  "setu:collection_update": "Filtered a collection",
  "setu:variant_selected": "Chose a variant",
  "setu:product_clicked": "Clicked a product",
  "setu:nav_clicked": "Clicked the menu",
  "setu:rec_impression": "Saw recommendations",
  "setu:rec_clicked": "Clicked a recommendation",
};

export type VisitorPreview = {
  visitor: { id: string; firstSeenAt: string; lastSeenAt: string; events: number; isBot: boolean; loggedIn: boolean };
  knowledge: { points: number; personalShare: number; positives: number; eventsRead: number };
  interests: { dimension: Dim; values: { value: string; score: number }[] }[];
  facts: { viewed: string[]; cart: string[]; purchased: string[]; searches: string[] };
  home: PreviewSection[];
  product: { title: string; sections: PreviewSection[] } | null;
  activity: { at: string; what: string; detail: string }[];
};

export async function visitorPreview(db: PrismaClient, shop: string, visitorId: string): Promise<VisitorPreview | null> {
  const visitor = await db.visitor.findUnique({ where: { shop_id: { shop, id: visitorId } } });
  if (!visitor) return null;

  const [index, home, recent] = await Promise.all([
    getCatalogue(db, shop),
    // The home page's lists, and the row of what they ordered or put in the cart before.
    recommendFor(db, { shop, placement: "home", visitorId, sections: [...DEFAULT_SECTIONS.home, "again"], log: "off" }),
    db.visitorEvent.findMany({ where: { shop, visitorId }, orderBy: { receivedAt: "desc" }, take: 20 }),
  ]);
  const { profile } = home;
  const titleOf = (id: string) => index.byId.get(id)?.title ?? `Product ${id}`;

  // The same visitor on the page of the product they looked at last.
  const lastViewed = profile.viewed[0];
  const onProduct = lastViewed ? await recommendFor(db, { shop, placement: "product", visitorId, productId: lastViewed, log: "off" }) : null;

  return {
    visitor: {
      id: visitor.id,
      firstSeenAt: visitor.firstSeenAt.toISOString(),
      lastSeenAt: visitor.lastSeenAt.toISOString(),
      events: visitor.eventCount,
      isBot: visitor.isBot,
      loggedIn: visitor.customerId !== null,
    },
    knowledge: {
      points: Math.round(profile.n * 10) / 10,
      personalShare: Math.round(profile.share * 100),
      positives: profile.positives,
      eventsRead: profile.events,
    },
    interests: DIMENSIONS.map((dimension) => ({ dimension, values: topValues(profile, dimension, 6) })).filter((row) => row.values.length > 0),
    facts: {
      viewed: profile.viewed.slice(0, 8).map(titleOf),
      cart: profile.cart.map(titleOf),
      purchased: profile.purchased.map(titleOf),
      searches: profile.searches.slice(0, 5),
    },
    home: withSpread(home.sections),
    product: onProduct && lastViewed ? { title: titleOf(lastViewed), sections: withSpread(onProduct.sections) } : null,
    activity: recent.map((event) => ({
      at: event.receivedAt.toISOString(),
      what: EVENT_LABEL[event.name] ?? event.name,
      detail: event.productId ? titleOf(String(event.productId)) : (event.query ?? event.seller ?? event.path),
    })),
  };
}
