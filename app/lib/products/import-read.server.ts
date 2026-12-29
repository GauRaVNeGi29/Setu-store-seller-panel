import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { CsvReader } from "./csv";
import { IMPORT_MAX_ROWS, ProductRows, type Group } from "./import-file.server";
import { rowMapper, type ColumnMap } from "./mapping";
import { XlsxProblem, openXlsx } from "./xlsx.server";
import { ensureTexts } from "../i18n/texts.server";
import { tr } from "../i18n/t";

/**
 * Reads an uploaded file into the rows of its import job.
 *
 * This is the one heavy step of an import: the largest file allowed unpacks
 * to a hundred megabytes and more. It runs in a program of its own
 * (import-reader.ts), not in the web server, and it goes through the file
 * piece by piece: a part is read, its products are written to the database,
 * and it is let go before the next part.
 *
 * It only fills the job's rows. Whether the job goes on is decided by the web
 * server from the answer (import-queue.server.ts), so a reader that dies
 * half-way leaves nothing but rows that the next reading replaces.
 */

export type ReadOutcome =
  | { ok: true; total: number; headers: string[]; notes: string[]; file: FileFacts }
  | { ok: false; error: string; /** the seller can match the columns by hand */ needsMapping?: boolean; file?: FileFacts };
/** What the matching page shows of the file as it was uploaded. */
export type FileFacts = { headers: string[]; sample: string[][]; rows: number };

/** A product of the file as it is kept on its row. */
export type Stored = {
  raw: string[][]; rows: number[]; derived: boolean; token: string;
  /** the vendor's product this row was matched to by SKU when the file was checked */ bySku?: string;
  /** why the rows could not be read as one product */ problem?: string;
  kind?: "new" | "update" | "unchanged"; outcome?: string; fields?: string[]; notices?: string[];
};

/** Products written to the database together: a few hundred, or fewer when they are long. */
const BATCH = 250, BATCH_CHARS = 1_500_000;
const SAMPLE_ROWS = 8, SAMPLE_CHARS = 300;

/** The file is not one the import can read; the message is for the seller. */
class Unreadable extends Error {}

/** The uploaded file, a part at a time. */
async function* fileParts(db: PrismaClient, jobId: string): AsyncGenerator<Buffer> {
  let n = 0;
  for (let p = await db.productImportPart.findUnique({ where: { jobId_n: { jobId, n } } }); p; p = await db.productImportPart.findUnique({ where: { jobId_n: { jobId, n } } })) {
    yield Buffer.from(p.bytes);
    n++;
  }
  if (n) return;
  // Uploaded before files were kept in parts.
  const old = await db.productImportUpload.findUnique({ where: { jobId }, select: { bytes: true } });
  if (!old?.bytes) throw new Unreadable(tr("The uploaded file is no longer kept. Upload it again."));
  yield Buffer.from(old.bytes);
}

/** The rows of an uploaded file, CSV or Excel, as text cells. */
async function* recordsOf(parts: AsyncIterable<Buffer>): AsyncGenerator<string[]> {
  const it = parts[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) return;
  const magic = first.value.subarray(0, 4).toString("latin1");

  if (magic === "PK\u0003\u0004") {
    // An Excel workbook (.xlsx): its first sheet is read. The list of its parts is at the end, so the packed file is needed whole.
    const all = [first.value];
    for (let n = await it.next(); !n.done; n = await it.next()) all.push(n.value);
    try {
      yield* (await openXlsx(Buffer.concat(all), IMPORT_MAX_ROWS)).rows;
    } catch (e) {
      throw e instanceof XlsxProblem ? new Unreadable(e.message) : e;
    }
    return;
  }
  if (magic === "\u00d0\u00cf\u0011\u00e0") throw new Unreadable(tr("This is an older Excel file (.xls). In Excel choose Save As and pick “Excel Workbook (.xlsx)” or “CSV UTF-8”, then upload that file."));

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const csv = new CsvReader();
  const text = (part?: Buffer) => {
    try {
      const t = part ? decoder.decode(part, { stream: true }) : decoder.decode();
      if (t.includes("\u0000")) throw new Unreadable(tr("This is not a CSV or Excel file."));
      return t;
    } catch (e) {
      if (e instanceof Unreadable) throw e;
      throw new Unreadable(tr("The file is not saved as UTF-8, so some letters would be lost. Upload the Excel workbook itself (.xlsx), or in Excel choose Save As and pick “CSV UTF-8”."));
    }
  };
  for (let n: IteratorResult<Buffer> = first; !n.done; n = await it.next()) {
    // A smaller piece at a time, so the rows given back together stay few.
    for (let i = 0; i < n.value.length; i += 256 * 1024) yield* csv.push(text(n.value.subarray(i, i + 256 * 1024)));
  }
  yield* csv.push(text(), true);
}

const asColumns = (v: unknown): ColumnMap[] | null => (Array.isArray(v) ? (v as ColumnMap[]) : null);

/** Reads the job's file and writes its products as the job's rows, in place of any that are there. */
export async function readUpload(db: PrismaClient, jobId: string): Promise<ReadOutcome> {
  const job = await db.productImportJob.findUnique({ where: { id: jobId }, select: { shop: true, mapping: true } });
  if (!job) return { ok: false, error: "This import was not found." };
  await ensureTexts(db, job.shop);
  await db.productImportRow.deleteMany({ where: { jobId } });

  let waiting: Group[] = [], chars = 0, position = 0;
  const write = async () => {
    const groups = waiting;
    waiting = []; chars = 0;
    if (!groups.length) return;
    await db.productImportRow.createMany({ data: groups.map((g) => ({
      jobId, position: ++position, firstLine: g.lines[0].row, handle: g.handle, title: g.title.slice(0, 255) || null, state: "waiting" as const,
      content: { raw: g.lines.map((l) => l.cells), rows: g.lines.map((l) => l.row), derived: g.derived, token: randomBytes(16).toString("hex"), ...(g.problem ? { problem: g.problem } : {}) } satisfies Stored,
    })) });
  };
  const products = new ProductRows((g) => { waiting.push(g); for (const l of g.lines) for (const c of l.cells) chars += c.length; });

  // Columns the seller matched by hand: each row is rewritten into the import's own layout before it is read.
  const columns = asColumns(job.mapping);
  const mapper = columns ? rowMapper(columns) : null;
  const file: FileFacts = { headers: [], sample: [], rows: 0 };
  const clip = (s: string) => Buffer.from(s.slice(0, SAMPLE_CHARS)).toString();
  let n = 0;
  try {
    for await (const cells of recordsOf(fileParts(db, jobId))) {
      if (n++ === 0) {
        file.headers = cells.map((h) => h.trim());
        products.push(mapper ? mapper.header : cells);
        continue;
      }
      file.rows++;
      if (file.sample.length < SAMPLE_ROWS && cells.some((c) => c.trim() !== "")) file.sample.push(cells.map(clip));
      products.push(mapper ? mapper.map(cells) : cells);
      if (waiting.length >= BATCH || chars >= BATCH_CHARS) await write();
    }
  } catch (e) {
    await db.productImportRow.deleteMany({ where: { jobId } });
    if (e instanceof Unreadable) return { ok: false, error: e.message };
    throw e;
  }
  const read = products.finish();
  if (!read.ok) {
    await db.productImportRow.deleteMany({ where: { jobId } });
    return { ok: false, error: read.error, ...(read.needsMapping ? { needsMapping: true, file } : {}) };
  }
  await write();
  return { ok: true, total: read.total, headers: read.headers, notes: read.notes, file };
}
