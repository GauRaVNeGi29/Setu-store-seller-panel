import type { PrismaClient } from "@prisma/client";
import { cleanColor, DEFAULT_LOOK, LOOK_LIMITS, type Look } from "./look";

/** The sign-in pages' settings: the team's own values over the built-in ones. */

type Stored = Partial<Record<keyof Look, unknown>>;
type Result = { ok: true; message: string } | { ok: false; error: string; errors: Record<string, string> };

const TEXT_FIELDS = ["portalLabel", "panelHeading", "panelFoot", "signInTitle", "signInLead", "signUpTitle", "signUpLead", "helpText"] as const;
const LIMIT: Record<(typeof TEXT_FIELDS)[number], number> = {
  portalLabel: LOOK_LIMITS.portalLabel, panelHeading: LOOK_LIMITS.panelHeading, panelFoot: LOOK_LIMITS.panelFoot,
  signInTitle: LOOK_LIMITS.title, signInLead: LOOK_LIMITS.lead, signUpTitle: LOOK_LIMITS.title, signUpLead: LOOK_LIMITS.lead, helpText: LOOK_LIMITS.helpText,
};
const LABEL: Record<(typeof TEXT_FIELDS)[number], string> = {
  portalLabel: "The label", panelHeading: "The headline", panelFoot: "The bottom line", signInTitle: "The sign-in title", signInLead: "The sign-in introduction",
  signUpTitle: "The registration title", signUpLead: "The registration introduction", helpText: "The help line",
};
const oneLine = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

export function mergeLook(s: Stored | null | undefined): Look {
  const text = (k: (typeof TEXT_FIELDS)[number]) => (typeof s?.[k] === "string" && s[k] ? (s[k] as string) : DEFAULT_LOOK[k]);
  const points = Array.isArray(s?.panelPoints) ? (s!.panelPoints as unknown[]).filter((p): p is string => typeof p === "string" && !!p) : [];
  return {
    brandColor: typeof s?.brandColor === "string" && s.brandColor ? s.brandColor : DEFAULT_LOOK.brandColor,
    portalLabel: text("portalLabel"), panelHeading: text("panelHeading"), panelFoot: text("panelFoot"),
    panelPoints: points.length ? points.slice(0, LOOK_LIMITS.points) : DEFAULT_LOOK.panelPoints,
    signInTitle: text("signInTitle"), signInLead: text("signInLead"), signUpTitle: text("signUpTitle"), signUpLead: text("signUpLead"), helpText: text("helpText"),
  };
}

/** What the portal's sign-in pages use. Never fails a page: on any trouble the built-in look is used. */
export async function portalLook(db: PrismaClient, shop: string): Promise<Look> {
  try {
    return mergeLook(await db.portalSetting.findUnique({ where: { shop } }));
  } catch (e) {
    console.error("[settings] couldn't read the sign-in page settings; using the built-in look:", e);
    return DEFAULT_LOOK;
  }
}

/** For the Settings page: the look in use, and which parts are the team's own. */
export async function lookSettings(db: PrismaClient, shop: string) {
  const s = await db.portalSetting.findUnique({ where: { shop } });
  const look = mergeLook(s);
  const own = (Object.keys(DEFAULT_LOOK) as (keyof Look)[]).filter((k) => JSON.stringify(look[k]) !== JSON.stringify(DEFAULT_LOOK[k]));
  return { look, own, updatedAt: s?.updatedAt.toISOString() ?? null, updatedBy: s?.updatedBy?.replace(/^admin:/, "") ?? null };
}

export type LookInput = Partial<Record<(typeof TEXT_FIELDS)[number] | "brandColor", string>> & { panelPoints?: string[] };

/** Saves the sign-in pages' settings. A field left empty, or the same as the built-in value, goes back to the built-in one. */
export async function saveLook(db: PrismaClient, shop: string, input: LookInput, actor: string): Promise<Result> {
  const errors: Record<string, string> = {};
  const data: Record<string, string | string[] | null> = {};
  for (const k of TEXT_FIELDS) {
    const v = oneLine(input[k]);
    if (v.length > LIMIT[k]) errors[k] = `${LABEL[k]} can be up to ${LIMIT[k]} characters (this is ${v.length}).`;
    data[k] = v && v !== DEFAULT_LOOK[k] ? v : null;
  }
  const points = (input.panelPoints ?? []).map(oneLine).filter(Boolean);
  if (points.length > LOOK_LIMITS.points) errors.panelPoints = `Up to ${LOOK_LIMITS.points} points.`;
  else if (points.some((p) => p.length > LOOK_LIMITS.panelPoint)) errors.panelPoints = `Each point can be up to ${LOOK_LIMITS.panelPoint} characters.`;
  data.panelPoints = points.length && JSON.stringify(points) !== JSON.stringify(DEFAULT_LOOK.panelPoints) ? points : [];
  const color = cleanColor(input.brandColor);
  if (color.error) errors.brandColor = color.error;
  data.brandColor = color.color && color.color !== DEFAULT_LOOK.brandColor ? color.color : null;
  if (Object.keys(errors).length) return { ok: false, error: "Check the highlighted fields. Nothing was saved.", errors };

  const before = mergeLook(await db.portalSetting.findUnique({ where: { shop } }));
  await db.portalSetting.upsert({ where: { shop }, create: { shop, ...data, updatedBy: actor }, update: { ...data, updatedBy: actor } });
  const after = mergeLook(data);
  const changed = (Object.keys(DEFAULT_LOOK) as (keyof Look)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  if (changed.length) await db.auditLog.create({ data: { shop, actor, action: "settings.sign_in_pages_updated", target: "settings", detail: { changed } } });
  return { ok: true, message: changed.length ? "Saved. The sign-in and registration pages show it straight away." : "Nothing was changed." };
}
