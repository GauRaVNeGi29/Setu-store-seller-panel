/** Small line icons for the vendor portal (1.6px stroke, 24px grid). Decorative unless labelled. */
type P = { title?: string };
const base = (title?: string) => ({
  viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const,
  "aria-hidden": title ? undefined : true, role: title ? "img" : undefined,
});

export const IconOrders = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M5 4h14v16l-3-2-2 2-2-2-2 2-2-2-3 2z" /><path d="M9 9h6M9 13h6" /></svg>
);
export const IconBox = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z" /><path d="m3.5 7.5 8.5 4.5 8.5-4.5M12 12v9" /></svg>
);
export const IconStore = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M4 9.5V20h16V9.5" /><path d="M3 9.5 5 4h14l2 5.5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z" /><path d="M10 20v-5h4v5" /></svg>
);
export const IconHome = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<rect x="4" y="4" width="7" height="8" rx="1.5" /><rect x="13" y="4" width="7" height="5" rx="1.5" /><rect x="4" y="14" width="7" height="6" rx="1.5" /><rect x="13" y="11" width="7" height="9" rx="1.5" /></svg>
);
export const IconRupee = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M7 5h10M7 9.5h10" /><path d="M10 5c3.2 0 5 1.6 5 4.3 0 2.7-2 4.2-5 4.2H7l7.5 6.5" /></svg>
);
export const IconTeam = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<circle cx="9" cy="8" r="3.2" /><path d="M3 19.5c.6-3.4 3-5.2 6-5.2s5.4 1.8 6 5.2" /><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.6c1.7.7 2.9 2.3 3.3 4.9" /></svg>
);
export const IconStar = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" /></svg>
);
export const IconOut = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M14 5h5v14h-5" /><path d="M10 8 6 12l4 4M6 12h10" /></svg>
);
export const IconColumns = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<rect x="4" y="5" width="16" height="14" rx="2" /><path d="M9.5 5v14M14.5 5v14" /></svg>
);
export const IconChevron = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M6 15l6-6 6 6" /></svg>
);
export const IconMore = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" /></svg>
);
export const IconMenu = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M4 7h16M4 12h16M4 17h16" /></svg>
);
export const IconClose = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M6 6l12 12M18 6 6 18" /></svg>
);
export const IconBack = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M15 6l-6 6 6 6" /></svg>
);
export const IconPrint = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M7 9V3h10v6" /><rect x="3" y="9" width="18" height="8" rx="2" /><path d="M7 14h10v7H7z" /></svg>
);
export const IconCheck = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.5 2.5L16 9.5" /></svg>
);

/** A single bridge arch – the Hindi word setu means "bridge". Used once, large and faint, on the sign-in panel. */
export const BridgeArch = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 600 220" fill="none" stroke="currentColor" strokeWidth="10" aria-hidden="true">
    <path d="M0 200 Q300 -40 600 200" />
    <path d="M0 200h600" />
    {[60, 120, 180, 240, 300, 360, 420, 480, 540].map((x) => {
      const t = x / 600;
      const y = (1 - t) * (1 - t) * 200 + 2 * (1 - t) * t * -40 + t * t * 200;
      return <path key={x} d={`M${x} ${y.toFixed(1)}V200`} strokeWidth="6" />;
    })}
  </svg>
);
export const IconSync = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M4.5 10a7.5 7.5 0 0 1 13.3-3.6L20 9" /><path d="M20 4v5h-5" /><path d="M19.5 14a7.5 7.5 0 0 1-13.3 3.6L4 15" /><path d="M4 20v-5h5" /></svg>
);
export const IconExternal = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" /></svg>
);
export const IconTag = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M4 4h7.5l8.5 8.5-7.5 7.5L4 11.5z" /><circle cx="8.5" cy="8.5" r="1.4" /></svg>
);
export const IconInfo = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5M12 7.6v.2" /></svg>
);
export const IconDownload = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5" /><path d="M5 19.5h14" /></svg>
);
export const IconSearch = ({ title }: P) => (
  <svg {...base(title)}>{title && <title>{title}</title>}<circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
);
