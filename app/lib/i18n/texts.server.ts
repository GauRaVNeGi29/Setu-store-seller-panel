import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import catalogFile from "./catalog.json";
import { PLACEHOLDER, setTexts } from "./t";

/**
 * The team's own wording for the Vendor Panel's written text.
 *
 * The built-in texts are listed in catalog.json (built from the code by
 * `npm run texts`). The team's wording is stored per shop, one row per text
 * it changed. The portal serves one shop (PORTAL_SHOP), so its wording is
 * kept in memory and refreshed every few seconds; saving on the Language /
 * Translations page refreshes it at once on the server that saved it.
 */

export type CatalogEntry = { key: string; section: string; group: string; text: string };
export type CatalogSection = { id: string; title: string; about: string };
export const CATALOG = catalogFile as { sections: CatalogSection[]; entries: CatalogEntry[] };
const BY_KEY = new Map(CATALOG.entries.map((e) => [e.key, e]));
const BY_TEXT = new Map(CATALOG.entries.map((e) => [e.text, e]));

export const TEXT_MAX = 1000;
/** How long a server may keep showing the wording it read last. */
const FRESH_MS = 15_000;

export const textId = (source: string) => createHash("sha256").update(source).digest("hex").slice(0, 32);
const placeholders = (text: string) => new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]));

type Loaded = { shop: string; at: number; texts: Record<string, string>; version: string };
let loaded: Loaded | null = null;
let loading: Promise<Loaded> | null = null;

async function read(db: PrismaClient, shop: string): Promise<Loaded> {
  const rows = await db.portalText.findMany({ where: { shop }, select: { source: true, value: true, updatedAt: true } });
  const texts: Record<string, string> = {};
  let newest = 0;
  for (const r of rows) {
    if (!BY_TEXT.has(r.source) || !r.value) continue; // wording for a text the code no longer has
    texts[r.source] = r.value;
    newest = Math.max(newest, r.updatedAt.getTime());
  }
  return { shop, at: Date.now(), texts, version: `${Object.keys(texts).length}.${newest.toString(36)}` };
}

/**
 * Makes sure tr() uses the shop's current wording. Called at the start of
 * every portal request. Never fails a page: on any trouble the wording read
 * last (or the built-in text) stays in use.
 */
export async function ensureTexts(db: PrismaClient, shop: string): Promise<{ texts: Record<string, string>; version: string }> {
  const now = Date.now();
  if (loaded && loaded.shop === shop && now - loaded.at < FRESH_MS) return loaded;
  try {
    loading ??= read(db, shop).finally(() => { loading = null; });
    const next = await loading;
    if (next.shop === shop) { loaded = next; setTexts(next.texts); }
  } catch (e) {
    console.error("[texts] couldn't read the team's wording; keeping what was read last:", e);
    if (loaded && loaded.shop === shop) loaded = { ...loaded, at: now }; // try again after the usual wait, not on every request
  }
  return loaded && loaded.shop === shop ? loaded : { texts: {}, version: "0.0" };
}

/** After a save: the next request reads the wording again. Until then the wording read last stays in use. */
export function staleTexts(): void {
  if (loaded) loaded = { ...loaded, at: 0 };
}

/** For tests: back to the built-in texts, with nothing remembered. */
export function forgetTexts(): void {
  loaded = null;
  setTexts(null);
}

// ---------------------------------------------------------------------------
// The Language / Translations page
// ---------------------------------------------------------------------------

export type TextRow = CatalogEntry & { own: string | null };
export type Leftover = { id: string; source: string; value: string };

/** Everything the page shows: every text with the team's wording beside it, and wording whose text is gone. */
export async function translationsPage(db: PrismaClient, shop: string) {
  const rows = await db.portalText.findMany({ where: { shop }, orderBy: { updatedAt: "desc" } });
  const own = new Map(rows.map((r) => [r.source, r.value]));
  const texts: TextRow[] = CATALOG.entries.map((e) => ({ ...e, own: own.get(e.text) ?? null }));
  const leftovers: Leftover[] = rows.filter((r) => !BY_TEXT.has(r.source)).map((r) => ({ id: r.id, source: r.source, value: r.value }));
  const last = rows[0];
  return {
    sections: CATALOG.sections.map((s) => {
      const mine = texts.filter((t) => t.section === s.id);
      return { ...s, total: mine.length, changed: mine.filter((t) => t.own !== null).length };
    }),
    texts,
    leftovers,
    changed: texts.filter((t) => t.own !== null).length,
    updatedAt: last?.updatedAt.toISOString() ?? null,
    updatedBy: last?.updatedBy?.replace(/^admin:/, "") ?? null,
  };
}

export type SaveResult =
  | { ok: true; message: string; changed: number }
  | { ok: false; error: string; errors: Record<string, string> };

const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

/** What is wrong with a wording for this text, or null. */
export function wordingProblem(source: string, value: string): string | null {
  if (value.length > TEXT_MAX) return `Keep it to ${TEXT_MAX.toLocaleString("en-IN")} characters (this is ${value.length.toLocaleString("en-IN")}).`;
  const allowed = placeholders(source);
  const unknown = [...placeholders(value)].filter((p) => !allowed.has(p));
  if (unknown.length) {
    return allowed.size
      ? `{${unknown[0]}} is not a value of this text. It can use ${[...allowed].map((p) => `{${p}}`).join(", ")}.`
      : `This text has no values to fill in, so it can't use {${unknown[0]}}. Remove the curly brackets.`;
  }
  return null;
}

/**
 * Saves the team's wording for the texts given by key. An empty wording, or
 * one equal to the built-in text, goes back to the built-in text. Nothing is
 * saved if any wording has a problem.
 */
export async function saveTexts(db: PrismaClient, shop: string, input: Record<string, unknown>, actor: string): Promise<SaveResult> {
  const errors: Record<string, string> = {};
  const set: { entry: CatalogEntry; value: string }[] = [];
  const clear: CatalogEntry[] = [];
  for (const [key, raw] of Object.entries(input)) {
    const entry = BY_KEY.get(key);
    if (!entry) { errors[key] = "This text is no longer part of the Vendor Panel. Reload the page."; continue; }
    const value = clean(raw);
    if (!value || value === entry.text) { clear.push(entry); continue; }
    const problem = wordingProblem(entry.text, value);
    if (problem) errors[key] = problem;
    else set.push({ entry, value });
  }
  const bad = Object.keys(errors).length;
  if (bad) return { ok: false, error: `${bad === 1 ? "One text needs" : `${bad} texts need`} a second look. Nothing was saved.`, errors };

  const before = new Map((await db.portalText.findMany({ where: { shop }, select: { id: true, value: true } })).map((r) => [r.id, r.value]));
  const changedKeys: string[] = [];
  await db.$transaction(async (tx) => {
    for (const { entry, value } of set) {
      const id = textId(entry.text);
      if (before.get(id) === value) continue;
      await tx.portalText.upsert({ where: { shop_id: { shop, id } }, create: { shop, id, source: entry.text, value, updatedBy: actor }, update: { value, source: entry.text, updatedBy: actor } });
      changedKeys.push(entry.key);
    }
    const gone = clear.filter((e) => before.has(textId(e.text)));
    if (gone.length) {
      await tx.portalText.deleteMany({ where: { shop, id: { in: gone.map((e) => textId(e.text)) } } });
      changedKeys.push(...gone.map((e) => e.key));
    }
    if (changedKeys.length) {
      await tx.auditLog.create({ data: { shop, actor, action: "settings.portal_texts_updated", target: "settings", detail: { count: changedKeys.length, keys: changedKeys.slice(0, 40) } } });
    }
  });
  staleTexts();
  const n = changedKeys.length;
  return { ok: true, changed: n, message: n ? `Saved ${n === 1 ? "1 text" : `${n} texts`}. The Vendor Panel shows ${n === 1 ? "it" : "them"} within a few seconds.` : "Nothing was changed." };
}

/** Puts every text of a section, or of the whole panel, back to the built-in wording. */
export async function resetTexts(db: PrismaClient, shop: string, section: string | null, actor: string): Promise<SaveResult> {
  const entries = CATALOG.entries.filter((e) => !section || e.section === section);
  if (section && !CATALOG.sections.some((s) => s.id === section)) return { ok: false, error: "That section was not found.", errors: {} };
  const ids = entries.map((e) => textId(e.text));
  const r = await db.$transaction(async (tx) => {
    const out = await tx.portalText.deleteMany({ where: { shop, id: { in: ids } } });
    if (out.count) await tx.auditLog.create({ data: { shop, actor, action: "settings.portal_texts_reset", target: "settings", detail: { section: section ?? "all", count: out.count } } });
    return out;
  });
  staleTexts();
  return { ok: true, changed: r.count, message: r.count ? `${r.count === 1 ? "1 text is" : `${r.count} texts are`} back to the built-in wording.` : "Nothing had been changed there." };
}

/** Removes wording kept for texts the Vendor Panel no longer has. */
export async function clearLeftovers(db: PrismaClient, shop: string, actor: string): Promise<SaveResult> {
  const rows = await db.portalText.findMany({ where: { shop }, select: { id: true, source: true } });
  const ids = rows.filter((r) => !BY_TEXT.has(r.source)).map((r) => r.id);
  if (ids.length) {
    await db.$transaction([
      db.portalText.deleteMany({ where: { shop, id: { in: ids } } }),
      db.auditLog.create({ data: { shop, actor, action: "settings.portal_texts_leftovers_removed", target: "settings", detail: { count: ids.length } } }),
    ]);
  }
  return { ok: true, changed: ids.length, message: ids.length ? `Removed ${ids.length === 1 ? "1 unused wording" : `${ids.length} unused wordings`}.` : "There was nothing to remove." };
}
