/* eslint-env node */
/**
 * Builds the program that reads uploaded product files
 * (app/lib/products/import-reader.ts) into one file Node can start.
 *
 *   node scripts/build-import-reader.mjs                       into build/import-reader, as part of `npm run build`
 *   node scripts/build-import-reader.mjs .cache/import-reader --if-changed
 *                                                              while developing: the app does this itself when a file is uploaded
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "import-reader.mjs";
/** What the program is made of. */
const SOURCES = ["app/lib/products", "app/lib/i18n", "app/db.server.ts"];

const changedAt = (p) => {
  const s = statSync(p);
  return s.isDirectory() ? Math.max(...readdirSync(p).map((f) => changedAt(path.join(p, f)))) : s.mtimeMs;
};

const [dir = "build/import-reader", flag] = process.argv.slice(2);
const outDir = path.join(ROOT, dir), out = path.join(outDir, NAME);
if (flag !== "--if-changed" || !existsSync(out) || statSync(out).mtimeMs <= Math.max(...SOURCES.map((s) => changedAt(path.join(ROOT, s))))) {
  await build({
    root: ROOT, configFile: false, logLevel: "error", mode: "production", publicDir: false,
    build: {
      ssr: path.join(ROOT, "app/lib/products/import-reader.ts"), outDir, emptyOutDir: true, target: "node22", minify: false,
      rollupOptions: { output: { entryFileNames: NAME, format: "es", inlineDynamicImports: true } },
    },
  });
  console.log(`import reader built: ${path.relative(ROOT, out)}`);
}
