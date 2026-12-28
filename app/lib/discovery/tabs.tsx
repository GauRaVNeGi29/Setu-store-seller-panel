import { Tabs } from "../admin/ui";

/** The tabs of the Recommendations pages, the same on each of them. */
const TABS = [
  { id: "tracking", label: "Tracking", to: "/app/recommendations" },
  { id: "visitors", label: "Visitors", to: "/app/recommendations/visitors" },
  { id: "first-visit", label: "First-time visitors", to: "/app/recommendations/first-visit" },
  { id: "logged-in", label: "Logged-in customers", to: "/app/recommendations/logged-in" },
  { id: "catalogue", label: "Catalogue", to: "/app/recommendations/catalogue" },
];

export const RecoTabs = ({ current }: { current: "tracking" | "visitors" | "first-visit" | "logged-in" | "catalogue" }) => (
  <Tabs label="Recommendations" tabs={TABS} current={current} />
);
