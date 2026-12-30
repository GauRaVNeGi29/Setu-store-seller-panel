/**
 * What stands between the internet and the app when it is hosted: see
 * ../server.mjs, which starts it. Kept apart so it can be tested without a build.
 */
import { readdirSync } from "node:fs";
import compression from "compression";
import express from "express";
import morgan from "morgan";

const MB = 1024 * 1024;
/** Sign-in forms, storefront requests, tracking events. */
const SMALL = 1 * MB;
/** Shopify's product webhooks: a product can have 2,048 variants. */
const WEBHOOK = 8 * MB;
/** Pages where a signed-in person uploads: the largest file taken is an import of 25 MB. They check who is asking before they read. */
const UPLOAD = 27 * MB;
const limitOf = (path) =>
  /^\/(webhooks\/|sync\/webhooks)/.test(path) ? WEBHOOK : /^\/(app|portal\/products|portal\/profile)(\/|\.|$)/.test(path) ? UPLOAD : SMALL;

/**
 * Visitors of the store take turns. One Node process does everything: orders,
 * stock, mails, the sellers' pages and what each page view of the store asks
 * for. When more visitors come than it can serve, their requests would pile up
 * in front of everything else. So only a few are worked on at a time, and the
 * others wait here, outside; orders and sellers never stand behind them.
 *
 * Who has waited too long, or finds the line full, is answered with
 * `instead`: a store page is never held up by it.
 */
export function takingTurns({ seats, line, forMs }, instead) {
  let busy = 0;
  const waiting = new Set();
  const enter = (res, next) => {
    busy++;
    res.once("close", () => {
      busy--;
      const [first] = waiting; // a Set keeps the order of arrival
      if (first) first();
    });
    next();
  };
  return (req, res, next) => {
    if (busy < seats) return enter(res, next);
    if (waiting.size >= line) return instead(req, res);
    const leave = () => { waiting.delete(turn); clearTimeout(timer); res.off("close", gone); };
    const turn = () => { leave(); enter(res, next); };
    const gone = () => leave(); // the visitor left the page
    const timer = setTimeout(() => { leave(); instead(req, res); }, forMs);
    res.once("close", gone);
    waiting.add(turn);
  };
}

/** The store's script (setu-recs.js) gives a row four seconds; without products it keeps the row's fallback collection, or hides the row. */
const RECOMMENDATIONS = { seats: 6, line: 60, forMs: 2000 };
/** What visitors did. Nobody waits for the answer, so these may wait longer. */
const EVENTS = { seats: 3, line: 2000, forMs: 30_000 };

morgan.token("path", (req) => req.originalUrl.split("?")[0]);

function topFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => `/${f.name}`);
  } catch {
    return []; // no build here (tests)
  }
}

/** Everything in front of the app. `handler` answers what isn't a file. */
export function createApp(handler, { log = true, turns = {} } = {}) {
  const app = express();
  app.disable("x-powered-by");
  // The host's proxy says in X-Forwarded-Proto whether the visitor came over https.
  app.set("trust proxy", true);

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  });

  app.use(compression());
  app.use("/assets", express.static("build/client/assets", { immutable: true, maxAge: "1y" }));
  // The other files lie at the top (the icons). Only their names are looked up on disk, not every address someone asks for.
  const files = new Set(topFiles("build/client"));
  const serve = express.static("build/client");
  app.use((req, res, next) => (files.has(req.path) ? serve(req, res, next) : next()));

  if (log) app.use(morgan(":method :path :status :response-time ms", { skip: (req) => req.path === "/healthz" }));

  app.use((req, res, next) => {
    const limit = limitOf(req.path);
    // Upload pages say themselves, in words, that a file is too large.
    if (limit !== UPLOAD && Number(req.headers["content-length"] ?? 0) > limit) {
      res.set("Connection", "close").status(413).type("text/plain").send("Too large");
      return;
    }
    // The length can be left out or passed over, so what really arrives is counted too.
    let got = 0;
    const push = req.push;
    req.push = function (chunk, encoding) {
      if (chunk) got += chunk.length;
      if (got > limit) {
        req.destroy(new Error(`Request body over ${limit / MB} MB refused`));
        return false;
      }
      return push.call(this, chunk, encoding);
    };
    next();
  });

  app.use("/proxy/recs", takingTurns(turns.recommendations ?? RECOMMENDATIONS, (_req, res) => res.status(503).set("Cache-Control", "no-store").json({ request_id: null, sections: [] })));
  app.use("/api/events", takingTurns(turns.events ?? EVENTS, (_req, res) => res.status(204).set("Access-Control-Allow-Origin", "*").set("Connection", "close").end()));

  app.all("*", handler);
  return app;
}
