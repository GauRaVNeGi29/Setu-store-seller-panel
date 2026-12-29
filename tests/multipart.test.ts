import { describe, expect, it } from "vitest";
import { BrokenForm, fieldText, formParts } from "../app/lib/files/multipart.server";

/** Forms with files, read while they arrive (app/lib/files/multipart.server.ts). */
const cut = (bytes: Buffer, size: number) => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += size) c.enqueue(new Uint8Array(bytes.subarray(i, i + size))); c.close(); } });
const post = (body: BodyInit, type?: string) => new Request("https://portal.test/x", { method: "POST", body, ...(type ? { headers: { "Content-Type": type } } : {}), duplex: "half" } as RequestInit);
async function read(request: Request) {
  const out: [string, string | null, string][] = [];
  for await (const p of formParts(request)) { const all: Buffer[] = []; for await (const b of p.body) all.push(b); out.push([p.name, p.fileName, Buffer.concat(all).toString("latin1")]); }
  return out;
}

describe("forms with files", () => {
  it("gives every field and file as it was posted, however the form is cut into pieces", async () => {
    const tricky = Buffer.concat([Buffer.from("\r\n--\r\n--not the end\r\n-"), Buffer.from([0, 255, 13, 10]), Buffer.from("----\r\n")]);
    const form = new FormData();
    form.set("file", new File([tricky], 'price "list" भारत.csv', { type: "text/csv" }));
    form.set("empty", new File([], "nothing.csv"));
    form.set("mode", "add_new");
    form.set("note", "नमस्ते\r\ntwo lines");
    const sent = post(form), type = sent.headers.get("Content-Type")!, bytes = Buffer.from(await sent.arrayBuffer());
    const whole = await read(post(cut(bytes, bytes.length), type));
    expect(whole).toEqual([["file", 'price "list" भारत.csv', tricky.toString("latin1")], ["empty", "nothing.csv", ""], ["mode", null, "add_new"], ["note", null, Buffer.from("नमस्ते\r\ntwo lines").toString("latin1")]]);
    for (const size of [1, 2, 3, 7, 64]) expect(await read(post(cut(bytes, size), type))).toEqual(whole);
    // A part nobody reads is passed over.
    const names: string[] = [];
    for await (const p of formParts(post(cut(bytes, 5), type))) names.push(p.name === "mode" ? await fieldText(p.body) : p.name);
    expect(names).toEqual(["file", "empty", "add_new", "note"]);
    // Cut off on the way.
    for (const end of [10, bytes.length >> 1, bytes.length - 6]) await expect(read(post(cut(bytes.subarray(0, end), 50), type))).rejects.toBeInstanceOf(BrokenForm);
  });

  it("refuses what isn't such a form", async () => {
    await expect(read(post("a=1", "application/x-www-form-urlencoded"))).rejects.toBeInstanceOf(BrokenForm);
    await expect(read(post(`--b\r\n${"x".repeat(20_000)}`, "multipart/form-data; boundary=b"))).rejects.toBeInstanceOf(BrokenForm);
    expect(await read(post("--b--\r\n", "multipart/form-data; boundary=b"))).toEqual([]);
  });
});
