// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The approval example under "You hold the keys" is the app's own approval page, and it is only that while two things stay true. Both are
// facts about files, so they are held here without a browser. (scripts/compare-example-to-app.mjs is the other half: it draws the app's page
// and the example and compares every computed style; MAKING.md says how to run it.)
//
//  1. The example is drawn by the app's stylesheet and nothing else: its own stylesheet only imports the console's, and no site stylesheet
//     reaches the route. A second rule there, or a site stylesheet pulled in, is how the page stops being the app's.
//  2. The example's root layout puts on <html> and <body> what the console's root layout puts on them (fonts, classes, attributes), apart
//     from the theme. The console's layout cannot be imported (it reads cookies and wraps the page in providers) so the two files are compared.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

const APP = dirname(new URL(import.meta.url).pathname);
const SITE = join(APP, "..", "..");
const REPO = join(SITE, "..", "..");
const EXAMPLE = join(APP, "(example)");
const CONSOLE_GLOBALS = join(REPO, "apps", "console", "src", "app", "globals.css");
const CONSOLE_LAYOUT = join(REPO, "apps", "console", "src", "app", "layout.tsx");
const rel = (file: string) => relative(REPO, file);

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? filesUnder(join(dir, name)) : [join(dir, name)]));

const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Every module the file imports, exports from, or loads with import(): the string it names. */
const specifiers = (file: string): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) found.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return found;
};

const resolveSource = (from: string, specifier: string): string | undefined =>
  [specifier, `${specifier}.ts`, `${specifier}.tsx`].map((candidate) => resolve(dirname(from), candidate)).find((candidate) => existsSync(candidate) && statSync(candidate).isFile());

/** The stylesheets the route can load: every .css imported by a file under (example)/, and by any of the site's own files those import in turn. */
const stylesheetsReaching = (): { stylesheet: string; via: string }[] => {
  const found: { stylesheet: string; via: string }[] = [];
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of specifiers(file)) {
      if (!specifier.startsWith(".")) continue; // packages and the console's own files (the "@/" paths) bring the app's own styles
      const target = resolveSource(file, specifier);
      if (specifier.endsWith(".css")) found.push({ stylesheet: resolve(dirname(file), specifier), via: file });
      else if (target && target.startsWith(join(SITE, "src"))) walk(target);
    }
  };
  for (const file of filesUnder(EXAMPLE).filter((one) => /\.tsx?$/u.test(one))) walk(file);
  return found;
};

test("the example's stylesheet is the console's and nothing else: one import of it by path, and the scan of the console's sources", () => {
  const css = readFileSync(join(EXAMPLE, "example.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  const statements = css.split(";").map((part) => part.trim()).filter(Boolean);
  const imports = statements.filter((statement) => statement.startsWith("@import"));
  const sources = statements.filter((statement) => statement.startsWith("@source"));
  const others = statements.filter((statement) => !statement.startsWith("@import") && !statement.startsWith("@source"));
  assert.deepEqual(others, [], `(example)/example.css has a rule of its own. It may only import the console's stylesheet and say where to scan: a rule here is a place the example can differ from the app. Move the rule to the app's own stylesheet or drop it:\n${others.join(";\n")}`);
  assert.equal(imports.length, 1, "(example)/example.css must import the console's globals.css, once, and import nothing else");
  const target = /@import\s+["']([^"']+)["']\s*$/u.exec(imports[0]!)?.[1];
  assert.ok(target, `(example)/example.css has an @import that is not a plain path: ${imports[0]}`);
  assert.equal(resolve(EXAMPLE, target), CONSOLE_GLOBALS, `(example)/example.css imports ${target}, which is not ${rel(CONSOLE_GLOBALS)}. The example is drawn by the app's stylesheet.`);
  assert.ok(existsSync(CONSOLE_GLOBALS));
  assert.ok(sources.length >= 1, "(example)/example.css has no @source line: Tailwind then scans only the site, and the console's classes are not generated");
  for (const source of sources) {
    const where = /@source\s+["']([^"']+)["']\s*$/u.exec(source)?.[1];
    assert.ok(where, `(example)/example.css has an @source that is not a plain path: ${source}`);
    assert.ok(resolve(EXAMPLE, where).startsWith(join(REPO, "apps", "console", "src")), `@source ${where} scans something outside the console's sources, so it changes which of the app's classes are generated`);
  }
});

test("no site stylesheet reaches the example route: its layout and page load example.css and no other stylesheet", () => {
  const reached = stylesheetsReaching();
  const own = reached.filter(({ stylesheet }) => stylesheet === join(EXAMPLE, "example.css"));
  assert.equal(own.length, 1, "(example)/layout.tsx must import ./example.css, once, so the page has the app's stylesheet");
  assert.equal(rel(own[0]!.via), "apps/site/src/app/(example)/layout.tsx", "example.css is imported by the root layout of the route");
  const strangers = reached.filter(({ stylesheet }) => stylesheet !== join(EXAMPLE, "example.css"));
  assert.deepEqual(
    strangers.map(({ stylesheet, via }) => `${rel(via)} imports ${rel(stylesheet)}`),
    [],
    "A stylesheet other than example.css reaches the example route (the site's own globals.css, site.css and site-tokens.css belong to the (site) layout). Anything loaded here can restyle the app's page; remove the import, or the file that imports it from this route.",
  );
});

// ---- the root layouts ----

type Tag = { attributes: Map<string, string>; imports: Map<string, string>; importedFrom: Map<string, string> };

/** What the layout puts on <html> or <body>: each attribute's text, and, for every name the attributes use, the module it is imported from. */
const rootTag = (file: string, name: "html" | "body"): Tag => {
  const source = parse(file);
  const importedFrom = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) continue;
    const clause = statement.importClause;
    if (clause.name) importedFrom.set(clause.name.text, `${statement.moduleSpecifier.text}#default`);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const one of bindings.elements) importedFrom.set(one.name.text, `${statement.moduleSpecifier.text}#${(one.propertyName ?? one.name).text}`);
  }
  let found: ts.JsxOpeningLikeElement | undefined;
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText() === name) found = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(found, `${rel(file)} has no <${name}> element`);
  const attributes = new Map<string, string>();
  const imports = new Map<string, string>();
  for (const attribute of found.attributes.properties) {
    assert.ok(ts.isJsxAttribute(attribute), `${rel(file)}: <${name}> spreads props (${attribute.getText()}); spell the attributes out so they can be compared`);
    const value = attribute.initializer ? attribute.initializer.getText().replace(/\s+/gu, " ") : "(set)";
    attributes.set(attribute.name.getText(), value);
    const used = (node: ts.Node) => {
      if (ts.isIdentifier(node) && importedFrom.has(node.text)) imports.set(node.text, importedFrom.get(node.text)!);
      ts.forEachChild(node, used);
    };
    if (attribute.initializer) used(attribute.initializer);
  }
  return { attributes, imports, importedFrom };
};

const EXAMPLE_LAYOUT = join(EXAMPLE, "layout.tsx");
// The one attribute that cannot be the same text: the console reads the density from a cookie, which a static page has not got, so the example
// takes the default from the same function (see layout.tsx). Everything else on the two tags must be the same.
const DENSITY = "data-density";

for (const name of ["html", "body"] as const) {
  test(`the example's <${name}> has what the console's root layout gives <${name}>: the same attributes, with the same values, from the same fonts and helpers`, () => {
    const app = rootTag(CONSOLE_LAYOUT, name);
    const example = rootTag(EXAMPLE_LAYOUT, name);
    const bring = `Bring the console's <${name}> over to (example)/layout.tsx (apart from the theme, which the page takes from the page around it): ${rel(CONSOLE_LAYOUT)} is the source.`;
    assert.deepEqual([...example.attributes.keys()].sort(), [...app.attributes.keys()].sort(), `The attributes on <${name}> differ between the console (${[...app.attributes.keys()].join(", ") || "none"}) and the example (${[...example.attributes.keys()].join(", ") || "none"}). ${bring}`);
    for (const [attribute, value] of app.attributes) {
      if (attribute === DENSITY) continue;
      assert.equal(example.attributes.get(attribute), value, `<${name} ${attribute}> is ${value} in the console and ${example.attributes.get(attribute)} in the example. ${bring}`);
    }
    // The names those attributes use (the font objects, the class helper) must be the very same imports, so there is one definition of each.
    for (const [local, from] of app.imports) {
      assert.equal(example.imports.get(local), from, `<${name}> uses ${local} from ${from} in the console; in the example it is ${example.imports.get(local) ?? "not used"}. ${bring}`);
    }
    for (const local of example.imports.keys()) if (local !== "normalizeDensity") assert.ok(app.imports.has(local), `the example's <${name}> uses ${local}, which the console's <${name}> does not use. ${bring}`);
    if (app.attributes.has(DENSITY)) {
      assert.equal(example.importedFrom.get("normalizeDensity"), app.importedFrom.get("normalizeDensity"), `${DENSITY} on <${name}> must come from the same normalizeDensity in both layouts. ${bring}`);
      assert.match(example.attributes.get(DENSITY)!, /normalizeDensity\(undefined\)/u, `${DENSITY} on <${name}> in the example must be the default density, normalizeDensity(undefined) (a static page has no cookie to read). ${bring}`);
    }
  });
}
