import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

/**
 * Excel workbooks (.xlsx), read and written without a spreadsheet engine:
 * an .xlsx file is a zip of XML parts, and a product file needs only the
 * cell values of its first sheet.
 *
 * Reading gives the same rows of text a CSV file gives, so the import has
 * one path for both. Numbers come out as Excel holds them (a long barcode
 * stays whole), true/false as TRUE/FALSE, and a formula as its last result.
 */

/** Largest unpacked size of one part. A packed file can claim to be small and unpack to gigabytes. */
const MAX_PART_BYTES = 200 * 1024 * 1024;
const MAX_COLUMNS = 600;

export type XlsxRead = { ok: true; records: string[][]; sheet: string } | { ok: false; error: string };
const NOT_EXCEL = "This Excel file could not be read. Save it again as an Excel workbook (.xlsx) or as “CSV UTF-8”, and upload that.";

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const text = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITY[e]))
    // Excel writes control characters as _x000D_ and the like.
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const attr = (tag: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
/** The words of a string item: its <t> parts joined, without phonetic guides. */
const words = (xml: string) => [...xml.replace(/<rPh[\s>][\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => text(m[1])).join("");
/** "C7" → 2 */
function column(ref: string): number {
  let n = 0;
  for (const ch of ref) { if (ch < "A" || ch > "Z") break; n = n * 26 + (ch.charCodeAt(0) - 64); }
  return n - 1;
}
/** A number as a person would type it: no stray binary tail (0.30000000000000004), no exponent for ordinary sizes. */
function number(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return String(Number(n.toPrecision(15)));
}

/** The first visible sheet of a workbook, as rows of text. Row 1 of the sheet is records[0]; an empty sheet row is an empty row here, so row numbers stay true. */
export function readXlsx(bytes: Uint8Array, maxRows: number): XlsxRead {
  let parts: Record<string, Uint8Array>;
  let tooBig = false;
  try {
    parts = unzipSync(bytes, {
      filter: (f) => {
        if (!/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(f.name)) return false;
        if (f.originalSize > MAX_PART_BYTES) { tooBig = true; return false; }
        return true;
      },
    });
  } catch {
    return { ok: false, error: NOT_EXCEL };
  }
  if (tooBig) return { ok: false, error: "This workbook is too large to read. Split it into smaller files." };
  const part = (name: string) => { const k = Object.keys(parts).find((x) => x.toLowerCase() === name.toLowerCase()); return k ? strFromU8(parts[k]) : null; };
  const workbook = part("xl/workbook.xml");
  if (!workbook) return { ok: false, error: NOT_EXCEL };

  // The first sheet that isn't hidden, and the file it lives in.
  const sheets = [...workbook.matchAll(/<sheet\s[^>]*>/g)].map((m) => ({ name: text(attr(m[0], "name") ?? ""), rid: attr(m[0], "r:id") ?? attr(m[0], "id") ?? "", hidden: /^(hidden|veryHidden)$/.test(attr(m[0], "state") ?? "") }));
  const chosen = sheets.find((s) => !s.hidden) ?? sheets[0];
  const rels = part("xl/_rels/workbook.xml.rels") ?? "";
  const target = chosen && [...rels.matchAll(/<Relationship\s[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, "Id") === chosen.rid);
  const path = target ? (attr(target, "Target") ?? "").replace(/^\/?(xl\/)?/, "xl/") : "xl/worksheets/sheet1.xml";
  const sheet = part(path) ?? part("xl/worksheets/sheet1.xml");
  if (!sheet) return { ok: false, error: NOT_EXCEL };

  const shared = [...(part("xl/sharedStrings.xml") ?? "").matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s*\/>/g)].map((m) => words(m[1] ?? ""));

  const records: string[][] = [];
  let next = 0;
  for (const row of sheet.matchAll(/<row(\s[^>]*)?>([\s\S]*?)<\/row>|<row(\s[^>]*)?\/>/g)) {
    const r = Number(attr(row[1] ?? row[3] ?? "", "r")) || next + 1;
    if (r > maxRows + 1) return { ok: false, error: `The sheet has more than ${maxRows.toLocaleString("en-IN")} rows. Split it into smaller files.` };
    next = r;
    const cells: string[] = [];
    let at = 0;
    for (const c of (row[2] ?? "").matchAll(/<c(\s[^>]*)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = c[1] ?? "";
      const ref = attr(tag, "r");
      const i = ref ? column(ref) : at;
      at = i + 1;
      if (i < 0 || i >= MAX_COLUMNS) continue;
      const type = attr(tag, "t") ?? "n";
      const inner = c[2] ?? "";
      const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value = "";
      if (type === "inlineStr") value = words(inner);
      else if (v === undefined) value = "";
      else if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "b") value = v.trim() === "1" ? "TRUE" : "FALSE";
      else if (type === "e") value = ""; // #N/A and the like
      else if (type === "str") value = text(v);
      else value = number(text(v).trim());
      while (cells.length < i) cells.push("");
      cells[i] = value;
    }
    while (records.length < r - 1) records.push([""]);
    records[r - 1] = cells.length ? cells : [""];
  }
  return { ok: true, records, sheet: chosen?.name ?? "" };
}

/** XML has no way to write most control characters, so they are left out (tab and line breaks stay). */
const printable = (s: string) => [...s].filter((ch) => ch.charCodeAt(0) >= 32 || ch === "\t" || ch === "\n" || ch === "\r").join("");
const esc = (s: string) => printable(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const letters = (i: number) => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

/** A workbook with one sheet. Every cell is text, so a SKU or barcode keeps its leading zeros and a title starting with "=" is not a formula. The first row is bold and stays in view. */
export function writeXlsx(rows: string[][], sheetName = "Products"): Uint8Array {
  const width = Math.max(1, ...rows.map((r) => r.length));
  const body = rows.map((r, i) =>
    `<row r="${i + 1}">${r.map((v, k) => (v === "" ? "" : `<c r="${letters(k)}${i + 1}" t="inlineStr"${i === 0 ? ' s="1"' : ""}><is><t xml:space="preserve">${esc(v)}</t></is></c>`)).join("")}</row>`).join("");
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const files: Record<string, string> = {
    "[Content_Types].xml": `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    "_rels/.rels": `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `${X}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName).replace(/"/g, "&quot;")}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": `${X}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    "xl/worksheets/sheet1.xml": `${X}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols><col min="1" max="${width}" width="22" customWidth="1"/></cols><sheetData>${body}</sheetData></worksheet>`,
  };
  // A fixed date inside the zip: the same rows always give the same bytes (a zip otherwise stamps each part with the time it was made).
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])), { level: 6, mtime: new Date(2026, 0, 1) });
}
