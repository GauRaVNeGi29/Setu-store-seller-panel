/**
 * Reads a posted form with files while it arrives.
 *
 * request.formData() first gathers the whole form in memory, several times
 * over; for a file of 25 MB that is hundreds of megabytes, and the server
 * answers nobody while it copies them. Here each field and file is handed over
 * in the pieces it comes in.
 */

export type FormPart = { name: string; /** null for an ordinary field; "" when no file was chosen */ fileName: string | null; body: AsyncGenerator<Buffer> };
/** The form ended too soon or isn't one. */
export class BrokenForm extends Error {}

const MAX_HEAD = 16 * 1024;
const attribute = (head: string, name: string) => {
  const m = new RegExp(`content-disposition:[^\\r\\n]*[;\\s]${name}="([^"\\r\\n]*)"`, "i").exec(head);
  return m ? m[1].replace(/%22/g, '"').replace(/%0D/gi, "\r").replace(/%0A/gi, "\n") : null;
};

/** The parts of the form, in the order they were posted. Read each body to its end, or not at all, before taking the next. */
export async function* formParts(request: Request): AsyncGenerator<FormPart> {
  const m = /^multipart\/form-data\s*;.*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(request.headers.get("Content-Type") ?? "");
  if (!m || !request.body) throw new BrokenForm();
  const mark = Buffer.from(`\r\n--${m[1] ?? m[2]}`);
  const source = (request.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  let held: Buffer = Buffer.from("\r\n"); // the first mark has no line before it
  const more = async () => {
    const n = await source.next();
    if (n.done) throw new BrokenForm();
    const piece = Buffer.from(n.value.buffer, n.value.byteOffset, n.value.byteLength);
    held = held.length ? Buffer.concat([held, piece]) : piece;
  };
  /** What comes before the next mark; the mark itself is taken away. */
  async function* untilMark(): AsyncGenerator<Buffer> {
    for (;;) {
      const at = held.indexOf(mark);
      if (at >= 0) {
        const last = held.subarray(0, at);
        held = held.subarray(at + mark.length);
        if (last.length) yield last;
        return;
      }
      // The end may be the beginning of a mark: it waits for what follows.
      const sure = held.length - mark.length + 1;
      if (sure > 0) { const piece = held.subarray(0, sure); held = held.subarray(sure); yield piece; }
      await more();
    }
  }
  const drain = async (body: AsyncGenerator<Buffer>) => { for (let n = await body.next(); !n.done; n = await body.next()); };

  await drain(untilMark());
  for (;;) {
    while (held.length < 2) await more();
    if (held[0] === 0x2d && held[1] === 0x2d) return; // "--": the end of the form
    let end: number;
    while ((end = held.indexOf("\r\n\r\n")) < 0) { if (held.length > MAX_HEAD) throw new BrokenForm(); await more(); }
    const head = held.subarray(0, end).toString("utf8");
    held = held.subarray(end + 4);
    const body = untilMark();
    yield { name: attribute(head, "name") ?? "", fileName: attribute(head, "filename"), body };
    await drain(body);
  }
}

/** The text of an ordinary field; what is beyond `max` bytes is dropped. */
export async function fieldText(body: AsyncGenerator<Buffer>, max = 1000): Promise<string> {
  const kept: Buffer[] = [];
  let size = 0;
  for await (const piece of body) { if (size < max) kept.push(piece); size += piece.length; }
  return Buffer.concat(kept).subarray(0, max).toString("utf8");
}
