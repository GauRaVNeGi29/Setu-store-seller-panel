/**
 * Every number the recommendation engine uses, in one place.
 * They are the ones agreed in the proposal ("Visitor interest profile" and
 * "Recommendation engine"); change them here, not in the code that uses them.
 */

/** A score halves every 7 days without new activity. */
export const HALF_LIFE_DAYS = 7;
/** Events of the visit in progress count double. */
export const SESSION_BOOST = 2;
/** A visit is still "in progress" this long after its last event. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** Older events weigh under 0.3% and are not read. */
export const PROFILE_WINDOW_DAYS = 60;
export const MAX_PROFILE_EVENTS = 400;

/** What each kind of behaviour is worth. */
export const EVENT_WEIGHTS = {
  order: 8,
  checkout: 5,
  cart: 4,
  search: 2,
  filter: 1.5,
  searchClick: 1.5,
  view: 1,
  sellerVisit: 1,
  collection: 0.75,
  repeatView: 0.5,
  variant: 0.5,
  remove: -2,
} as const;
/** A repeat view of the same product counts at most this many times. */
export const MAX_REPEAT_VIEWS = 3;
/** A removal counts at half weight against the product's attributes. */
export const REMOVE_ATTRIBUTE_FACTOR = 0.5;
/** A product taken out of the cart is left out of recommendations this long. */
export const REMOVED_COOLDOWN_DAYS = 7;

/** Personal share of a carousel = n / (n + CONFIDENCE_PRIOR), n being the sum of positive weights. */
export const CONFIDENCE_PRIOR = 5;
/** "Recommended for you" is shown under that name from this many positive interactions. */
export const MIN_POSITIVE_INTERACTIONS = 3;

/** Parts of a product's score for one visitor. They add up to 1. */
export const SCORE_WEIGHTS = {
  categoryType: 0.35,
  materialStyle: 0.2,
  seller: 0.15,
  priceBand: 0.1,
  popularity: 0.1,
  freshness: 0.1,
} as const;

export const CAROUSEL_SIZE = 12;
export const MAX_CAROUSEL_SIZE = 24;
/**
 * The seller rules come before a full list: a list is left short rather than
 * broken. Only a list that would be too short to show at all is topped up.
 */
export const MIN_LIST_SIZE = 4;
/**
 * Spreading the places across sellers. Switched off on 15 Dec 2026 by the
 * owner's decision: a list holds the best products, whoever sells them, even
 * when that means many from one seller.
 *
 * Set to true to bring back all of it together: the two limits below, the
 * sellers taking turns among popular and new products, a seller the visitor
 * has not seen counting as "something different", and the popularity discount
 * for sellers with large catalogues.
 */
export const SELLER_SPREAD: boolean = false;

/** At most 2 products of one seller in the first 8 places … */
export const SELLER_FIRST_SLOTS = 8;
export const SELLER_MAX_IN_FIRST_SLOTS = 2;
/** … and at most 30% of a carousel overall. */
export const SELLER_MAX_SHARE = 0.3;
/** No single type, material, stone or style may fill more than 60% of a personalised carousel. */
export const ATTRIBUTE_MAX_SHARE = 0.6;
/** At least 2 of every 10 places go to categories or sellers the visitor has not touched. */
export const EXPLORATION_SHARE = 0.2;

/** Heading of the main row for a visitor we know too little about, unless the team set its own. */
export const FIRST_VISIT_HEADING = "Popular and new";
/** How many products the team can pick by hand for that row, and how long its heading can be. */
export const MAX_FIRST_VISIT_PICKS = 24;
export const MAX_HEADING_LENGTH = 60;

/** A product counts as new for 30 days. */
export const FRESH_DAYS = 30;
/** Popularity looks at the last 30 days. */
export const POPULARITY_DAYS = 30;
/** Shown this many times in 7 days without a click: left out. */
export const IGNORED_AFTER_IMPRESSIONS = 3;
export const IGNORED_WINDOW_DAYS = 7;

/** How many recently viewed products, and recent searches, recommendations are based on. */
export const SIMILAR_SEEDS = 5;
export const SEARCH_QUERIES = 3;

/** Written to the log with every answer, so results can be compared after a change. */
export const ALGORITHM_VERSION = "v1";

export const DAY_MS = 86_400_000;
