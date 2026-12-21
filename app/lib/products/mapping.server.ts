import type { Prisma, PrismaClient } from "@prisma/client";
import { canEdit } from "../vendors/team.server";
import { kick, knownColumn, mineJob, readImportRecords, recordsOf, storeGroups } from "./import.server";
import { MOD_TEXT_MAX, PERCENT_MAX, PERCENT_MIN, YES_QTY_MAX, applyMapping, checkMapping, modsFor, targetOf, type ColumnMap, type Modifier } from "./mapping";
import type { Me } from "./vendor.server";
import { tm, tr } from "../i18n/t";

/**
 * The matching step of a product import (see mapping.ts for the rules).
 *
 * An upload whose columns the import does not know waits in the state
 * "mapping". Saving a matching rewrites the kept file into the import's own
 * layout and hands it to the import as it is: the same check, the same
 * preview, the same approval rules. Everything here is the vendor's own:
 * uploads and saved matchings are found by shop and vendor, and changing
 * anything needs edit access, checked here and not only on the page.
 */

type Scope = { shop: string; vendorId: string };
const DENIED = tm("You have view access, so you can't import products. Ask your account owner for edit access.");
export const PRESET_NAME_MAX = 60, PRESETS_MAX = 30;

const key = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** Names sellers and suppliers commonly give their columns, beyond Shopify's own. */
const ALSO: [RegExp, string][] = [
  [/^(product |item )?(name|title)$|^product$|^item$/, "Title"],
  [/^(product |item |long |full )?(description|details|desc)$/, "Description"],
  [/^(sku|code|sku code|product code|item code|style code|style no|article no|article number|model|model no)$/, "SKU"],
  [/^(barcode|ean|upc|gtin|ean code|ean13)$/, "Barcodes"],
  [/^(mrp|msrp|list price|retail price|rrp|compare price|compare at price|original price)$/, "Compare-at price"],
  [/^(price|selling price|sale price|wholesale price|rate|unit price|our price|offer price)$/, "Price"],
  [/^(qty|quantity|stock|stock qty|stock quantity|inventory|available qty|available quantity|availability|available|in stock)$/, "Inventory quantity"],
  [/^(image|images|image url|image link|photo|photos|picture|pictures|main image|image ?\d+|image url ?\d+|photo ?\d+|additional image ?\d*)$/, "Product image URL"],
  [/^(tags|keywords)$/, "Tags"],
  [/^(type|product type)$/, "Type"],
  [/^(weight|weight g|weight grams|weight in grams|weight gm|weight gms)$/, "Weight value (grams)"],
  [/^(hsn|hsn code|hs code|hsn no)$/, "HS code"],
  [/^(country of origin|origin|made in)$/, "Country of origin"],
  [/^(status)$/, "Status"],
];
const OPTION_LIKE = /^(colou?r|size|material|style|pattern|design|finish|plating|length|pack|pack size|variant|shade)$/;

/** A first guess at the matching, from the column names alone. The seller sees it and changes what is wrong. */
export function suggestMapping(headers: string[]): ColumnMap[] {
  const taken = new Set<string>();
  let option = 0;
  return headers.map((source) => {
    const k = key(source);
    let field = "";
    const known = source ? knownColumn(source) : null;
    if (known && targetOf(known)) field = known;
    else if (k) field = ALSO.find(([re]) => re.test(k))?.[1] ?? (OPTION_LIKE.test(k) && option < 3 ? `Option${++option} value` : "");
    if (field && taken.has(field) && targetOf(field)?.kind !== "image") field = "";
    if (field) taken.add(field);
    return { source, field };
  });
}

/** The matching as the page posted it, with anything out of range refused. Field names are checked against the list; nothing else is taken on trust. */
export function parseMappingForm(form: FormData, headers: string[]): { columns: ColumnMap[]; errors: string[] } {
  const errors: string[] = [];
  const columns = headers.map((source, i): ColumnMap => {
    const field = String(form.get(`f${i}`) ?? "");
    const t = targetOf(field);
    if (field && !t) { errors.push(tr("“{field}” is not a field a column can be matched to.", { field })); return { source, field: "" }; }
    if (!t) return { source, field: "" };
    const mod: Modifier = {};
    const allowed = modsFor(t.kind);
    const text = (name: "before" | "after") => {
      const v = String(form.get(`${name}${i}`) ?? "");
      if (!v || !allowed.includes(name)) return;
      if (v.length > MOD_TEXT_MAX) errors.push(tr("“{source}”: the text to add is longer than {max} characters.", { source, max: MOD_TEXT_MAX }));
      else mod[name] = v;
    };
    text("before"); text("after");
    const percent = String(form.get(`percent${i}`) ?? "").trim();
    if (percent && allowed.includes("percent")) {
      const n = Number(percent);
      if (!Number.isFinite(n) || n < PERCENT_MIN || n > PERCENT_MAX) errors.push(tr("“{source}”: enter a percentage between {min} and {max}, for example 10 or -5.", { source, min: PERCENT_MIN, max: PERCENT_MAX }));
      else if (n !== 0) mod.percent = Math.round(n * 100) / 100;
    }
    const yes = String(form.get(`yes${i}`) ?? "").trim();
    if (yes && allowed.includes("yesQty")) {
      if (!/^\d+$/.test(yes) || Number(yes) > YES_QTY_MAX) errors.push(tr("“{source}”: enter the stock for “Yes” as a whole number.", { source }));
      else mod.yesQty = Number(yes);
    }
    return Object.keys(mod).length ? { source, field, mod } : { source, field };
  });
  return { columns, errors };
}

/** A saved matching laid over a file's columns: each column takes what was saved for a column of the same name. */
function fromPreset(headers: string[], saved: ColumnMap[]): ColumnMap[] {
  const by = new Map(saved.map((c) => [key(c.source), c]));
  return headers.map((source) => {
    const c = by.get(key(source));
    return c && targetOf(c.field) ? { source, field: c.field, ...(c.mod ? { mod: c.mod } : {}) } : { source, field: "" };
  });
}
const sameColumns = (headers: string[], saved: ColumnMap[]) => headers.length === saved.length && headers.every((h, i) => key(h) === key(saved[i].source));
const asColumns = (v: unknown): ColumnMap[] => (Array.isArray(v) ? (v as ColumnMap[]).filter((c) => c && typeof c.source === "string" && typeof c.field === "string") : []);

export async function listPresets(db: PrismaClient, scope: Scope) {
  const rows = await db.productImportPreset.findMany({ where: scope, orderBy: { updatedAt: "desc" }, take: PRESETS_MAX });
  return rows.map((p) => ({ id: p.id, name: p.name, columns: asColumns(p.columns) }));
}

/** What the matching page shows for an upload that is waiting for its columns. Another vendor's upload is not found. */
export async function loadMapping(db: PrismaClient, scope: Scope, jobId: string) {
  const job = await mineJob(db, scope, jobId);
  if (!job || job.state !== "mapping") return null;
  const upload = await db.productImportUpload.findUnique({ where: { jobId }, select: { headers: true, sample: true, rows: true } });
  if (!upload) return null;
  const presets = await listPresets(db, scope);
  const mine = asColumns(job.mapping);
  const saved = presets.find((p) => sameColumns(upload.headers, p.columns));
  // The seller's own last matching for this upload; else a saved matching for exactly these columns; else a guess from the names.
  const columns = sameColumns(upload.headers, mine) ? fromPreset(upload.headers, mine) : saved ? fromPreset(upload.headers, saved.columns) : suggestMapping(upload.headers);
  return {
    id: job.id, fileName: job.fileName, mode: job.mode, rows: upload.rows, headers: upload.headers, sample: upload.sample as string[][], columns,
    filledFrom: sameColumns(upload.headers, mine) ? null : saved?.name ?? null, presets,
  };
}

export type MappingSaved = { ok: true } | { ok: false; errors: string[] };

/**
 * Takes the seller's matching, rewrites the kept file with it and starts the
 * import's own check. Nothing is written to the store here; the seller still
 * sees the preview and confirms. `saveAs` keeps the matching under a name.
 */
export async function saveMapping(db: PrismaClient, me: Me, jobId: string, form: FormData): Promise<MappingSaved> {
  if (!canEdit(me)) return { ok: false, errors: [tr(DENIED)] };
  const scope = { shop: me.shop, vendorId: me.vendor.id };
  const job = await mineJob(db, scope, jobId);
  const upload = job?.state === "mapping" ? await db.productImportUpload.findUnique({ where: { jobId } }) : null;
  if (!job || !upload) return { ok: false, errors: [tr("This upload is not waiting for its columns to be matched.")] };

  const { columns, errors } = parseMappingForm(form, upload.headers);
  errors.push(...checkMapping(columns).errors);
  const saveAs = String(form.get("saveAs") ?? "").trim().replace(/\s+/g, " ");
  if (saveAs.length > PRESET_NAME_MAX) errors.push(tr("The name for the saved matching is longer than {max} characters.", { max: PRESET_NAME_MAX }));
  if (saveAs && !(await db.productImportPreset.count({ where: { ...scope, name: saveAs } })) && (await db.productImportPreset.count({ where: scope })) >= PRESETS_MAX) {
    errors.push(tr("You have {max} saved matchings already. Delete one you no longer use, or save over one by using its name.", { max: PRESETS_MAX }));
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };

  const parsed = recordsOf(upload.bytes);
  if (!parsed.ok) return { ok: false, errors: [parsed.error] };
  const read = readImportRecords(applyMapping(parsed.records, columns));
  if (!read.ok) return { ok: false, errors: [read.error] };
  if (await db.productImportJob.count({ where: { ...scope, state: { in: ["checking", "running"] } } })) {
    return { ok: false, errors: [tr("Another import of yours is still running. Wait for it to finish, or stop it, before you start this one.")] };
  }
  const left = columns.filter((c) => !c.field && c.source).map((c) => c.source);
  const notes = [
    tr("You matched this file's columns yourself. Row numbers are the rows of your file; column names in messages are Setu Store's field names."),
    ...(left.length ? [tr(left.length === 1 ? "This column of your file is not imported: {columns}." : "These columns of your file are not imported: {columns}.", { columns: left.slice(0, 12).join(", ") + (left.length > 12 ? tr(", and {count} more", { count: left.length - 12 }) : "") })] : []),
  ];
  // Only an upload that is still waiting is taken, so two saves at once can't both start a check.
  const claimed = await db.productImportJob.updateMany({
    where: { id: job.id, ...scope, state: "mapping" },
    data: {
      state: "checking", headers: read.headers, notes, total: read.groups.length, mapping: columns as unknown as Prisma.InputJsonValue,
      checked: 0, valid: 0, invalid: 0, created: 0, updated: 0, unchanged: 0, failed: 0, error: null, finishedAt: null,
    },
  });
  if (claimed.count === 0) return { ok: false, errors: [tr("This upload is already being checked.")] };
  await db.productImportRow.deleteMany({ where: { jobId: job.id } });
  await storeGroups(db, job.id, read.groups);
  if (saveAs) {
    await db.productImportPreset.upsert({
      where: { shop_vendorId_name: { ...scope, name: saveAs } },
      create: { ...scope, name: saveAs, columns: columns as unknown as Prisma.InputJsonValue },
      update: { columns: columns as unknown as Prisma.InputJsonValue },
    });
  }
  await db.auditLog.create({ data: { shop: me.shop, actor: `portal:${me.user.email}`, action: "product.import", target: `vendor:${me.vendor.id}`, detail: { job: job.id, file: job.fileName, step: "columns matched", products: read.groups.length, matched: columns.filter((c) => c.field).length, ...(saveAs ? { savedAs: saveAs } : {}) } } });
  kick(db, job.id);
  return { ok: true };
}

/** Back to the matching step, for an upload that has been checked but not imported. What the check found is discarded when a new matching is saved. */
export async function remapImport(db: PrismaClient, me: Me, jobId: string): Promise<{ ok: boolean; error?: string }> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const scope = { shop: me.shop, vendorId: me.vendor.id };
  if (!(await db.productImportUpload.count({ where: { jobId, job: scope } }))) return { ok: false, error: tr("The uploaded file is no longer kept, so its columns can't be matched again. Upload the file again.") };
  const back = await db.productImportJob.updateMany({ where: { id: jobId, ...scope, startedAt: null, state: { in: ["ready", "stopped", "done"] } }, data: { state: "mapping", error: null, finishedAt: null } });
  return back.count ? { ok: true } : { ok: false, error: tr("This import has already started, so its columns can't be matched again.") };
}

export async function deletePreset(db: PrismaClient, me: Me, id: string): Promise<{ ok: boolean; error?: string }> {
  if (!canEdit(me)) return { ok: false, error: tr(DENIED) };
  const gone = await db.productImportPreset.deleteMany({ where: { id, shop: me.shop, vendorId: me.vendor.id } });
  return gone.count ? { ok: true } : { ok: false, error: tr("That saved matching was not found.") };
}
