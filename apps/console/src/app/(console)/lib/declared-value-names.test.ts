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
import { test } from "node:test";
import ts from "typescript";
import { enumLabel } from "./enum-labels.ts";

const gozar = new URL("../../../../../../node_modules/@tnunamak/gozar/", import.meta.url);

/** Properties whose values a page may print. A site that declares one of these and is not listed below fails the test. */
const WATCHED = new Set(["reach", "transport", "state"]);

/** Every place the contract's types declare a watched value, each with what the page means by it. */
const CONTRACT_SITES = new Map<string, string>([
  ["Reach", "where an address can be reached from"],
  ["Properties.reach", "where an address can be reached from"],
  ["Properties.transport", "what kind of connection an address is"],
  ["Availability.state", "whether a way can run"],
  ["Prerequisite.state", "what a way needs first"],
  ["Candidate.setup.state", "the state of a way's setup"],
  ["RouteConsentScope.query.reach", "where an address can be reached from"],
  ["RouteConsentScope.query.transport", "what kind of connection an address is"],
  ["RouteConsentDisclosures.reach", "where an address can be reached from"],
  ["RouteConsentDisclosures.transport", "what kind of connection an address is"],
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
  "RouteView.cleanup.state",
  "SetupActionResult.state",
  "InspectLegacyRouteResult.state",
  "RecordedSession.state",
]);

type Declared = { path: string; values: string[] };

/** The string-literal members of a type, following references the contract itself declares. Anything else throws. */
function literalMembers(node: ts.TypeNode, aliases: Map<string, ts.TypeNode>, path: string): string[] {
  if (ts.isParenthesizedTypeNode(node)) return literalMembers(node.type, aliases, path);
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  if (ts.isUnionTypeNode(node)) return node.types.flatMap((member) => literalMembers(member, aliases, path));
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text;
    if (name === "Exclude" && node.typeArguments?.length === 2) {
      const [from, drop] = node.typeArguments.map((argument) => literalMembers(argument, aliases, path));
      return from!.filter((value) => !drop!.includes(value));
    }
    const target = aliases.get(name);
    assert.ok(target, `${path}: the type ${name} is not declared in the contract this test reads`);
    return literalMembers(target, aliases, path);
  }
  if (ts.isIndexedAccessTypeNode(node) && ts.isTypeReferenceNode(node.objectType) && ts.isLiteralTypeNode(node.indexType) && ts.isStringLiteral(node.indexType.literal)) {
    const owner = aliases.get((node.objectType.typeName as ts.Identifier).text);
    const key = node.indexType.literal.text;
    const found = owner && ts.isTypeLiteralNode(owner) ? owner.members.find((member) => ts.isPropertySignature(member) && member.name.getText() === key) : undefined;
    assert.ok(found && ts.isPropertySignature(found) && found.type, `${path}: ${node.getText()} does not resolve to a declared property`);
    return literalMembers((found as ts.PropertySignature).type!, aliases, path);
  }
  assert.fail(`${path}: this test cannot read ${ts.SyntaxKind[node.kind]} (${node.getText()}) as a list of values; teach it, or the value will go unchecked`);
}

/** Every watched property of every type the contract declares, with the values it can hold. */
function contractDeclarations(): Declared[] {
  const file = ts.createSourceFile("route-contract.d.ts", readFileSync(new URL("packages/gozar-node/route-contract.d.ts", gozar), "utf8"), ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, ts.TypeNode>();
  for (const statement of file.statements) {
    if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, statement.type);
  }
  const found: Declared[] = [];
  const visit = (node: ts.Node, trail: string[]) => {
    if (ts.isPropertySignature(node) && node.type && ts.isIdentifier(node.name) || (ts.isPropertySignature(node) && node.type && ts.isStringLiteral(node.name))) {
      const name = (node.name as ts.Identifier | ts.StringLiteral).text;
      const path = [...trail, name].join(".");
      if (WATCHED.has(name)) found.push({ path, values: NOT_PRINTED.has(path) ? [] : literalMembers(node.type!, aliases, path) });
      visit(node.type!, [...trail, name]);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, trail));
  };
  for (const [name, type] of aliases) {
    if (name === "Reach") found.push({ path: name, values: literalMembers(type, aliases, name) });
    else visit(type, [name]);
  }
  // Functions and interfaces declare types too (RecordedSession, SetupActionResult).
  for (const statement of file.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isFunctionDeclaration(statement)) visit(statement, [statement.name?.text ?? "?"]);
  }
  return found;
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
  declared.flatMap((entry) => entry.values.filter((value) => enumLabel(value) === null).map((value) => `${entry.path}: ${value}`));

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
