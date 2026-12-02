/**
 * Seller terms are written as plain text with three simple marks, so they can
 * be edited in an ordinary text box and never carry HTML:
 *
 *   # A line starting with # is a section heading
 *   - A line starting with - is a point in a list
 *   Anything else is a paragraph; an empty line ends it.
 *
 * `parseTerms` turns the text into blocks that the portal and the app each
 * draw in their own style.
 */

export const TERMS_TITLE_MAX = 120;
export const TERMS_BODY_MAX = 250000;
/** Shorter than this is a slip, not a set of terms. */
export const TERMS_BODY_MIN = 200;
export const TERMS_DEFAULT_TITLE = "Seller Terms and Conditions";

export type TermsBlock =
  | { kind: "heading"; id: string; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

export function parseTerms(body: string): TermsBlock[] {
  const out: TermsBlock[] = [];
  let para: string[] = [];
  let list: string[] = [];
  let headings = 0;
  const flush = () => {
    if (para.length) out.push({ kind: "paragraph", text: para.join(" ") });
    if (list.length) out.push({ kind: "list", items: list });
    para = [];
    list = [];
  };
  for (const raw of String(body ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const heading = line.match(/^#{1,3}\s*(.+)$/);
    const item = line.match(/^[-*•]\s+(.+)$/);
    if (heading) {
      flush();
      out.push({ kind: "heading", id: `section-${++headings}`, text: heading[1].trim() });
    } else if (item) {
      if (para.length) flush();
      list.push(item[1].trim());
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return out;
}

export const termsHeadings = (blocks: TermsBlock[]) => blocks.filter((b): b is Extract<TermsBlock, { kind: "heading" }> => b.kind === "heading");

/** "1 December 2026", in India's calendar day. */
export const termsDate = (iso: string | Date) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

/**
 * A starting outline for the team to rewrite, offered when the draft is empty.
 * It is not legal advice and says so where it is offered; the parts in square
 * brackets must be filled in.
 */
export const TERMS_STARTER = `# 1. About these terms
These terms are the agreement between Setu Store ("we", "us") and the business that sells through Setu Store ("you", "the seller"). By creating a seller account you accept them on behalf of that business and confirm that you are allowed to do so.

# 2. Your account
- Give accurate details about yourself and your business, and keep them up to date.
- Keep your password to yourself. You are responsible for what is done through your account, including by people you add to your team.
- Tell us at once at [support email] if you think someone else has used your account.

# 3. Your products and listings
- You may list only products that you are legally allowed to sell and that are genuine.
- Descriptions, pictures, prices, pack sizes and minimum order quantities must be accurate.
- You keep the rights to your brand, pictures and text, and allow Setu Store to show them in order to sell your products.

# 4. Orders and shipping
- You see each order that includes your products in the seller panel.
- Pack and hand over each order within the processing time you gave on your brand page.
- Mark an order as shipped only once it has really been handed over, with correct tracking details.
- If you cannot fulfil an order, tell us at once.

# 5. Prices, commission and payment
- Setu Store charges a commission of [rate]% on your sales after discounts and refunds, or the rate shown in your seller panel if a different one has been agreed with you.
- We pay what is due to you [payment schedule, for example every 15 days], after deducting commission and any refunds.
- Taxes on your sales are your responsibility unless the law says otherwise. [GST / TCS wording to be confirmed with your accountant.]

# 6. Returns, refunds and cancellations
- [When a buyer may return or cancel, and who bears the cost.]
- Refunds for damaged, wrong or missing items that are the seller's responsibility are deducted from what is due to you.

# 7. Reviews
Buyers who bought your products may rate and review you. We may hide a review that is abusive, false or unrelated, and we do not remove reviews only because they are negative.

# 8. Conduct
- Do not contact Setu Store buyers to move their orders away from Setu Store.
- Do not misuse buyer details. Use them only to fulfil the order they belong to.
- Do not use the seller panel in a way that harms it or other sellers.

# 9. Pausing or closing an account
We may pause or close a seller account that breaks these terms, after telling you why where we reasonably can. You may close your account by writing to [support email]; orders already placed must still be fulfilled and settled.

# 10. Liability
[Limits of liability and indemnity, to be written with your legal adviser.]

# 11. Changes to these terms
We may update these terms. When we do, we show you the new version in the seller panel and ask you to accept it before you carry on.

# 12. Law and disputes
These terms are governed by the laws of India. Disputes are subject to the courts of [city].

# 13. Contact
Setu Store, [registered business name and address]. Write to us at [support email].
`;
