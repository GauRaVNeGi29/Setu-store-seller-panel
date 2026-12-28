import type { AddressInfo } from "node:net";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../server/app.mjs";

/** The hosted server's own rules (server/app.mjs), with a stand-in for the app that reads the body and says what it was given. */
type Req = http.IncomingMessage & { protocol: string };
let reached: string[] = [];
const app = createApp((req: Req, res: http.ServerResponse) => {
  reached.push(req.url!);
  let n = 0;
  req.on("data", (c: Buffer) => { n += c.length; });
  req.on("error", () => {});
  req.on("end", () => res.end(JSON.stringify({ bytes: n, protocol: req.protocol })));
}, { log: false });

let server: http.Server;
beforeAll(async () => { server = app.listen(0); await new Promise((r) => server.once("listening", r)); });
afterAll(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));

/** `chunked`: sent in pieces without saying how long it is. */
function send(path: string, bytes: number, o: { chunked?: boolean; headers?: Record<string, string> } = {}): Promise<{ status: number | string; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((done) => {
    const req = http.request({ port: (server.address() as AddressInfo).port, path, method: "POST", headers: { ...(o.chunked ? {} : { "Content-Length": bytes }), ...o.headers } }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", (e) => done({ status: (e as NodeJS.ErrnoException).code ?? "error", headers: {}, body: "" }));
    const piece = Buffer.alloc(256 * 1024, "a");
    let left = bytes;
    const more = () => {
      while (left > 0) {
        const n = Math.min(left, piece.length);
        left -= n;
        if (!req.write(piece.subarray(0, n))) { req.once("drain", more); return; }
      }
      req.end();
    };
    more();
  });
}
const MB = 1024 * 1024;

describe("the hosted server", () => {
  it("refuses a large body on a public address before the app sees it", async () => {
    for (const path of ["/portal/login", "/portal/signup.data", "/api/events", "/proxy/reviews"]) {
      reached = [];
      const r = await send(path, 3 * MB);
      expect([413, "ECONNRESET", "EPIPE"], path).toContain(r.status);
      expect(reached, path).toEqual([]);
    }
  });

  it("counts what arrives when the length isn't given, and cuts it off at the limit", async () => {
    for (const [path, size] of [["/portal/login", 3], ["/webhooks/products", 10], ["/portal/products/import", 30]] as const) {
      expect((await send(path, size * MB, { chunked: true })).status, path).toMatch(/ECONNRESET|EPIPE/);
    }
  });

  it("lets through what each address needs: a form, a large product webhook, an import of 25 MB", async () => {
    for (const [path, size] of [["/portal/login", 0.5], ["/webhooks/products", 6], ["/portal/products/import.data", 25], ["/portal/profile", 20], ["/app/products", 5]] as const) {
      expect(JSON.parse((await send(path, size * MB)).body).bytes, path).toBe(size * MB);
      expect(JSON.parse((await send(path, size * MB, { chunked: true })).body).bytes, path).toBe(size * MB);
    }
  });

  it("knows a visitor came over https from what the host's proxy says, and tells browsers to stay on it", async () => {
    const over = await send("/portal/login", 1, { headers: { "X-Forwarded-Proto": "https" } });
    expect(JSON.parse(over.body).protocol).toBe("https");
    expect(over.headers["strict-transport-security"]).toBe("max-age=31536000");
    const plain = await send("/portal/login", 1);
    expect(JSON.parse(plain.body).protocol).toBe("http");
    expect(plain.headers["strict-transport-security"]).toBeUndefined();
    expect(plain.headers["x-content-type-options"]).toBe("nosniff");
    expect(plain.headers["x-powered-by"]).toBeUndefined();
  });
});
