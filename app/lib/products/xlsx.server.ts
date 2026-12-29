import { Readable } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";
import { strToU8, zipSync } from "fflate";

/**
 * Excel workbooks (.xlsx), read and written without a spreadsheet engine:
 * an .xlsx file is a zip of XML parts, and a product file needs only the
 * cell values of its first sheet.
 *
 * Reading gives the same rows of text a CSV file gives, so the import has
 * one path for both. Numbers come out as Excel holds them (a long barcode
 * stays whole), true/false as TRUE/FALSE, and a formula as its last result.
 *
 * The sheet is unpacked and read a piece at a time. Unpacked it can be many
 * times the size of the file, and it is never held as a whole.
 */

/** Largest unpacked size of one part. A packed file can claim to be small and unpack to gigabytes, so what really comes out is counted. */
const MAX_PART_BYTES = 200 * 1024 * 1024;
/** Largest single row, as XML. */
const MAX_ROW_CHARS = 8 * 1024 * 1024;
const MAX_COLUMNS = 600;

/** The file can't be read; the message is for the person who uploaded it. */
export class XlsxProblem extends Error {}
export type XlsxRead = { ok: true; records: string[][]; sheet: string } | { ok: false; error: string };
const NOT_EXCEL = "This Excel file could not be read. Save it again as an Excel workbook (.xlsx) or as “CSV UTF-8”, and upload that.";
const TOO_LARGE = "This workbook is too large to read. Split it into smaller files.";

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const text = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITY[e]))
    // Excel writes control characters as _x000D_ and the like.
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const attr = (tag: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
/** The words of a string item: its <t> parts joined, without phonetic guides. */
const words = (xml: string) => [...xml.replace(/<rPh[\s>][\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/t>)/g)].map((m) => text(m[1] ?? "")).join("");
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

// --------------------------------------------------------------------------
// The zip around it
// --------------------------------------------------------------------------

type Part = { method: number; packed: number; at: number; /** the checksum of what it unpacks to */ sum: number };

/** The list of parts at the end of a zip file, by lower-case name. */
function partsOf(zip: Buffer): Map<string, Part> {
  // The list's own address is in the last record, which a comment of up to 65,535 bytes may follow.
  let end = zip.length - 22;
  while (end >= 0 && end > zip.length - 22 - 65_536 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new XlsxProblem(NOT_EXCEL);
  const parts = new Map<string, Part>();
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new XlsxProblem(NOT_EXCEL);
    const name = zip.readUInt16LE(at + 28), extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32);
    const part = { method: zip.readUInt16LE(at + 10), sum: zip.readUInt32LE(at + 16), packed: zip.readUInt32LE(at + 20), at: zip.readUInt32LE(at + 42) };
    // Some programs write sizes in the long form (zip64) even for small files.
    const unpacked = zip.readUInt32LE(at + 24);
    for (let x = at + 46 + name; x + 4 <= at + 46 + name + extra; x += 4 + zip.readUInt16LE(x + 2)) {
      if (zip.readUInt16LE(x) !== 1) continue;
      let v = x + 4;
      if (unpacked === 0xffffffff) v += 8;
      if (part.packed === 0xffffffff) { part.packed = Number(zip.readBigUInt64LE(v)); v += 8; }
      if (part.at === 0xffffffff) part.at = Number(zip.readBigUInt64LE(v));
    }
    parts.set(zip.toString("utf8", at + 46, at + 46 + name).toLowerCase(), part);
    at += 46 + name + extra + comment;
  }
  return parts;
}

const PIECE = 64 * 1024;
function* pieces(bytes: Buffer) { for (let i = 0; i < bytes.length; i += PIECE) yield bytes.subarray(i, i + PIECE); }

/** The text of one part, a piece at a time. */
async function* textOf(zip: Buffer, part: Part): AsyncGenerator<string> {
  if (zip.readUInt32LE(part.at) !== 0x04034b50 || (part.method !== 0 && part.method !== 8)) throw new XlsxProblem(NOT_EXCEL);
  const from = part.at + 30 + zip.readUInt16LE(part.at + 26) + zip.readUInt16LE(part.at + 28);
  const packed = zip.subarray(from, from + part.packed);
  const decoder = new TextDecoder("utf-8");
  let size = 0, sum = 0;
  const source: AsyncIterable<Buffer> | Iterable<Buffer> = part.method === 0 ? pieces(packed) : Readable.from(pieces(packed)).pipe(createInflateRaw({ chunkSize: PIECE }));
  for await (const chunk of source) {
    size += chunk.length;
    if (size > MAX_PART_BYTES) throw new XlsxProblem(TOO_LARGE);
    sum = crc32(chunk, sum);
    yield decoder.decode(chunk, { stream: true });
  }
  // A damaged file can unpack without complaint, to something else than was packed.
  if (sum !== part.sum) throw new XlsxProblem(NOT_EXCEL);
}
async function whole(zip: Buffer, part: Part): Promise<string> {
  let all = "";
  for await (const t of textOf(zip, part)) all += t;
  return all;
}

/** Every <name …>…</name> (or empty <name …/>) of a text, in order, holding no more than the one being read. */
async function* elements(source: AsyncIterable<string>, name: string): AsyncGenerator<{ tag: string; inner: string }> {
  const open = new RegExp(`<${name}(?=[\\s/>])`, "g"), close = `</${name}>`;
  let held = "";
  for await (const piece of source) {
    held += piece;
    let at = 0;
    for (;;) {
      open.lastIndex = at;
      const start = open.exec(held)?.index;
      // Nothing more here, but the last few letters may be the start of the next one.
      if (start === undefined) { at = Math.max(at, held.length - name.length - 1); break; }
      const tagEnd = held.indexOf(">", start);
      if (tagEnd < 0) { at = start; break; }
      const tag = held.slice(start + name.length + 1, tagEnd);
      if (tag.endsWith("/")) { yield { tag: tag.slice(0, -1), inner: "" }; at = tagEnd + 1; continue; }
      const end = held.indexOf(close, tagEnd);
      if (end < 0) { at = start; break; }
      yield { tag, inner: held.slice(tagEnd + 1, end) };
      at = end + close.length;
    }
    held = held.slice(at);
    if (held.length > MAX_ROW_CHARS) throw new XlsxProblem(TOO_LARGE);
  }
}

// --------------------------------------------------------------------------
// Reading
// --------------------------------------------------------------------------

/** The cells of one row of the sheet. */
function cellsOf(row: string, shared: string[]): string[] {
  const cells: string[] = [];
  let at = 0;
  // An empty cell that only has a format is written <c r="B2" s="3"/>: it ends there, and must not run on into the next one.
  for (const c of row.matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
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
  return cells.length ? cells : [""];
}

/**
 * The first visible sheet of a workbook: its name, and its rows as text, one
 * at a time. The first row given is row 1 of the sheet; an empty sheet row is
 * an empty row here, so row numbers stay true. Throws XlsxProblem.
 */
export async function openXlsx(bytes: Uint8Array, maxRows: number): Promise<{ sheet: string; rows: AsyncGenerator<string[]> }> {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let parts: Map<string, Part>, workbook: string, rels: string;
  try {
    parts = partsOf(zip);
    const book = parts.get("xl/workbook.xml"), links = parts.get("xl/_rels/workbook.xml.rels");
    if (!book) throw new XlsxProblem(NOT_EXCEL);
    workbook = await whole(zip, book);
    rels = links ? await whole(zip, links) : "";
  } catch (e) {
    throw e instanceof XlsxProblem ? e : new XlsxProblem(NOT_EXCEL);
  }

  // The first sheet that isn't hidden, and the file it lives in.
  const sheets = [...workbook.matchAll(/<sheet\s[^>]*>/g)].map((m) => ({ name: text(attr(m[0], "name") ?? ""), rid: attr(m[0], "r:id") ?? attr(m[0], "id") ?? "", hidden: /^(hidden|veryHidden)$/.test(attr(m[0], "state") ?? "") }));
  const chosen = sheets.find((s) => !s.hidden) ?? sheets[0];
  const target = chosen && [...rels.matchAll(/<Relationship\s[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, "Id") === chosen.rid);
  const path = target ? (attr(target, "Target") ?? "").replace(/^\/?(xl\/)?/, "xl/") : "xl/worksheets/sheet1.xml";
  const sheet = parts.get(path.toLowerCase()) ?? parts.get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new XlsxProblem(NOT_EXCEL);

  async function* rows(): AsyncGenerator<string[]> {
    try {
      const shared: string[] = [];
      const strings = parts.get("xl/sharedstrings.xml");
      if (strings) for await (const s of elements(textOf(zip, strings), "si")) shared.push(words(s.inner));
      let done = 0;
      for await (const row of elements(textOf(zip, sheet as Part), "row")) {
        const r = Math.max(Number(attr(row.tag, "r")) || done + 1, done + 1);
        if (r > maxRows + 1) throw new XlsxProblem(`The sheet has more than ${maxRows.toLocaleString("en-IN")} rows. Split it into smaller files.`);
        while (done < r - 1) { done++; yield [""]; }
        done++;
        yield cellsOf(row.inner, shared);
      }
    } catch (e) {
      // A damaged file shows itself only while it is unpacked.
      const code = (e as { code?: unknown } | null)?.code;
      throw (typeof code === "string" && code.startsWith("Z_")) || e instanceof RangeError ? new XlsxProblem(NOT_EXCEL) : e;
    }
  }
  return { sheet: chosen?.name ?? "", rows: rows() };
}

/** A whole sheet at once, for small files and tests. */
export async function readXlsx(bytes: Uint8Array, maxRows: number): Promise<XlsxRead> {
  try {
    const book = await openXlsx(bytes, maxRows);
    const records: string[][] = [];
    for await (const row of book.rows) records.push(row);
    return { ok: true, records, sheet: book.sheet };
  } catch (e) {
    if (e instanceof XlsxProblem) return { ok: false, error: e.message };
    throw e;
  }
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
