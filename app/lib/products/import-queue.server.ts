import { execFile, fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname, setPriority } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ImportJobState, PrismaClient, ProductImportJob } from "@prisma/client";
import { withConnections } from "../../db.server";
import { readUpload, type ReadOutcome } from "./import-read.server";
import { tr } from "../i18n/t";

/**
 * The part of an import that keeps it away from everything else the app does.
 *
 *  - A file is read by a program of its own (import-reader.ts) with its own
 *    memory limit. If a file brings it down, that import says so and nothing
 *    else notices.
 *  - One file is read at a time, the oldest first, whoever it belongs to.
 *    The others wait their turn; nothing is kept in memory for them, the
 *    list is the jobs in the database.
 *  - A job belongs to the running copy of the app that works on it, for a
 *    minute at a time ("lease"). When that copy stops, the next one finds the
 *    lease run out and takes the job over. Two copies that run side by side
 *    during an update never work on the same job.
 */

const LEASE_MS = 60_000;
/** This copy of the app. Every lease adds its own number, so that a step that ends never gives up what the next step has just taken. */
export const ME = `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}:`;
let leases = 0;
/** Free, run out, or held by this very copy (whose steps on one job follow each other). */
const mayTake = () => [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }, { leaseOwner: { startsWith: ME } }];

/** Memory the reader may use for its own objects, in MB. The largest file allowed needs well under half of it. */
const readerMb = () => Number(process.env.IMPORT_READER_MB) || 384;
/** A file that takes longer than this is given up on. */
const READER_MS = 10 * 60_000;
/** How often reading a file is begun before it is taken to be the file's fault. */
const READ_TRIES = 2;

/** The app is being stopped: jobs are left where they are, for the next copy. */
let stopping = false;
export const isStopping = () => stopping;

// --------------------------------------------------------------------------
// Whose job it is
// --------------------------------------------------------------------------

export type Lease = { /** another copy has taken the job over */ lost: boolean; release: () => Promise<void> };

/** Takes a job in one of these states, unless another copy of the app is at work on it. */
export async function takeJob(db: PrismaClient, jobId: string, states: ImportJobState[]): Promise<Lease | null> {
  if (stopping) return null;
  const owner = `${ME}${++leases}`;
  const until = () => new Date(Date.now() + LEASE_MS);
  const got = await db.productImportJob.updateMany({
    where: { id: jobId, state: { in: states }, OR: mayTake() },
    data: { leaseOwner: owner, leaseUntil: until() },
  });
  if (got.count === 0) return null;
  const lease: Lease = {
    lost: false,
    release: async () => {
      clearInterval(renew);
      await db.productImportJob.updateMany({ where: { id: jobId, leaseOwner: owner }, data: { leaseOwner: null, leaseUntil: null } }).catch(() => {});
    },
  };
  const renew = setInterval(() => {
    db.productImportJob.updateMany({ where: { id: jobId, leaseOwner: owner }, data: { leaseUntil: until() } })
      .then((r) => { if (r.count === 0) lease.lost = true; }, () => {}); // the database is away for a moment: the next one tries again
  }, LEASE_MS / 3);
  renew.unref?.();
  return lease;
}

/** Whether a program of this computer is still running. */
function alive(pid: number): boolean {
  if (pid === process.pid) return false; // the same number, given out again: this copy has only just started
  try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}
/** After a start: jobs held by a copy of the app that ran on this computer and is gone needn't wait for its minute to run out. */
export async function freeDeadLeases(db: PrismaClient): Promise<void> {
  try {
    const held = await db.productImportJob.findMany({ where: { leaseOwner: { startsWith: `${hostname()}:` }, NOT: { leaseOwner: { startsWith: ME } } }, select: { id: true, leaseOwner: true } });
    const dead = held.filter((j) => !alive(Number(j.leaseOwner?.slice(hostname().length + 1).split(":")[0])));
    // A file that was still arriving can't be finished any more.
    await db.productImportJob.deleteMany({ where: { id: { in: dead.map((j) => j.id) }, state: "receiving" } });
    for (const j of dead) await db.productImportJob.updateMany({ where: { id: j.id, leaseOwner: j.leaseOwner }, data: { leaseOwner: null, leaseUntil: null } });
  } catch { /* they run out by themselves */ }
}

// --------------------------------------------------------------------------
// The reader
// --------------------------------------------------------------------------

/** Died, was killed, or took too long. */
const CRASHED = "crashed" as const;
type Read = (db: PrismaClient, jobId: string, onStart: (stop: () => void) => void) => Promise<ReadOutcome | typeof CRASHED>;

/** The program to start: from the build, or while developing built now if its code has changed. */
async function readerProgram(): Promise<string> {
  const built = path.resolve("build/import-reader/import-reader.mjs");
  if (process.env.NODE_ENV === "production" && existsSync(built)) return built;
  await promisify(execFile)(process.execPath, [path.resolve("scripts/build-import-reader.mjs"), ".cache/import-reader", "--if-changed"], { env: { ...process.env, NODE_OPTIONS: "" }, windowsHide: true });
  return path.resolve(".cache/import-reader/import-reader.mjs");
}

/** Reads the file in a program of its own. */
export const readApart: Read = async (_db, jobId, onStart) => {
  let program: string;
  try { program = await readerProgram(); } catch (e) { console.error("[vendor-portal] the import reader could not be built", e); return CRASHED; }
  // NODE_OPTIONS: the web server's own memory settings are not the reader's.
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: withConnections(process.env.DATABASE_URL, 2), NODE_OPTIONS: "" };
  return new Promise((resolve) => {
    let answer: ReadOutcome | null = null;
    const child: ChildProcess = fork(program, [jobId], { env, execArgv: [`--max-old-space-size=${readerMb()}`], stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true });
    // The server comes first when there is work for only one of them.
    try { if (child.pid) setPriority(child.pid, 10); } catch { /* not allowed everywhere */ }
    const stop = () => { child.kill("SIGKILL"); };
    const tooLong = setTimeout(stop, READER_MS);
    onStart(stop);
    child.on("message", (m) => { answer = (m as { outcome: ReadOutcome }).outcome; });
    child.on("error", (e) => console.error("[vendor-portal] import reader could not be started", e));
    child.on("close", (code, signal) => {
      clearTimeout(tooLong);
      if (!answer) console.error(`[vendor-portal] import reader for ${jobId} ended without an answer (${signal ?? `code ${code}`})`);
      resolve(answer ?? CRASHED);
    });
    child.on("error", () => resolve(CRASHED));
  });
};

/** Tests read small files in place; the reader's own test starts the real program. */
const readHere: Read = (db, jobId) => readUpload(db, jobId);
let read: Read = process.env.IMPORT_READER === "here" ? readHere : readApart;
export const configureReader = (r: Read | null) => { read = r ?? (process.env.IMPORT_READER === "here" ? readHere : readApart); };

// --------------------------------------------------------------------------
// One file at a time
// --------------------------------------------------------------------------

/** What to do with a file once it is read: import.server.ts decides. Gives back why it was refused, or null. */
export type Settle = (db: PrismaClient, job: ProductImportJob, outcome: ReadOutcome) => Promise<string | null>;
type Reading = { jobId: string; stop: () => void };
let current: Reading | null = null;
let running: Promise<void> | null = null;
let again = false;
/** Requests that wait a moment for their file, to answer with the result. */
const waiting = new Map<string, ((error: string | null) => void)[]>();

/** Resolves when the file has been read: null, or why it was refused. */
export const whenRead = (jobId: string) => new Promise<string | null>((resolve) => { waiting.set(jobId, [...(waiting.get(jobId) ?? []), resolve]); });
export const noLongerWaiting = (jobId: string) => { waiting.delete(jobId); };
const tell = (jobId: string, error: string | null) => { for (const f of waiting.get(jobId) ?? []) f(error); waiting.delete(jobId); };

/** Stops reading a file its seller has cancelled. */
export function stopReading(jobId: string) { if (current?.jobId === jobId) current.stop(); }
/** Test hook: resolves when nothing is being read. */
export const readingSettled = async () => { while (running) await running; };

const nextUpload = (db: PrismaClient) => db.productImportJob.findFirst({
  where: { state: "reading", OR: mayTake() },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
});

/** Reads the files that are waiting, one after the other. Safe to call at any time. */
export function readUploads(db: PrismaClient, settle: Settle): void {
  again = true;
  running ??= (async () => {
    while (again && !stopping) {
      again = false;
      for (let job = await nextUpload(db); job && !stopping; job = await nextUpload(db)) await readOne(db, job, settle);
    }
  })()
    .catch((e) => console.error("[vendor-portal] reading uploads stopped; it is tried again within a minute", e))
    .finally(() => { running = null; current = null; });
}

async function readOne(db: PrismaClient, job: ProductImportJob, settle: Settle) {
  const lease = await takeJob(db, job.id, ["reading"]);
  if (!lease) { await new Promise((r) => setTimeout(r, 250)); return; }
  let error: string | null = null;
  try {
    let outcome: ReadOutcome | typeof CRASHED = CRASHED;
    if (job.readTries < READ_TRIES) {
      await db.productImportJob.update({ where: { id: job.id }, data: { readingSince: new Date(), readTries: { increment: 1 } } });
      let cancelled = false;
      current = { jobId: job.id, stop: () => { cancelled = true; } };
      outcome = await read(db, job.id, (stop) => {
        if (cancelled) stop();
        current = { jobId: job.id, stop };
      });
      current = null;
      // Being stopped is not the file's fault: the next copy of the app begins again.
      if (outcome === CRASHED && stopping) return void (await db.productImportJob.updateMany({ where: { id: job.id, state: "reading" }, data: { readingSince: null, readTries: { decrement: 1 } } }));
      if (outcome === CRASHED && job.readTries + 1 < READ_TRIES) return; // once more
    }
    error = await settle(db, job, outcome === CRASHED ? { ok: false, error: tr("This file could not be read. It may be damaged or too large. Save it again, or split it into smaller files, and upload that.") } : outcome);
    tell(job.id, error);
  } finally {
    await lease.release();
  }
}

/** The app is being stopped: whatever is being read or imported stops here, and is taken up by the next copy. */
export function stopJobs() {
  stopping = true;
  current?.stop();
}
