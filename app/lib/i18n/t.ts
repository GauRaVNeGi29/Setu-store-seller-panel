/**
 * The Vendor Panel's written text.
 *
 * Every label, heading, button, hint and message of the panel goes through
 * tr("Built-in text"). The Setu Store team can write its own wording for any
 * of them on the Language / Translations page of the app; where it has not,
 * the built-in text is shown. So the built-in text is both the default and
 * the identity of a text: change it here and the team's wording for the old
 * text no longer applies.
 *
 *   tr("Save")                                  a fixed text
 *   tr("Page {page} of {pages}", { page, pages })   a text with values in it
 *   tm("Active")                                marks a text kept in a constant;
 *                                               show it with tr(CONSTANT)
 *
 * Rules:
 * - Call tr() when a page is drawn or a request is handled, never while a
 *   file loads: the team's wording is not known yet at that point. Constants
 *   at the top of a file use a getter (get label() { return tr("…"); }) or
 *   tm() with tr() where the text is shown.
 * - The first argument is always a plain string written out in full, so the
 *   list of texts (app/lib/i18n/catalog.json) can be built by reading the code.
 * - Only fixed wording belongs here. Product names, seller names, order data
 *   and anything else that is stored are never passed through tr().
 */

export type TextValues = Record<string, string | number | null | undefined>;

let own: Record<string, string> = {};

/** The team's own wording, by built-in text. Set once per page load in the browser, and kept fresh on the server. */
export function setTexts(texts: Record<string, string> | null | undefined): void {
  own = texts ?? {};
}

export const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** Puts the values into a text: "Page {page} of {pages}". A name with no value is left as written. */
export function fill(text: string, values?: TextValues): string {
  if (!values) return text;
  return text.replace(PLACEHOLDER, (whole, name: string) => (values[name] == null ? whole : String(values[name])));
}

/** The text to show: the team's wording if it wrote one, otherwise the built-in text. */
export function tr(text: string, values?: TextValues): string {
  const mine = own[text];
  return fill(typeof mine === "string" && mine ? mine : text, values);
}

/** Marks a text that is kept in a constant and shown later with tr(). Returns it unchanged. */
export const tm = <T extends string>(text: T): T => text;
