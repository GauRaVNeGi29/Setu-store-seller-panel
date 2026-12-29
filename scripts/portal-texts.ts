/**
 * Builds the list of the Vendor Panel's written texts by reading the code.
 *
 *   npm run texts          writes app/lib/i18n/catalog.json
 *
 * Every tr("…") and tm("…") in the files below becomes one entry. The
 * Language / Translations page of the app shows the list; a test fails when
 * the saved list is behind the code, so it cannot be forgotten.
 *
 * A new file that uses tr() must be added to WHERE below, so its texts land in
 * the right section of the page.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_FILE = path.join(ROOT, "app/lib/i18n/catalog.json");

export type CatalogEntry = { key: string; section: string; group: string; text: string };
export type Catalog = { sections: { id: string; title: string; about: string }[]; entries: CatalogEntry[] };

/** The sections of the page, in the order they are shown. */
export const SECTIONS = [
  { id: "menu", title: "Menu and layout", about: "The side menu, the top bar on phones and the page frame." },
  { id: "dashboard", title: "Dashboard", about: "The home page: sales, what to ship, the brand card and the charts." },
  { id: "orders", title: "Orders", about: "My orders, an order's page and the What to ship pick list." },
  { id: "products", title: "Products", about: "The product list, the product form and its messages." },
  { id: "bulk", title: "Bulk edit", about: "The bulk editor sheet and Add several products." },
  { id: "import", title: "Import and export", about: "Uploading a product file, matching its columns, the import report and the export." },
  { id: "earnings", title: "Earnings", about: "The earnings page and the commission history." },
  { id: "reviews", title: "Reviews", about: "The reviews page." },
  { id: "account", title: "Profile / Account", about: "My brand (seller, business and brand details) and the Team page." },
  { id: "signin", title: "Login / Registration", about: "Sign in, registration, passwords, the under-review page and the seller terms pages." },
  { id: "shared", title: "Shared text", about: "Wording used in more than one part of the Vendor Panel, such as statuses, form parts and common buttons." },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

/** Which section and group each file's texts belong to. */
const WHERE: Record<string, [SectionId, string]> = {
  "root.tsx": ["shared", "When a page can't be shown"],
  "routes/portal.tsx": ["menu", "Menu and page frame"],
  "routes/portal._index.tsx": ["dashboard", "Dashboard page"],
  "lib/portal/charts.tsx": ["dashboard", "Charts"],
  "lib/portal/dashboard.server.ts": ["dashboard", "Charts"],
  "lib/portal/ranges.ts": ["dashboard", "Periods"],
  "routes/portal.orders._index.tsx": ["orders", "My orders"],
  "routes/portal.orders.$orderId.tsx": ["orders", "Order page"],
  "routes/portal.ship.tsx": ["orders", "What to ship"],
  "routes/portal.products._index.tsx": ["products", "Product list"],
  "routes/portal.products.$productId.tsx": ["products", "Product page"],
  "routes/portal.products.new.tsx": ["products", "Product page"],
  "routes/portal.products.upload.tsx": ["products", "Pictures"],
  "routes/portal.products.categories.tsx": ["products", "Product form"],
  "lib/products/form-ui.tsx": ["products", "Product form"],
  "lib/products/rules.ts": ["products", "Statuses and status changes"],
  "lib/products/portal.server.ts": ["products", "Product list"],
  "lib/products/vendor.server.ts": ["products", "Messages when saving a product"],
  "routes/portal.products.edit.tsx": ["bulk", "Bulk editor"],
  "routes/portal.products.add-several.tsx": ["bulk", "Add several products"],
  "lib/products/grid.ts": ["bulk", "Bulk editor columns"],
  "lib/products/bulk.server.ts": ["bulk", "Messages"],
  "routes/portal.products.import._index.tsx": ["import", "Import page"],
  "routes/portal.products.import.$jobId.tsx": ["import", "An import's page"],
  "routes/portal.products.import.$jobId_.map.tsx": ["import", "Matching columns"],
  "routes/portal.products.import.$jobId_.errors.tsx": ["import", "An import's page"],
  "routes/portal.products.export.tsx": ["import", "Export"],
  "lib/products/mapping.ts": ["import", "Matching columns"],
  "lib/products/mapping.server.ts": ["import", "Messages when matching columns"],
  "lib/products/import-file.server.ts": ["import", "Messages when checking and importing a file"],
  "lib/products/import-read.server.ts": ["import", "Messages when checking and importing a file"],
  "lib/products/import-queue.server.ts": ["import", "Messages when checking and importing a file"],
  "lib/products/import.server.ts": ["import", "Messages when checking and importing a file"],
  "routes/portal.earnings.tsx": ["earnings", "Earnings page"],
  "routes/portal.reviews.tsx": ["reviews", "Reviews page"],
  "lib/portal/stars.tsx": ["reviews", "Reviews page"],
  "routes/portal.profile.tsx": ["account", "My brand"],
  "routes/portal.team.tsx": ["account", "Team"],
  "lib/vendors/fields.ts": ["account", "Field names"],
  "lib/vendors/values.ts": ["account", "Messages"],
  "lib/vendors/shipping.ts": ["account", "Messages"],
  "lib/vendors/team.server.ts": ["account", "Messages"],
  "lib/files/rules.ts": ["account", "Documents and pictures"],
  "lib/files/files.server.ts": ["account", "Documents and pictures"],
  "routes/portal_.login.tsx": ["signin", "Sign in"],
  "routes/portal_.signup.tsx": ["signin", "Registration"],
  "routes/portal_.forgot.tsx": ["signin", "Passwords"],
  "routes/portal_.reset.tsx": ["signin", "Passwords"],
  "routes/portal_.pending.tsx": ["signin", "Account under review"],
  "routes/portal_.terms.tsx": ["signin", "Seller terms"],
  "routes/portal_.terms_.accept.tsx": ["signin", "Seller terms"],
  "routes/portal_.view.tsx": ["signin", "Team view link"],
  "lib/portal/auth.server.ts": ["signin", "Messages"],
  "lib/portal/captcha.server.ts": ["signin", "Messages"],
  "lib/portal/ui.tsx": ["shared", "Form parts and statuses"],
};

const slug = (text: string) =>
  text.toLowerCase().replace(/\{[a-z0-9]+\}/gi, " ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 7).join("_").slice(0, 56).replace(/_+$/, "") || "text";

function filesWithText(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "i18n") filesWithText(p, out); }
    else if (/\.tsx?$/.test(e.name) && /\b(tr|tm)\(/.test(fs.readFileSync(p, "utf8"))) out.push(p);
  }
  return out;
}

export function buildCatalog(): Catalog {
  const app = path.join(ROOT, "app");
  const found = new Map<string, { sections: Set<SectionId>; group: string; order: number }>();
  const problems: string[] = [];
  let order = 0;
  for (const file of filesWithText(app).sort()) {
    const rel = path.relative(app, file).replace(/\\/g, "/");
    const src = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const calls: { fn: string; arg: ts.Expression | undefined; node: ts.Node }[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === "tr" || n.expression.text === "tm")) calls.push({ fn: n.expression.text, arg: n.arguments[0], node: n });
      ts.forEachChild(n, visit);
    };
    visit(src);
    if (!calls.length) continue;
    const where = WHERE[rel];
    if (!where) { problems.push(`${rel} uses tr() but is not listed in WHERE in scripts/portal-texts.mts.`); continue; }
    const at = (n: ts.Node) => `${rel}:${src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1}`;
    const add = (text: string, n: ts.Node) => {
      if (!text.trim()) return void problems.push(`${at(n)}: an empty text.`);
      if (text !== text.trim()) problems.push(`${at(n)}: "${text}" starts or ends with a space. Keep spaces outside tr().`);
      const e = found.get(text) ?? { sections: new Set<SectionId>(), group: where[1], order: order++ };
      e.sections.add(where[0]);
      found.set(text, e);
    };
    const take = (e: ts.Expression | undefined, n: ts.Node, fn: string): void => {
      if (!e) return void problems.push(`${at(n)}: ${fn}() without a text.`);
      if (ts.isParenthesizedExpression(e)) return take(e.expression, n, fn);
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return add(e.text, n);
      // tr(one ? "A" : "B"): both are texts
      if (ts.isConditionalExpression(e)) { take(e.whenTrue, n, fn); take(e.whenFalse, n, fn); return; }
      // tr(CONSTANT) or tr(row.label): a text marked elsewhere with tm() or written in a getter
      if (fn === "tr" && (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e))) return;
      problems.push(`${at(n)}: the text of ${fn}() must be written out as a plain string.`);
    };
    for (const c of calls) {
      take(c.arg, c.node, c.fn);
      // tr() while the file loads would fix the built-in text for good: the team's wording is not known yet.
      let inside = false;
      for (let p = c.node.parent; p; p = p.parent) if (ts.isFunctionLike(p)) { inside = true; break; }
      if (c.fn === "tr" && !inside) problems.push(`${at(c.node)}: tr() runs while the file loads. Use a getter, or tm() here and tr() where the text is shown.`);
    }
  }
  if (problems.length) throw new Error(`The Vendor Panel's texts could not be listed:\n  ${problems.join("\n  ")}`);

  const taken = new Set<string>();
  const entries: CatalogEntry[] = [...found.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([text, e]) => {
      const section: SectionId = e.sections.size > 1 ? "shared" : [...e.sections][0];
      const base = `${section}.${slug(text)}`;
      let key = base;
      for (let k = 2; taken.has(key); k++) key = `${base}_${k}`;
      taken.add(key);
      return { key, section, group: e.sections.size > 1 ? "Used in more than one place" : e.group, text };
    });
  const rank = new Map(SECTIONS.map((s, i) => [s.id as string, i]));
  entries.sort((a, b) => rank.get(a.section)! - rank.get(b.section)!);
  return { sections: SECTIONS.map((s) => ({ ...s })), entries };
}

export const catalogText = (c: Catalog) => JSON.stringify(c, null, 1) + "\n";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const c = buildCatalog();
  fs.writeFileSync(CATALOG_FILE, catalogText(c));
  const per = c.sections.map((s) => `${s.title} ${c.entries.filter((e) => e.section === s.id).length}`).join(", ");
  console.log(`${c.entries.length} texts written to ${path.relative(ROOT, CATALOG_FILE)} (${per}).`);
}
