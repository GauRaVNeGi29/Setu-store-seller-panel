/* eslint-env node */
/**
 * The web server of the hosted app (`npm start`, and the Docker image). Not
 * used by `npm run dev`. It does what react-router-serve does (static files,
 * compression, the app) and what a server open to the internet also needs:
 *
 *  - Request bodies have a limit. Without one, a single large request to any
 *    public address, signed in or not, fills the server's memory.
 *  - Behind the host's https proxy the app sees each request as https, the
 *    way the visitor sent it. React Router compares that with the page a form
 *    came from and refuses the form when they differ.
 *  - The access log leaves out what follows "?": password and invitation
 *    links carry their one-time code there.
 *  - A stop signal lets requests and background work finish first.
 */
import { createRequestHandler } from "@react-router/express";
import { createApp } from "./server/app.mjs";

process.env.NODE_ENV ??= "production";
const build = await import("./build/server/index.js");

const port = Number(process.env.PORT) || 3000;
const server = createApp(createRequestHandler({ build, mode: process.env.NODE_ENV })).listen(port, () => console.log(`[setu] listening on ${port}`));
// Longer than any host's proxy keeps its connections open; Node's 5 seconds makes proxies answer 502 now and then.
server.keepAliveTimeout = 125_000;
server.headersTimeout = 130_000;

// A background job that fails without being caught is a fault to read about in the log, not a reason to stop serving everyone.
process.on("unhandledRejection", (e) => console.error("[setu] unhandled failure:", e));

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    console.log(`[setu] ${signal}: finishing what is under way`);
    // Node ends by itself once the last request and the last queued order are done.
    server.close();
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 20_000).unref();
  });
}
