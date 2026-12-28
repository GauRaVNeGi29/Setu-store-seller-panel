/**
 * What stands between the internet and the app when it is hosted: see
 * ../server.mjs, which starts it. Kept apart so it can be tested without a build.
 */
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

morgan.token("path", (req) => req.originalUrl.split("?")[0]);

/** Everything in front of the app. `handler` answers what isn't a file. */
export function createApp(handler, { log = true } = {}) {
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
  app.use(express.static("build/client"));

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

  app.all("*", handler);
  return app;
}
