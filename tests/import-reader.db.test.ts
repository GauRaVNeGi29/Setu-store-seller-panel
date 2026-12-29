import { readFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CsvReader, parseCsv } from "../app/lib/products/csv";
import { ProductRows, readImportRecords } from "../app/lib/products/import-file.server";
import { ME, configureReader, freeDeadLeases, readApart, readingSettled, takeJob } from "../app/lib/products/import-queue.server";
import { IMPORT_MAX_BYTES, configureImport, confirmImport, importSettled, listImports, loadImport, readImportFile, resumeImports, restartImport, startImport, startPostedImport, stopImport } from "../app/lib/products/import.server";
import { saveMapping } from "../app/lib/products/mapping.server";
import { configureProductAdmin, productAdmin } from "../app/lib/products/portal.server";
import { configureProductCalls, resetChannelCache } from "../app/lib/products/shopify.server";
import type { Me } from "../app/lib/products/vendor.server";
import { readXlsx, writeXlsx } from "../app/lib/products/xlsx.server";
import { enableVendor } from "../app/lib/vendors/vendors.server";
import { fakeProductStore } from "./helpers/fake-products";

/**
 * Imports kept apart from the rest of the app: files are read piece by piece,
 * in a program of their own, one at a time, and carry on by themselves after
 * a stop. Shopify is a stand-in.
 */
const db = new PrismaClient();
const shop = "seller-panel-dev.myshopify.com";
let store = fakeProductStore();
configureProductCalls({ pauseMs: 1 });

async function cleanup() {
  await db.vendorUser.deleteMany({ where: { shop } });
  await db.vendor.deleteMany({ where: { shop } });
  await db.auditLog.deleteMany({ where: { shop } });
}
beforeEach(async () => {
  await cleanup();
  store = fakeProductStore();
  configureProductAdmin(async () => store.graphql);
  resetChannelCache();
  configureReader(null);
  configureImport({});
});
afterAll(async () => { configureProductAdmin(null); configureReader(null); configureImport({}); await cleanup(); await db.$disconnect(); });

async function seller(vendorName: string): Promise<{ me: Me; scope: { shop: string; vendorId: string } }> {
  const vendor = await enableVendor(db, shop, vendorName, "test");
  const user = await db.vendorUser.create({ data: { shop, vendorId: vendor.id, email: `${vendorName.toLowerCase().replace(/\W/g, "")}@seller.example`, name: "Owner", role: "owner", status: "active" } });
  return { me: { shop, user, vendor } as unknown as Me, scope: { shop, vendorId: vendor.id } };
}
const lamps = (n: number, from = 1) => Buffer.from("Title,URL handle,Price,Status\r\n" + Array.from({ length: n }, (_, i) => `Lamp ${from + i},lamp-${from + i},10,draft`).join("\r\n"));
const jobOf = (id: string) => db.productImportJob.findUniqueOrThrow({ where: { id } });

describe("reading piece by piece", () => {
  it("gives the same rows wherever a CSV file is cut", () => {
    const text = '\uFEFFTitle,Note,Price\r\n"Lamp, ""old""","line one\r\nline two",10\n\n"",x\r"भारत ✓","""",""\r\nlast,"open';
    const whole = parseCsv(text);
    expect(whole).toEqual([["Title", "Note", "Price"], ['Lamp, "old"', "line one\r\nline two", "10"], ["", "x"], ["भारत ✓", '"', ""], ["last", "open"]]);
    for (let size = 1; size <= 9; size++) {
      const r = new CsvReader(), rows: string[][] = [];
      for (let i = 0; i < text.length; i += size) rows.push(...r.push(text.slice(i, i + size)));
      expect([...rows, ...r.push("", true)]).toEqual(whole);
    }
  });

  const sheet = (xml: string, more: Record<string, string> = {}) => zipSync({ "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'), "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${xml}</sheetData></worksheet>`), ...Object.fromEntries(Object.entries(more).map(([k, v]) => [k, strToU8(v)])) });

  it("an empty cell or row that only has a format doesn't move the values after it", async () => {
    const t = (ref: string, v: string) => `<c r="${ref}" t="str"><v>${v}</v></c>`;
    const book = await readXlsx(sheet(
      `<row r="1">${t("A1", "Title")}${t("B1", "SKU")}${t("C1", "Price")}</row><row r="2">${t("A2", "Lamp")}<c r="B2" s="3"/><c r="C2" s="4"><v>499</v></c></row><row r="3" ht="15" customHeight="1"/><row r="4">${t("A4", "Diya")}${t("B4", "D-1")}<c r="C4"><v>50</v></c></row>`), 100);
    expect(book).toMatchObject({ ok: true, records: [["Title", "SKU", "Price"], ["Lamp", "", "499"], [""], ["Diya", "D-1", "50"]] });
    // The same for an empty shared text.
    const strings = await readXlsx(sheet('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>', { "xl/sharedStrings.xml": '<sst><si><t xml:space="preserve"/></si><si><t>Price</t></si></sst>' }), 100);
    expect(strings.ok && strings.records).toEqual([["", "Price"]]);
  });

  it("reads a workbook far larger than one piece, and refuses one that is damaged or unpacks to too much", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => [`Item ${i}`, `नमस्ते ${"word ".repeat(40)}${i}`, "", String(i)]);
    const bytes = writeXlsx(rows);
    const back = await readXlsx(bytes, 5000);
    expect(back.ok && back.records.length).toBe(3000);
    expect(back.ok && back.records[2999]).toEqual(rows[2999]);

    const damaged = Buffer.from(bytes);
    damaged.fill(7, damaged.length >> 1, (damaged.length >> 1) + 2000);
    expect(await readXlsx(damaged, 5000)).toMatchObject({ ok: false, error: expect.stringContaining("could not be read") });
    expect(await readXlsx(Buffer.from(bytes).subarray(0, bytes.length - 500), 5000)).toMatchObject({ ok: false, error: expect.stringContaining("could not be read") });

    // 20 MB of nothing in a row that never ends, packed into 20 KB.
    const endless = sheet("<row>" + " ".repeat(20 * 1024 * 1024));
    expect(await readXlsx(endless, 5000)).toMatchObject({ ok: false, error: expect.stringContaining("too large to read") });
  });

  it("hands a product over as soon as it is complete, and doesn't carry one that has swallowed half the file", () => {
    const seen: string[] = [];
    const rows = new ProductRows((g) => { seen.push(`${g.handle}:${g.lines.length}`); });
    rows.push(["Title", "URL handle"]);
    rows.push(["A", "a"]); rows.push(["", "a"]);
    expect(seen).toEqual([]);
    rows.push(["B", "b"]);
    expect(seen).toEqual(["a:2"]);
    expect(rows.finish()).toMatchObject({ ok: true, total: 2 });
    expect(seen).toEqual(["a:2", "b:1"]);

    const huge = readImportRecords([["Title", "URL handle", "Description"], ["Big", "big", "x"], ...Array.from({ length: 6000 }, () => ["", "big", "y"]), ["Next", "next", "z"]]);
    if (!huge.ok) throw new Error(huge.error);
    expect(huge.groups.map((g) => [g.handle, g.lines.length, !!g.problem])).toEqual([["big", 1, true], ["next", 1, false]]);
    expect(huge.groups[0].problem).toContain("too many rows");
    const long = readImportFile(`Title,Description\r\nA,${"x".repeat(2_100_000)}\r\nB,fine\r\n`);
    expect(long.ok && long.groups.map((g) => [g.title, g.lines[0].cells[1].length, !!g.problem])).toEqual([["A", 300, true], ["B", 4, false]]);
  });
});

describe("the reader's own process", () => {
  it("reads CSV, Excel and hand-matched files there, with the same result as in place", async () => {
    const a = await seller("Ashnur");
    const files: [string, Buffer][] = [["lamps.csv", lamps(3)], ["lamps.xlsx", Buffer.from(writeXlsx(parseCsv(lamps(3).toString())))]];
    for (const [name, bytes] of files) {
      const results = [];
      for (const reader of [null, readApart]) {
        configureReader(reader);
        const r = await startImport(db, a.me, { name, bytes });
        if (!r.ok) throw new Error(r.error);
        await importSettled(r.jobId);
        const rows = await db.productImportRow.findMany({ where: { jobId: r.jobId }, orderBy: { position: "asc" } });
        results.push({ job: await loadImport(db, a.scope, r.jobId).then((j) => ({ state: j!.state, total: j!.total, notes: j!.notes, valid: j!.valid })), rows: rows.map((x) => [x.position, x.firstLine, x.handle, x.title, (x.content as { raw: string[][] }).raw]) });
        await db.productImportJob.delete({ where: { id: r.jobId } });
      }
      expect(results[1]).toEqual(results[0]);
      expect(results[0].job).toMatchObject({ state: "ready", total: 3, valid: 3 });
    }

    configureReader(readApart);
    // Its own column names, matched by hand; and a file that is refused, with the reason on the form and nothing left behind.
    const up = await startImport(db, a.me, { name: "own.csv", bytes: Buffer.from("Name,Cost\r\nLamp A,12\r\nLamp B,14\r\n") });
    expect(up).toMatchObject({ ok: true, mapping: true });
    const form = new FormData(); form.set("f0", "Title"); form.set("f1", "Price"); form.set("percent1", "10");
    const jobId = (up as { jobId: string }).jobId;
    expect(await saveMapping(db, a.me, jobId, form)).toEqual({ ok: true });
    await importSettled(jobId);
    expect((await loadImport(db, a.scope, jobId))!).toMatchObject({ state: "ready", total: 2, mapped: true });
    expect(((await db.productImportRow.findFirstOrThrow({ where: { jobId, position: 1 } })).content as { raw: string[][] }).raw).toEqual([["Lamp A", "13.20"]]);

    const before = await db.productImportJob.count();
    expect(await startImport(db, a.me, { name: "x.csv", bytes: Buffer.from("Title,Price\r\n") })).toEqual({ ok: false, error: "The file has a header row but no products." });
    expect(await db.productImportJob.count()).toBe(before);
  }, 60_000);

  it("a file that brings the reader down is tried once more, then refused; the app and the other sellers' files are untouched", async () => {
    const a = await seller("Ashnur"), u = await seller("Urban Store");
    let starts = 0;
    configureReader(async (d, jobId, onStart) => {
      const job = await jobOf(jobId);
      if (job.fileName !== "bad.csv") return readApart(d, jobId, onStart);
      starts++;
      return "crashed";
    });
    configureImport({ answerMs: 1 });
    const bad = await startImport(db, a.me, { name: "bad.csv", bytes: lamps(2) }), good = await startImport(db, u.me, { name: "good.csv", bytes: lamps(2, 50) });
    if (!bad.ok || !good.ok) throw new Error("not taken");
    await importSettled(bad.jobId); await importSettled(good.jobId);
    expect(starts).toBe(2);
    const refused = (await loadImport(db, a.scope, bad.jobId))!;
    expect(refused).toMatchObject({ state: "stopped", total: 0, canRestart: false, error: expect.stringContaining("could not be read") });
    expect(await restartImport(db, a.me, bad.jobId)).toMatchObject({ ok: false, error: expect.stringContaining("Upload it again") });
    expect((await loadImport(db, u.scope, good.jobId))!).toMatchObject({ state: "ready", valid: 2 });
  }, 60_000);

  it("when the reader runs out of its memory only the reader ends: the app goes on and reads the next file", async () => {
    const a = await seller("Ashnur");
    configureReader(readApart);
    configureImport({ answerMs: 60_000 });
    process.env.IMPORT_READER_MB = "4"; // too little for any file: Node itself ends the reader
    try {
      expect(await startImport(db, a.me, { name: "x.csv", bytes: lamps(5) })).toMatchObject({ ok: false, error: expect.stringContaining("could not be read") });
    } finally { delete process.env.IMPORT_READER_MB; }
    expect(await startImport(db, a.me, { name: "after.csv", bytes: lamps(1) })).toMatchObject({ ok: true });
  }, 60_000);
});

describe("the upload as it is posted", () => {
  const posted = (file: File | null, mode?: string) => { const f = new FormData(); if (file) f.set("file", file); if (mode) f.set("mode", mode); return new Request("https://portal.test/portal/products/import", { method: "POST", body: f }); };

  it("is written down in pieces while it arrives, and read from them; what is refused or breaks off leaves nothing", async () => {
    const a = await seller("Ashnur");
    // Three megabytes: three pieces and a bit, cut in the middle of rows and letters.
    const rows = ["Title,Description,Price,Status", ...Array.from({ length: 40 }, (_, i) => `Lamp ${i},"${"भारत, ".repeat(5500)}${i}",10,draft`)].join("\r\n");
    const r = await startPostedImport(db, a.me, posted(new File([rows], "big.csv"), "add_new"));
    if (!r.ok) throw new Error(r.error);
    await importSettled(r.jobId);
    expect(await db.productImportPart.count({ where: { jobId: r.jobId } })).toBe(Math.ceil(Buffer.byteLength(rows) / (1024 * 1024)));
    expect(await jobOf(r.jobId)).toMatchObject({ mode: "add_new", total: 40, fileName: "big.csv", leaseOwner: null });
    const last = await db.productImportRow.findFirstOrThrow({ where: { jobId: r.jobId, position: 40 } });
    expect((last.content as { raw: string[][] }).raw[0][1]).toBe(`${"भारत, ".repeat(5500)}39`);
    await db.productImportJob.deleteMany({});

    expect(await startPostedImport(db, a.me, posted(null, "overwrite"))).toEqual({ ok: false, error: "Choose a CSV or Excel file first." });
    expect(await startPostedImport(db, a.me, posted(new File([], "")))).toEqual({ ok: false, error: "Choose a CSV or Excel file first." });
    expect(await startPostedImport(db, a.me, posted(new File([], "empty.csv")))).toEqual({ ok: false, error: "The file is empty." });
    expect(await startPostedImport(db, a.me, posted(new File([lamps(1)], "a.csv"), "delete_all"))).toEqual({ ok: false, error: "Choose what to do with products you already have." });
    expect(await startPostedImport(db, a.me, posted(new File([Buffer.alloc(IMPORT_MAX_BYTES + 1, "a")], "a.csv")))).toMatchObject({ ok: false, error: expect.stringContaining("larger than 25 MB") });
    // The connection breaks while the file arrives.
    const whole = posted(new File([lamps(50)], "a.csv"), "add_new");
    const type = whole.headers.get("Content-Type")!, half = Buffer.from(await whole.arrayBuffer()).subarray(0, 400);
    expect(await startPostedImport(db, a.me, new Request("https://portal.test/x", { method: "POST", body: half, headers: { "Content-Type": type } }))).toEqual({ ok: false, error: "The file did not arrive whole. Try again." });
    expect(await startPostedImport(db, { ...a.me, user: { ...a.me.user, role: "staff", access: "view" } } as Me, posted(new File([lamps(1)], "a.csv")))).toMatchObject({ ok: false, error: expect.stringContaining("view access") });
    expect(await db.productImportJob.count({ where: a.scope })).toBe(0);
    expect(await db.productImportPart.count()).toBe(0);
  });

  it("while it arrives it is shown to nobody, and one that never finished arriving is cleared away", async () => {
    const a = await seller("Ashnur");
    const job = await db.productImportJob.create({ data: { ...a.scope, uploadedBy: "x", fileName: "half.csv", state: "receiving", leaseOwner: "gone:1:x", leaseUntil: new Date(Date.now() + 60_000), upload: { create: { sample: [] } } } });
    expect(await listImports(db, a.scope)).toEqual([]);
    expect(await loadImport(db, a.scope, job.id)).toBeNull();
    await resumeImports(db); // never taken for a file that is there
    expect((await jobOf(job.id)).state).toBe("receiving");
    // The seller tries again: the new file takes its place.
    expect(await startImport(db, a.me, { name: "new.csv", bytes: lamps(1) })).toMatchObject({ ok: true });
    expect(await db.productImportJob.count({ where: { id: job.id } })).toBe(0);
  });

  it("a file uploaded before files were kept in pieces is still read", async () => {
    const a = await seller("Ashnur");
    const job = await db.productImportJob.create({ data: { ...a.scope, uploadedById: a.me.user.id, uploadedBy: "x", fileName: "old.csv", state: "reading", upload: { create: { sample: [], bytes: new Uint8Array(lamps(2)) } } } });
    await resumeImports(db, a.scope);
    await importSettled(job.id);
    expect(await jobOf(job.id)).toMatchObject({ state: "ready", total: 2 });
  });
});

describe("one file at a time, and nothing forgotten", () => {
  it("files are read in the order they came, never two at once; the others are told they wait, without saying for whom", async () => {
    const sellers = await Promise.all(["Ashnur", "Urban Store", "Wear Zing"].map(seller));
    let now = 0, most = 0; const order: string[] = [];
    let open: () => void = () => {}; const gate = new Promise<void>((r) => { open = r; });
    const { readUpload } = await import("../app/lib/products/import-read.server");
    configureReader(async (d, jobId) => { now++; most = Math.max(most, now); order.push((await jobOf(jobId)).fileName); await gate; const r = await readUpload(d, jobId); now--; return r; });
    configureImport({ answerMs: 20 });
    const jobs: string[] = [];
    for (const [i, s] of sellers.entries()) { const r = await startImport(db, s.me, { name: `${i + 1}.csv`, bytes: lamps(1, i * 10 + 1) }); if (!r.ok) throw new Error(r.error); jobs.push(r.jobId); }
    expect(await loadImport(db, sellers[0].scope, jobs[0])).toMatchObject({ state: "reading", beingRead: true, ahead: 0 });
    expect(await loadImport(db, sellers[2].scope, jobs[2])).toMatchObject({ state: "reading", beingRead: false, ahead: 2 });
    expect(await loadImport(db, sellers[2].scope, jobs[0])).toBeNull();
    // A seller gets one place in the line.
    expect(await startImport(db, sellers[2].me, { name: "again.csv", bytes: lamps(1) })).toMatchObject({ ok: false, error: expect.stringContaining("still being read") });
    // One who cancels while waiting is passed over.
    expect(await stopImport(db, sellers[1].me, jobs[1])).toEqual({ ok: true });
    open();
    for (const j of jobs) await importSettled(j);
    expect(order).toEqual(["1.csv", "3.csv"]);
    expect(most).toBe(1);
    expect((await Promise.all(jobs.map(jobOf))).map((j) => j.state)).toEqual(["ready", "stopped", "ready"]);
    // The file of the cancelled one is still there: it can be taken up again.
    configureImport({});
    expect(await restartImport(db, sellers[1].me, jobs[1])).toEqual({ ok: true });
    await importSettled(jobs[1]);
    expect((await jobOf(jobs[1])).state).toBe("ready");
  });

  it("after a stop everything carries on by itself, at whatever step it was, and work another copy of the app holds is left alone", async () => {
    const a = await seller("Ashnur"), u = await seller("Urban Store"), w = await seller("Wear Zing");
    const up = async (s: typeof a, from: number) => { const r = await startImport(db, s.me, { name: "x.csv", bytes: lamps(3, from) }); if (!r.ok) throw new Error(r.error); await importSettled(r.jobId); return r.jobId; };
    const [reading, importing, held] = [await up(a, 1), await up(u, 10), await up(w, 20)];
    // As the app left them: one whose file was half read, one half imported, one that another running copy works on.
    await db.productImportJob.update({ where: { id: reading }, data: { state: "reading", total: 0, valid: 0, checked: 0, readTries: 1, readingSince: new Date(), leaseOwner: "gone:1:x", leaseUntil: new Date(Date.now() - 1000) } });
    await db.productImportJob.update({ where: { id: importing }, data: { state: "running", startedAt: new Date(), created: 1 } });
    await db.productImportRow.updateMany({ where: { jobId: importing, position: { gt: 1 } }, data: { state: "waiting" } });
    await db.productImportRow.updateMany({ where: { jobId: importing, position: 1 }, data: { state: "created" } });
    await db.productImportJob.update({ where: { id: held }, data: { state: "checking", leaseOwner: "other:1:x", leaseUntil: new Date(Date.now() + 60_000) } });

    await resumeImports(db); // what the clock does after a start; nobody has opened a page
    for (const j of [reading, importing, held]) await importSettled(j);
    expect(await jobOf(reading)).toMatchObject({ state: "ready", total: 3, valid: 3, leaseOwner: null });
    expect(await db.productImportRow.count({ where: { jobId: reading } })).toBe(3);
    expect(await jobOf(importing)).toMatchObject({ state: "done", created: 3, leaseOwner: null });
    expect([...store.products.values()].map((p) => p.title).sort()).toEqual(["Lamp 11", "Lamp 12"]);
    expect(await jobOf(held)).toMatchObject({ state: "checking", leaseOwner: "other:1:x" });

    // The other copy is gone: once its minute is over the job is free. One that ran on this computer is known to be gone at once.
    expect(await takeJob(db, held, ["checking"])).toBeNull();
    const { hostname } = await import("node:os");
    await db.productImportJob.update({ where: { id: held }, data: { leaseOwner: `${hostname()}:999999999:x` } });
    await freeDeadLeases(db);
    const lease = await takeJob(db, held, ["checking"]);
    expect(lease).not.toBeNull();
    await lease!.release();
    expect((await jobOf(held)).leaseUntil).toBeNull();
  });

  it("the check holds the job from the moment the file is read, and nobody else can take it", async () => {
    const a = await seller("Ashnur");
    let open: () => void = () => {}; const gate = new Promise<void>((r) => { open = r; });
    configureProductAdmin(async () => { await gate; return store.graphql; });
    const r = await startImport(db, a.me, { name: "x.csv", bytes: lamps(2) });
    if (!r.ok) throw new Error(r.error);
    await readingSettled();
    await new Promise((x) => setTimeout(x, 50));
    const during = await jobOf(r.jobId);
    expect(during.state).toBe("checking");
    expect(during.leaseOwner).toMatch(new RegExp(`^${ME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d+$`));
    expect(during.leaseUntil!.getTime()).toBeGreaterThan(Date.now() + 30_000);
    open();
    await importSettled(r.jobId);
    expect(await jobOf(r.jobId)).toMatchObject({ state: "ready", leaseOwner: null, leaseUntil: null });
  });

  it("two sellers importing at once share the work at Shopify instead of doubling it", async () => {
    const a = await seller("Ashnur"), u = await seller("Urban Store");
    const ids: [typeof a, string][] = [];
    for (const [s, from] of [[a, 1], [u, 100]] as const) { const r = await startImport(db, s.me, { name: "x.csv", bytes: lamps(8, from) }); if (!r.ok) throw new Error(r.error); await importSettled(r.jobId); ids.push([s, r.jobId]); }
    let now = 0, most = 0;
    configureProductAdmin(async () => (async (q: string, o?: { variables?: Record<string, unknown> }) => {
      if (!/SetuProductSet/.test(q)) return store.graphql(q, o);
      now++; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 15)); now--;
      return store.graphql(q, o);
    }) as typeof store.graphql);
    for (const [s, id] of ids) expect(await confirmImport(db, s.me, id)).toEqual({ ok: true });
    for (const [, id] of ids) await importSettled(id);
    expect((await Promise.all(ids.map(([, id]) => jobOf(id)))).map((j) => [j.state, j.created])).toEqual([["done", 8], ["done", 8]]);
    expect(most).toBeLessThanOrEqual(3);
    expect(most).toBeGreaterThan(1);
  });

  it("an import leaves half of Shopify's allowance to orders, stock and pages, which never wait for it", async () => {
    let left = 2000;
    configureProductAdmin(async () => (async () => ({ json: async () => ({ data: { ok: true }, extensions: { cost: { throttleStatus: { maximumAvailable: 2000, currentlyAvailable: left, restoreRate: 1000 } } } }) })) as unknown as typeof store.graphql);
    const job = await productAdmin(shop, { givesWay: true }), page = await productAdmin(shop);
    const time = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return performance.now() - t; };
    await job("query A { x }"); // plenty left
    expect(await time(() => job("query A { x }"))).toBeLessThan(50);
    left = 800;
    await page("query B { x }"); // someone else has used it up to 800
    expect(await time(() => page("query B { x }"))).toBeLessThan(50); // a page goes ahead
    expect(await time(() => job("query A { x }"))).toBeGreaterThan(150); // the import waits until it is back at 1,000
    expect(await (await job("query A { x }")).json()).toMatchObject({ data: { ok: true } });
  });
});

it("is built with the app", () => {
  expect(JSON.parse(readFileSync("package.json", "utf8")).scripts.build).toContain("build-import-reader.mjs");
});
