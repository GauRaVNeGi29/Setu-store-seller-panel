import type { PreviewSection } from "./reco/preview.server";

const cell = { padding: 6, borderBottom: "1px solid #eee", textAlign: "left", verticalAlign: "top" } as const;

const SOURCE: Record<string, string> = {
  personal: "Their interests",
  explore: "Exploration",
  popular: "Popular",
  new: "New",
  similar: "Similar",
  complement: "Goes with",
  seller: "Seller they like",
  search: "Their search",
  curated: "Hand-picked",
  ordered: "Ordered before",
  carted: "Was in their cart",
};
/** Lists that are about one or a few sellers by design: the seller limits do not apply to them. */
const SELLER_LISTS = new Set(["sellers", "more_from_seller"]);

/** The lists the engine would show, with the reason for every product and a check against the seller rules. */
export function RecoSections({ sections, shop }: { sections: PreviewSection[]; shop: string }) {
  if (sections.length === 0) return <s-paragraph>Nothing to show yet: the catalogue copy is empty or nothing qualifies.</s-paragraph>;
  return (
    <>
      {sections.map((section) => (
        <div key={section.key} style={{ marginBottom: 24 }}>
          <s-heading>{section.title}</s-heading>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={cell}>#</th>
                <th style={cell}>Product</th>
                <th style={cell}>Seller</th>
                <th style={cell}>Type</th>
                <th style={cell}>From</th>
                <th style={cell}>Why</th>
              </tr>
            </thead>
            <tbody>
              {section.items.map((item, i) => (
                <tr key={item.id}>
                  <td style={cell}>{i + 1}</td>
                  <td style={cell}>
                    <a href={`https://${shop}/products/${item.handle}`} target="_blank" rel="noreferrer">
                      {item.title}
                    </a>
                  </td>
                  <td style={cell}>{item.vendor}</td>
                  <td style={cell}>{item.type}</td>
                  <td style={cell}>{SOURCE[item.source] ?? item.source}</td>
                  <td style={cell}>{item.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <s-paragraph>
            Sellers: {section.spread.sellers.map(([vendor, count]) => `${vendor} ${count}`).join(", ")}.{" "}
            {section.spread.limit === null
              ? "There is no limit per seller: the best products are shown, whoever sells them."
              : section.items.some((item) => item.source === "curated")
              ? "Hand-picked products are shown as chosen; the seller limits apply to the places filled in automatically."
              : section.toppedUp
              ? "Too few sellers have anything for this list, so the limits were loosened just enough to show four products."
              : SELLER_LISTS.has(section.key)
              ? "This list is about these sellers, so the seller limits do not apply."
              : `Most from one seller: ${section.spread.most} (limit ${section.spread.limit}, which is 30% of a full list); in the first 8 places: ${section.spread.mostInFirstSlots} (limit 2).`}
          </s-paragraph>
        </div>
      ))}
    </>
  );
}
