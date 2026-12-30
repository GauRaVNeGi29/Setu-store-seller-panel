/**
 * The program that reads one uploaded product file, started by the web
 * server for each file (import-queue.server.ts) and gone when it is done.
 *
 * It has its own memory limit, its own two database connections and a lower
 * priority than the web server. Whatever a file does to it, the store, the
 * seller panel, orders, mail and stock sync carry on.
 *
 * Built on its own by scripts/build-import-reader.mjs.
 */
import db from "../../db.server";
import { readUpload } from "./import-read.server";

// The web server has gone: nobody is waiting for the answer, and the file will be read again when it is back.
process.on("disconnect", () => process.exit(0));

readUpload(db, process.argv[2]).then(
  (outcome) => process.send?.({ outcome }, () => process.exit(0)),
  (e) => {
    console.error("[import reader]", e);
    process.exit(1);
  },
);
