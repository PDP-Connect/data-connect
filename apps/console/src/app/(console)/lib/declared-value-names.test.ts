// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every value the dependency declares for a way (where it can be reached from, what kind of connection it is,
// whether it can run, what it needs) has a name in enum-labels.ts. A page prints a name where there is one and
// the code alone where there is not; this test fails first, so a declared value is never left to the code.
//
// The declarations are read as what they are, not as text: the contract's types through the TypeScript parser,
// each way's definition through JSON.parse. Both walks fail on a declaration site this test does not know,
// on a type it cannot read, and on a value with no name, so a new declared value cannot slip past.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";
import { enumLabel } from "./enum-labels.ts";

const gozar = new URL("../../../../../../node_modules/@tnunamak/gozar/", import.meta.url);

/**
 * The package's typed entry points. `read` entries are walked; `not printed` ones declare nothing a page shows
 * (a test harness). A new typed entry fails the test until it is listed here.
 */
const ENTRY_POINTS: Record<string, "read" | "not printed"> = {
  ".": "read",
  "./testing": "not printed",
};

/** Properties whose values a page may print. A site that declares one of these and is not listed below fails the test. */
const WATCHED = new Set(["reach", "transport", "state"]);

/** Every place the contract's types declare a watched value, each with what the page means by it. */
const CONTRACT_SITES = new Map<string, string>([
  ["Properties.reach", "where an address can be reached from"],
  ["Properties.transport", "what kind of connection an address is"],
  ["Availability.*.state", "whether a way can run"],
  ["Prerequisite.state", "what a way needs first"],
  ["Candidate.setup.state", "the state of a way's setup"],
  ["RouteConsentScope.query.reach", "where an address can be reached from"],
  ["RouteConsentScope.query.transport", "what kind of connection an address is"],
  ["RouteConsentDisclosures.reach", "where an address can be reached from"],
  ["RouteConsentDisclosures.transport", "what kind of connection an address is"],
  ["ProviderInventory.reach", "where an address can be reached from"],
  ["ProviderInventory.transport", "what kind of connection an address is"],
  ["RouteView.cleanup.state", "whether a turned-off address is confirmed gone"],
]);

/** Every place a way's definition.json declares a watched value; `*` stands for any key at that level. */
const DEFINITION_SITES = new Set([
  "adapter.capabilities.reach",
  "adapter.capabilities.transport",
  "adapter.availability.*.state",
]);

/**
 * Places the contract declares a watched property that no page prints as a value: what an app asks for (a request,
 * not what a way provides) and the life of a route or a session, which the console words itself. A place moves
 * to CONTRACT_SITES, with names in enum-labels.ts, the day a page prints it.
 */
const NOT_PRINTED = new Set([
  "Requirements.reach",
  "Requirements.transport",
  "RouteView.state",
  "SetupActionResult.state",
  "InspectLegacyRouteResult.state",
  "RecordedSession.state",
  // The setup card words each state in a sentence of its own (`status` in settings/provider-setup.tsx); a test below holds its keys to these values.
  "SetupOperation.state",
  // What an adapter's author returns to Gozar. Gozar turns these into the Availability, SetupOperation and Candidate states above.
  "Adapter.detect.().state",
  "SetupResult.state",
  "AdapterSetupObservation.state",
  "AdapterSetupResult.state",
]);

type Declared = { path: string; values: string[] };

/** The string-literal members of a type the checker has resolved. A type it cannot list (a plain `string`, a number) throws. */
function literalMembers(type: ts.Type, path: string): string[] {
  if (type.isUnion()) return type.types.flatMap((member) => literalMembers(member, path));
  if (type.isStringLiteral()) return [type.value];
  // A place no page prints may declare free text; it is read, and the page test below proves it is not shown.
  if (type.flags & ts.TypeFlags.String && NOT_PRINTED.has(path)) return [];
  assert.fail(`${path}: this test cannot read a type with flags ${type.flags} as a list of values; teach it, or the value will go unchecked`);
}

/**
 * Every watched property reachable from the contract's supported entry points, with the values it can hold.
 * A program and its type checker read the declarations, so a type that is re-exported, imported from another file,
 * built with Exclude or indexed access, or nested in a function's parameters is reached the same way as one written
 * in the entry file. Every property is resolved, including those the page does not print.
 */
function contractDeclarations(): Declared[] {
  const root = fileURLToPath(gozar);
  const manifest = JSON.parse(readFileSync(new URL("package.json", gozar), "utf8")) as { exports: Record<string, string | { types?: string }> };
  const typed = Object.entries(manifest.exports).flatMap(([entry, target]) => (typeof target === "object" && target.types ? [[entry, target.types] as const] : []));
  const unlisted = typed.filter(([entry]) => !(entry in ENTRY_POINTS)).map(([entry]) => entry);
  assert.deepEqual(unlisted, [], "the package exposes a typed entry point this test does not list: add it to ENTRY_POINTS, as read or as not printed");
  const entries = typed.filter(([entry]) => ENTRY_POINTS[entry] === "read").map(([, types]) => join(root, types));
  assert.ok(entries.length > 0);
  const program = ts.createProgram(entries, {
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  });
  const unresolved = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.code === 2307 || diagnostic.code === 2792)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(unresolved, [], "the contract imports a file this test could not open");
  const checker = program.getTypeChecker();
  const inContract = (symbol: ts.Symbol | undefined) =>
    Boolean(symbol?.declarations?.some((declaration) => declaration.getSourceFile().fileName.startsWith(root)));
  const found = new Map<string, Set<string>>();
  const roots = new Map<string, ts.Type>();
  const seen = new Set<ts.Type>();
  const visit = (type: ts.Type, trail: string[], isRoot = false) => {
    if (type.isUnion() || type.isIntersection()) {
      for (const member of type.types) visit(member, trail, isRoot);
      return;
    }
    const symbol = type.aliasSymbol ?? type.getSymbol();
    // A named type of the contract is read once, under its own name, wherever it is reached from.
    if (!isRoot && symbol && inContract(symbol) && symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) {
      if (!roots.has(symbol.name)) roots.set(symbol.name, type);
    } else if (seen.has(type)) {
      return;
    } else {
      seen.add(type);
    }
    const reference = type as ts.TypeReference;
    for (const argument of checker.getTypeArguments?.(reference) ?? []) if (type.flags & ts.TypeFlags.Object && reference.target) visit(argument, trail);
    for (const argument of type.aliasTypeArguments ?? []) visit(argument, trail);
    if (!isRoot && symbol && inContract(symbol) && symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) return;
    if (!(type.flags & ts.TypeFlags.Object)) return;
    const mapped = ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped) !== 0;
    // The platform's own types (Promise, Error, AbortSignal) are not the contract; only their type arguments are read.
    if (!isRoot && !mapped && symbol && !inContract(symbol) && symbol.name !== "__type" && symbol.name !== "__object") return;
    for (const property of checker.getPropertiesOfType(type)) {
      const name = mapped ? "*" : property.name;
      const propertyType = checker.getTypeOfSymbol(property);
      const path = [...trail, name].join(".");
      if (WATCHED.has(property.name) && !mapped) {
        const values = found.get(path) ?? new Set<string>();
        for (const value of literalMembers(propertyType, path)) values.add(value);
        found.set(path, values);
      }
      visit(propertyType, [...trail, name]);
    }
    for (const signature of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) {
      for (const parameter of signature.getParameters()) visit(checker.getTypeOfSymbol(parameter), [...trail, "()"]);
      visit(checker.getReturnTypeOfSignature(signature), [...trail, "()"]);
    }
  };
  for (const entry of entries) {
    const file = program.getSourceFile(entry)!;
    const module = checker.getSymbolAtLocation(file);
    assert.ok(module, `${entry} exports nothing`);
    for (const exported of checker.getExportsOfModule(module)) {
      const resolved = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (resolved.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) roots.set(exported.name, checker.getDeclaredTypeOfSymbol(resolved));
      else if (resolved.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable)) visit(checker.getTypeOfSymbol(resolved), [exported.name]);
    }
  }
  const done = new Set<string>();
  while (roots.size > done.size) {
    for (const [name, type] of [...roots]) {
      if (done.has(name)) continue;
      done.add(name);
      visit(type, [name], true);
    }
  }
  return [...found].map(([path, values]) => ({ path, values: [...values] }));
}

/** Every watched string in a way's definition, by the path it sits at (array positions dropped, availability kinds as `*`). */
function definitionDeclarations(id: string, node: unknown, trail: string[], out: Declared[]) {
  if (Array.isArray(node)) {
    for (const item of node) definitionDeclarations(id, item, trail, out);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) definitionDeclarations(id, value, [...trail, key], out);
  } else if (typeof node === "string" && WATCHED.has(trail.at(-1)!)) {
    const path = trail.map((key, at) => (trail[at - 1] === "availability" ? "*" : key)).join(".");
    out.push({ path: `${path} (${id})`, values: [node] });
  }
}

const unnamed = (declared: Declared[]) =>
  declared.flatMap((entry) =>
    NOT_PRINTED.has(entry.path) ? [] : entry.values.filter((value) => enumLabel(value) === null).map((value) => `${entry.path}: ${value}`)
  );

test("every value the contract declares for a way has a name, and every declaration site is known", () => {
  const declared = contractDeclarations();
  const unknownSites = declared.filter((entry) => !CONTRACT_SITES.has(entry.path) && !NOT_PRINTED.has(entry.path)).map((entry) => entry.path);
  assert.deepEqual(unknownSites, [], "the contract declares a value at a place this test does not list: name its values and add the place to CONTRACT_SITES");
  const missingSites = [...CONTRACT_SITES.keys(), ...NOT_PRINTED].filter((path) => !declared.some((entry) => entry.path === path));
  assert.deepEqual(missingSites, [], "this test lists a place the contract no longer declares: remove it");
  for (const entry of declared) {
    if (!NOT_PRINTED.has(entry.path)) assert.ok(entry.values.length >= 2, `${entry.path} read as ${JSON.stringify(entry.values)}`);
  }
  assert.deepEqual(unnamed(declared), [], "values with no name in lib/enum-labels.ts");
});

test("every value each way's definition declares has a name, and every declaration site is known", () => {
  const dir = new URL("adapters/providers/", gozar);
  const ids = readdirSync(dir).filter((name) => !name.startsWith("_") && statSync(new URL(`${name}/`, dir)).isDirectory());
  assert.ok(ids.length >= 10, `read ${ids.length} ways`);
  const declared: Declared[] = [];
  for (const id of ids) definitionDeclarations(id, JSON.parse(readFileSync(join(dir.pathname, id, "definition.json"), "utf8")), [], declared);
  const unknownSites = declared.filter((entry) => !DEFINITION_SITES.has(entry.path.replace(/ \(.*\)$/, ""))).map((entry) => entry.path);
  assert.deepEqual(unknownSites, [], "a definition declares a value at a place this test does not list: add the place to DEFINITION_SITES");
  const seen = new Set(declared.map((entry) => entry.path.replace(/ \(.*\)$/, "")));
  assert.deepEqual([...DEFINITION_SITES].filter((path) => !seen.has(path)), [], "no definition declares a value at this listed place any more: remove it");
  assert.deepEqual(unnamed(declared), [], "values with no name in lib/enum-labels.ts");
});

/** The page's own source: every console and operator-ui file that is not a test. */
function pageSources(): string[] {
  const roots = [
    new URL("../../../", import.meta.url).pathname,
    new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url).pathname,
  ];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.(test|fixture)\.tsx?$/.test(entry.name) && !/-practice\.tsx?$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  for (const root of roots) walk(root);
  return files;
}

/**
 * Reads of a property called `state`, `reach` or `transport` that belong to a type outside the contract, so no
 * name is owed. Keyed by file, then the expression as written.
 */
const UNRELATED_READS = new Map<string, string>([
  ["record-inspector.tsx|field.state", "the state of a record field's editor"],
]);

const NAMING_CALLS = new Set(["enumLabel", "enumReading", "enumText"]);

/** A watched property is printed when the value itself lands in a sentence, a JSX child or a concatenation, with no name read for it first. */
function printedRaw(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    // `<ValueReading value={x.state} />` hands the value to a component that names it; only a JSX child prints it.
    if (ts.isJsxExpression(parent)) return !ts.isJsxAttribute(parent.parent);
    // A template in an attribute (a React `key`) is an identity, never shown.
    if (ts.isTemplateSpan(parent)) return !ts.findAncestor(parent, ts.isJsxAttribute);
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)) continue;
    if (ts.isConditionalExpression(parent)) {
      if (parent.condition === child) return false;
      continue;
    }
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.PlusToken) return true;
      if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.AmpersandAmpersandToken) continue;
      return false;
    }
    if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && NAMING_CALLS.has(parent.expression.text)) return false;
    return false;
  }
  return false;
}

test("no page prints a watched value raw: it reaches a sentence only through a name, so the places listed as not printed stay unprinted", () => {
  const printed: string[] = [];
  const excused = new Set<string>();
  for (const file of pageSources()) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      const read = ts.isPropertyAccessExpression(node) && WATCHED.has(node.name.text) && printedRaw(node) ? `${basename(file)}|${node.getText()}` : null;
      if (read && UNRELATED_READS.has(read)) excused.add(read);
      else if (read) {
        printed.push(`${file.replace(/^.*\/src\//, "")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText()}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual([...UNRELATED_READS.keys()].filter((read) => !excused.has(read)), [], "an excused read is gone from the pages: remove it from UNRELATED_READS");
  assert.deepEqual(printed, [], "a page prints a watched property raw; read it through enumLabel/enumReading/enumText, or add its place to CONTRACT_SITES with names");
});

test("the setup card has a sentence for every state a setup operation can be in, and no other", () => {
  const file = join(new URL("../settings/", import.meta.url).pathname, "provider-setup.tsx");
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let keys: string[] | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "status" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      keys = node.initializer.properties.map((property) => (ts.isPropertyAssignment(property) && (ts.isStringLiteral(property.name) || ts.isIdentifier(property.name)) ? property.name.text : "?"));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(keys, "provider-setup.tsx no longer holds the sentence for each setup state in `status`");
  const declared = contractDeclarations().find((entry) => entry.path === "SetupOperation.state");
  assert.ok(declared);
  assert.deepEqual([...(keys as string[])].sort(), [...declared.values].sort());
});

test("the sentence about a missing name is written nowhere", () => {
  const roots = [
    new URL("../../../", import.meta.url).pathname,
    new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url).pathname,
  ];
  const holders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        if (/have a name for this value/.test(readFileSync(full, "utf8"))) holders.push(full);
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(holders, []);
});
