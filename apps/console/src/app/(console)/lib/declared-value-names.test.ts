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
import { join } from "node:path";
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
  ["RouteWay.reach", "where a way reaches from"],
  ["RouteSnapshot.address.reach", "where the address of the route can be reached from"],
  ["RouteSnapshot.cleanup.state", "whether a turned-off address is confirmed gone"],
]);

/**
 * Places the contract declares as free text that a page reads only through enumLabel, showing nothing for a value
 * it has no name for. A place moves to CONTRACT_SITES the day the contract lists its values.
 */
const OPEN_NAMED = new Set([
  // What a setup step's listener reaches: the Remote access page names it in an approval (settings/remote-access-view.ts).
  "RouteStep.reach",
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
  "RouteNeeds.reach",
  "RouteNeeds.transport",
  // What a route approval covers, typed: the Remote access page draws an approval from its facts and words, not from these.
  "ApprovalDisclosures.reach",
  "ApprovalDisclosures.transport",
  "RouteView.state",
  "SetupActionResult.state",
  "InspectLegacyRouteResult.state",
  "RecordedSession.state",
  // The Remote access page draws the relay library's own words for each step (settings/remote-access-view.ts); no page prints this state.
  "SetupOperation.state",
  // What an adapter's author returns to Gozar. Gozar turns these into the Availability, SetupOperation and Candidate states above.
  "Adapter.detect.().state",
  "SetupResult.state",
  "AdapterSetupObservation.state",
  "AdapterSetupResult.state",
]);

// Setup endpoints are open, provider-declared instructions, not the closed transport enum of a way.
function isOpenSetupTransport(path: string): boolean {
  return /^(?:(?:Interactive)?SetupOperation\.nextAction|(?:Safe|Approved)?SetupAction|Action)\.(?:connect|listen)\.transport$/.test(path);
}

type Declared = { path: string; values: string[] };

/** The string-literal members of a type the checker has resolved. A type it cannot list (a plain `string`, a number) throws. */
function literalMembers(type: ts.Type, path: string): string[] {
  if (type.isUnion()) return type.types.flatMap((member) => literalMembers(member, path));
  if (type.isStringLiteral()) return [type.value];
  // An optional or nullable place: an absent value is not a value a page could print.
  if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) return [];
  // A place no page prints may declare free text; it is read, and the page test below proves it is not shown.
  if (type.flags & ts.TypeFlags.String && (NOT_PRINTED.has(path) || OPEN_NAMED.has(path) || isOpenSetupTransport(path))) return [];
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
      const openEndpoint = (property.name === "connect" || property.name === "listen") &&
        isOpenSetupTransport([...trail, property.name, "transport"].join("."));
      const name = mapped && !openEndpoint ? "*" : property.name;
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
  const unknownSites = declared.filter((entry) => !CONTRACT_SITES.has(entry.path) && !NOT_PRINTED.has(entry.path) && !OPEN_NAMED.has(entry.path) && !isOpenSetupTransport(entry.path)).map((entry) => entry.path);
  assert.deepEqual(unknownSites, [], "the contract declares a value at a place this test does not list: name its values and add the place to CONTRACT_SITES");
  const missingSites = [...CONTRACT_SITES.keys(), ...NOT_PRINTED, ...OPEN_NAMED].filter((path) => !declared.some((entry) => entry.path === path));
  assert.deepEqual(missingSites, [], "this test lists a place the contract no longer declares: remove it");
  for (const entry of declared) {
    if (isOpenSetupTransport(entry.path)) assert.deepEqual(entry.values, [], `${entry.path} must remain open setup detail`);
    else if (OPEN_NAMED.has(entry.path)) assert.deepEqual(entry.values, [], `${entry.path} is listed as free text but declares values: move it to CONTRACT_SITES`);
    else if (!NOT_PRINTED.has(entry.path)) assert.ok(entry.values.length >= 2, `${entry.path} read as ${JSON.stringify(entry.values)}`);
  }
  const openTransport = declared.filter((entry) => isOpenSetupTransport(entry.path));
  assert.ok(openTransport.some(({ path }) => path.endsWith(".connect.transport")), "connect must be read as an open setup endpoint");
  assert.ok(openTransport.some(({ path }) => path.endsWith(".listen.transport")), "listen must be read as an open setup endpoint");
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

/** The trees of page source the scan walks: the console, and the operator UI it shares pages with. */
const SCANNED_ROOTS = [
  new URL("../../../", import.meta.url).pathname,
  new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url).pathname,
];

/** The page's own source: every file under a scanned root that is not a test. */
function pageSources(roots: readonly string[] = SCANNED_ROOTS): string[] {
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
 * name is owed. Keyed by the file's path under `src/`, then the read as written (a property access, or a
 * destructured name). These are the only two; each says why it is not a contract value.
 */
const UNRELATED_READS = new Map<string, string>([
  ["app/(console)/components/record-inspector.tsx|field.state", "the state of a record field's editor, a UI type of the inspector"],
  ["app/(console)/components/page-kinds.tsx|state", "the page frame's `state` slot: a node the caller built, not a contract value"],
]);
const readPlace = (path: string): string => path.replace(/^.*\/src\//, "");

const NAMING_CALLS = new Set(["enumLabel", "enumReading", "enumText"]);

/** JSX attributes whose value a person reads: a raw contract value here is as visible as one in a sentence. */
const VISIBLE_TEXT_PROPS = new Set(["title", "aria-label", "alt", "placeholder", "label"]);
const showsText = (attribute: ts.JsxAttribute): boolean => VISIBLE_TEXT_PROPS.has(attribute.name.getText());

type Flow = { printed: true } | { alias: ts.Identifier } | null;

/**
 * Where a value goes from the place it is read. It is printed when it lands in a sentence, a JSX child or a
 * concatenation with no name read for it first. It moves on under another name when it is assigned to a
 * variable, which the caller follows to every use of that variable.
 */
function flowOf(node: ts.Node): Flow {
  let child: ts.Node = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    // `<ValueReading value={x.state} />` hands the value to a component that names it, so a prop is quiet; a JSX
    // child prints it, and so does a prop a person reads (`title`, `aria-label`, `alt`, `placeholder`, `label`).
    if (ts.isJsxExpression(parent)) return ts.isJsxAttribute(parent.parent) ? (showsText(parent.parent) ? { printed: true } : null) : { printed: true };
    // A template in an attribute that is not read (a React `key`) is an identity, never shown.
    if (ts.isTemplateSpan(parent)) {
      const attribute = ts.findAncestor(parent, ts.isJsxAttribute);
      return attribute && !showsText(attribute) ? null : { printed: true };
    }
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) continue;
    if (ts.isConditionalExpression(parent)) {
      if (parent.condition === child) return null;
      continue;
    }
    if (ts.isVariableDeclaration(parent)) return parent.initializer === child && ts.isIdentifier(parent.name) ? { alias: parent.name } : null;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.PlusToken) return { printed: true };
      if (operator === ts.SyntaxKind.EqualsToken) return parent.right === child && ts.isIdentifier(parent.left) ? { alias: parent.left } : null;
      if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.AmpersandAmpersandToken) continue;
      return null;
    }
    if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && NAMING_CALLS.has(parent.expression.text)) return null;
    return null;
  }
  return null;
}

const WATCHED_KEYS = (name: string | undefined): boolean => name !== undefined && WATCHED.has(name);

/**
 * The reads of a watched value that reach a page raw, found with the checker: a watched property access
 * (`x.state`, `x["state"]`) or destructured name (`const { state } = x`, `{ state: s }`), followed through
 * any variable it is assigned to, to every place that variable is rendered. Each is `file:line read`.
 */
function rawPrints(files: { path: string; text: string }[]): { printed: string[]; excused: Set<string> } {
  const texts = new Map(files.map((file) => [file.path, file.text]));
  const options: ts.CompilerOptions = {
    allowJs: false,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    noResolve: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.Latest,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    texts.has(name) ? ts.createSourceFile(name, texts.get(name)!, languageVersion, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : original(name, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [...texts.keys()], options, host });
  const checker = program.getTypeChecker();
  const printed: string[] = [];
  const excused = new Set<string>();
  for (const file of files) {
    const source = program.getSourceFile(file.path);
    assert.ok(source, `the program has no source for ${file.path}`);
    const report = (read: ts.Node, text: string) => {
      const key = `${readPlace(file.path)}|${text}`;
      if (UNRELATED_READS.has(key)) excused.add(key);
      else printed.push(`${readPlace(file.path)}:${source.getLineAndCharacterOfPosition(read.getStart()).line + 1} ${text}`);
    };
    // Every read of the variable, wherever it is rendered; a variable assigned to another is followed too.
    const followed = new Set<ts.Symbol>();
    const follow = (alias: ts.Identifier, origin: string): void => {
      const symbol = checker.getSymbolAtLocation(alias);
      if (!symbol || followed.has(symbol)) return;
      followed.add(symbol);
      const uses: ts.Identifier[] = [];
      const collect = (node: ts.Node) => {
        if (ts.isIdentifier(node) && node !== alias && checker.getSymbolAtLocation(node) === symbol) uses.push(node);
        ts.forEachChild(node, collect);
      };
      collect(source);
      for (const use of uses) {
        const flow = flowOf(use);
        if (flow && "printed" in flow) report(use, origin);
        else if (flow) follow(flow.alias, origin);
      }
    };
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && WATCHED_KEYS(node.name.text)) {
        const flow = flowOf(node);
        if (flow && "printed" in flow) report(node, node.getText());
        else if (flow) follow(flow.alias, node.getText());
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && WATCHED_KEYS(node.argumentExpression.text)) {
        const flow = flowOf(node);
        if (flow && "printed" in flow) report(node, node.getText());
        else if (flow) follow(flow.alias, node.getText());
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
        const read = node.propertyName ?? node.name;
        if ((ts.isIdentifier(read) || ts.isStringLiteralLike(read)) && WATCHED_KEYS(read.text)) follow(node.name, node.getText());
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { printed, excused };
}

const readFiles = (paths: string[]) => paths.map((path) => ({ path, text: readFileSync(path, "utf8") }));

test("no page prints a watched value raw: it reaches a sentence only through a name, so the places listed as not printed stay unprinted", () => {
  const { printed, excused } = rawPrints(readFiles(pageSources()));
  assert.deepEqual([...UNRELATED_READS.keys()].filter((read) => !excused.has(read)), [], "an excused read is gone from the pages: remove it from UNRELATED_READS");
  assert.deepEqual(printed, [], "a page prints a watched property raw; read it through enumLabel/enumReading/enumText, or add its place to CONTRACT_SITES with names");
});

// The scan must catch what it says it catches: each case is a page that prints a watched value raw, in a file
// the scan would walk. A scan that stops finding these has stopped looking.
const SEEDED_PAGES: { name: string; text: string }[] = [
  { name: "a property read in a sentence", text: "export const A = (v: { state: string }) => <p>Now {v.state}</p>;" },
  { name: "a property read joined into a string", text: "export const A = (v: { reach: string }) => <p title={'at ' + v.reach}>x</p>;" },
  { name: "a property read in a template that is rendered", text: "export const A = (v: { transport: string }) => <p>{`via ${v.transport}`}</p>;" },
  { name: "a bracket read", text: "export const A = (v: Record<string, string>) => <p>{v['state']}</p>;" },
  { name: "a value assigned to a local, then rendered", text: "export const A = (v: { state: string }) => { const s = v.state; return <p>{s}</p>; };" },
  { name: "a value assigned twice over, then rendered", text: "export const A = (v: { state: string }) => { const s = v.state; const t = s ?? 'x'; return <p>{t}</p>; };" },
  { name: "a value assigned later, then rendered", text: "export const A = (v: { state: string }) => { let s = ''; s = v.state; return <p>{s}</p>; };" },
  { name: "a destructured name, then rendered", text: "export const A = (v: { state: string }) => { const { state } = v; return <p>{state}</p>; };" },
  { name: "a renamed destructured name, then rendered", text: "export const A = (v: { reach: string }) => { const { reach: where } = v; return <p>{where}</p>; };" },
  { name: "a property read in a title", text: "export const A = (v: { state: string }) => <p title={v.state}>x</p>;" },
  { name: "a property read in an aria-label", text: "export const A = (v: { reach: string }) => <button aria-label={v.reach}>x</button>;" },
  { name: "a property read in alt text", text: "export const A = (v: { transport: string }) => <img alt={v.transport} src='x' />;" },
  { name: "a property read in a placeholder", text: "export const A = (v: { state: string }) => <input placeholder={v.state} />;" },
  { name: "a property read in a label prop", text: "export const A = (v: { state: string }) => <Field label={v.state} />;" },
  { name: "a property read in a title template", text: "export const A = (v: { state: string }) => <p title={`now ${v.state}`}>x</p>;" },
  { name: "a local read in an aria-label", text: "export const A = (v: { state: string }) => { const s = v.state; return <button aria-label={s}>x</button>; };" },
  { name: "a property read in a title through a fallback", text: "export const A = (v: { state?: string }) => <p title={v.state ?? 'none'}>x</p>;" },
  { name: "a destructured parameter, then rendered", text: "export const A = ({ transport }: { transport: string }) => <p>{transport}</p>;" },
];

test("the scan catches a watched value printed raw, directly, through a local, and through destructuring, in every tree it walks", () => {
  for (const root of SCANNED_ROOTS) {
    assert.ok(pageSources([root]).length > 20, `${root} has pages in it, so the scan walks it`);
    for (const seeded of SEEDED_PAGES) {
      const path = join(root, "seeded-page.tsx");
      const { printed } = rawPrints([{ path, text: seeded.text }]);
      assert.equal(printed.length, 1, `${seeded.name} in ${root}: ${JSON.stringify(printed)}`);
    }
  }
});

test("the scan leaves alone a watched value that goes through a name, a prop or a test", () => {
  const quiet = [
    "export const A = (v: { state: string }) => <p>{enumLabel(v.state)}</p>;",
    "export const A = (v: { state: string }) => { const s = v.state; return <ValueReading value={s} />; };",
    "export const A = (v: { state: string }) => { const { state } = v; return <p>{enumText(state)}</p>; };",
    "export const A = (v: { state: string }) => <p>{v.state === 'x' ? 'Yes' : 'No'}</p>;",
    "export const A = (v: { state: string }) => <li key={`${v.state}`}>x</li>;",
    "export const A = (v: { state: string }) => <li data-state={v.state}>x</li>;",
    "export const A = (v: { state: string }) => <p title={enumLabel(v.state)}>x</p>;",
    "export const A = (v: { state: string }) => <p title={v.state === 'x' ? 'Yes' : 'No'}>x</p>;",
  ];
  for (const text of quiet) assert.deepEqual(rawPrints([{ path: join(SCANNED_ROOTS[0]!, "quiet-page.tsx"), text }]).printed, [], text);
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

test("an excused read is excused only at its own path: the same file name elsewhere is scanned", () => {
  const text = "export const A = (field: { state: string }) => <p>{field.state}</p>;";
  const root = SCANNED_ROOTS[0]!;
  assert.equal(rawPrints([{ path: join(root, "elsewhere", "page-kinds.tsx"), text: "export const A = (v: { state: string }) => <p>{v.state}</p>;" }]).printed.length, 1);
  assert.equal(rawPrints([{ path: join(root, "elsewhere", "record-inspector.tsx"), text }]).printed.length, 1);
});

/**
 * Badges whose label comes from a value's name with nothing to say when it has none: `enumReading(x).text` is
 * empty for an unnamed value, and a bare `enumText(x)` is null. A badge takes a neutral label of its own after `??`.
 */
function unlabelledBadges(files: { path: string; text: string }[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, file.path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText() === "Endorse") {
        for (const attribute of node.attributes.properties) {
          if (!ts.isJsxAttribute(attribute) || attribute.name.getText() !== "label" || !attribute.initializer || !ts.isJsxExpression(attribute.initializer) || !attribute.initializer.expression) continue;
          const label = attribute.initializer.expression;
          const named = (call: ts.Node, name: string) => ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === name;
          const emptyReading = ts.isPropertyAccessExpression(label) && label.name.text === "text" && named(label.expression, "enumReading");
          if (emptyReading || named(label, "enumText")) found.push(`${readPlace(file.path)}:${source.getLineAndCharacterOfPosition(label.getStart()).line + 1} ${label.getText()}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

test("no badge takes a value's name with no words of its own for a value that has none", () => {
  assert.deepEqual(unlabelledBadges(readFiles(pageSources())), []);
  const root = SCANNED_ROOTS[0]!;
  const seeded = [
    "export const A = (v: { status: string }) => <Endorse label={enumReading(v.status).text} status='unknown' />;",
    "export const A = (v: { status: string }) => <Endorse label={enumText(v.status)} status='unknown' />;",
  ];
  for (const text of seeded) assert.equal(unlabelledBadges([{ path: join(root, "seeded-badge.tsx"), text }]).length, 1, text);
  assert.deepEqual(unlabelledBadges([{ path: join(root, "quiet-badge.tsx"), text: "export const A = (v: { status: string }) => <Endorse label={enumText(v.status) ?? OTHER_STATUS} status='unknown' />;" }]), []);
});
