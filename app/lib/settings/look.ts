/**
 * How the portal's sign-in, registration and password pages look and read.
 * The built-in values are used wherever the team hasn't written its own on
 * the Settings page of the app.
 */

export type Look = {
  brandColor: string;
  portalLabel: string;
  panelHeading: string;
  panelPoints: string[];
  panelFoot: string;
  signInTitle: string;
  signInLead: string;
  signUpTitle: string;
  signUpLead: string;
  helpText: string;
};

export const DEFAULT_LOOK: Look = {
  brandColor: "#2c4d38",
  portalLabel: "Vendor portal",
  panelHeading: "Your Setu Store orders, in one place.",
  panelPoints: [
    "See every order that includes your products, as it arrives.",
    "Get a pick list of what to pack, oldest order first.",
    "Follow what you've sold after discounts and refunds.",
  ],
  panelFoot: "For brands selling wholesale on Setu Store.",
  signInTitle: "Sign in",
  signInLead: "Welcome back. Sign in to see your orders and what to ship.",
  signUpTitle: "Create your account",
  signUpLead: "Start with your own name and your brand name. You'll add your business details once you're in.",
  helpText: "",
};

export const LOOK_LIMITS = { portalLabel: 30, panelHeading: 70, panelPoint: 90, panelFoot: 80, title: 40, lead: 160, helpText: 160, points: 3 } as const;

const HEX = /^#[0-9a-f]{6}$/;
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const hexOf = (c: number[]) => `#${c.map((n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0")).join("")}`;

/** WCAG contrast of a colour against white, 1 to 21. */
export function contrastWithWhite(hex: string): number {
  const lin = rgb(hex).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  const l = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return 1.05 / (l + 0.05);
}

/** White text sits on this colour (the side panel, the buttons), so it has to be dark enough to read. */
export const MIN_CONTRAST = 4.5;

export function cleanColor(raw: unknown): { color: string | null; error?: string } {
  let c = String(raw ?? "").trim().toLowerCase();
  if (!c) return { color: null };
  if (/^[0-9a-f]{6}$/.test(c)) c = `#${c}`;
  if (/^#[0-9a-f]{3}$/.test(c)) c = `#${[...c.slice(1)].map((x) => x + x).join("")}`;
  if (!HEX.test(c)) return { color: null, error: "Write the colour as six characters after a #, for example #2c4d38." };
  if (contrastWithWhite(c) < MIN_CONTRAST) return { color: null, error: "That colour is too light: the white text on it would be hard to read. Choose a darker one." };
  return { color: c };
}

/** The shades the pages need, worked out from the one brand colour. */
export function shades(color: string) {
  const c = rgb(HEX.test(color) ? color : DEFAULT_LOOK.brandColor);
  const mix = (to: number, t: number) => hexOf(c.map((v) => v + (to - v) * t));
  // Buttons are a touch lighter than the panel, unless that would make their white text hard to read.
  const lighter = mix(255, 0.14);
  return {
    deep: hexOf(c),          // side panel, button when pressed
    main: contrastWithWhite(lighter) >= MIN_CONTRAST ? lighter : hexOf(c), // buttons and links
    wash: mix(255, 0.88),    // soft backgrounds
    onPanelSoft: mix(255, 0.72), // quiet text on the panel
  };
}
