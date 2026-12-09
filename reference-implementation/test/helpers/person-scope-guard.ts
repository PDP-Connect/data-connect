// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scanner behind test/person-scope-ratchet.test.ts.
 *
 * It parses every server source file (syntax only, no type checker) and lists,
 * per file and enclosing function:
 *
 * - rawSubjectParameters: a function that takes a person as a raw string
 *   (a parameter, destructured field or inline parameter-type member named
 *   `subjectId`, `ownerSubjectId`, `owner_subject_id` or similar, typed as a
 *   string or untyped), or takes a scope that may be missing
 *   (`scope?: PersonScope`, `PersonScope | undefined`).
 * - unscopedPersonalSql: a SQL statement (a string or template literal that
 *   starts with SELECT, INSERT, UPDATE, DELETE or WITH, or a file under
 *   server/queries) that reads or writes a table in BY_OWNER_COLUMN or
 *   BY_CONNECTION, and does none of: name that table's owner column
 *   (`owner_subject_id` for a connection table, which means a join to
 *   connector_instances); sit in a function that applies the person filter
 *   from server/person-scope.ts, directly or through a helper in the same
 *   file; sit in a function that takes a `SystemScope` (declared
 *   install-wide by its caller; the parameter's type is exactly `SystemScope`,
 *   so a union with `PersonScope` exempts nothing). A registry `.sql` file
 *   whose SQL has no person filter counts as scoped only when every
 *   `referenceQueries.<key>` use sits in such a function.
 * - scopeMakers: calls of the scope makers (`personScopeFrom*`,
 *   `ownPersonScope`, `systemScope`), so each new place that decides whose data a call reads
 *   is reviewed.
 * - serverWorkOwnerScopes: calls of `personScopeForConnectionOwner` (work the
 *   server starts on its own acts as a connection's owner) and of
 *   `detachFromRequest` (work a request starts that no longer counts as the
 *   request). These are the one way to act as a person without a request
 *   from that person, so they are counted apart and each is reviewed.
 *
 * Known limits of a syntax scan: a parameter whose type is a named interface
 * is not opened (only inline types are); SQL assembled from several literals
 * is judged per literal; a function that receives the person filter's output
 * from its caller (rather than calling the helper) is reported. These limits
 * over-report or under-report; they never hide a statement that literally
 * names a personal table with no filter in its own function.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { BY_CONNECTION, BY_OWNER_COLUMN } from "../../server/person-scope-tables.ts";

export const RI_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCANNED_DIRECTORIES = ["server", "lib", "runtime"];
const SCOPE_MODULE = "server/person-scope.ts";

export interface PersonScopeListing {
  readonly rawSubjectParameters: Record<string, number>;
  readonly scopeMakers: Record<string, number>;
  readonly serverWorkOwnerScopes: Record<string, number>;
  readonly unscopedPersonalSql: Record<string, number>;
}

const SUBJECT_NAME = /^(?:owner_?subject_?id|subject_?id|data_?owner_?subject_?id|person_?id)$/i;
const SCOPE_TYPE = /\b(?:PersonScope|StorageScope|SystemScope)\b/;
const STRINGISH_TYPE = /^(?:string|String)(?:\s*\|\s*(?:null|undefined|string))*$/;
const PERSON_FILTER_HELPERS = new Set(["sqlitePersonConnectionFilter", "postgresPersonConnectionFilter"]);
const SCOPE_MAKERS = /^(?:personScopeFrom[A-Z]\w*|ownPersonScope|systemScope)$/;
const SERVER_WORK_OWNER_SCOPES = /^(?:personScopeFor[A-Z]\w*|detachFromRequest)$/;
// A statement, not a fragment: a predicate or subquery is judged as part of the statement it is put in.
const STATEMENT_START = /^\s*(?:WITH|SELECT|INSERT|UPDATE|DELETE)\b/i;

function sourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(path, out);
    } else if (/\.(?:ts|mts|sql)$/.test(entry.name) && !/\.(?:test|d)\.ts$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

const PERSONAL_TABLES = new Map<string, { column: string; via: "owner" | "connection" }>([
  ...Object.entries(BY_OWNER_COLUMN).map(([table, column]) => [table, { column, via: "owner" as const }] as const),
  ...Object.entries(BY_CONNECTION).map(([table, column]) => [table, { column, via: "connection" as const }] as const),
]);
const TABLE_REFERENCE = new RegExp(
  String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:ONLY\s+)?"?(${[...PERSONAL_TABLES.keys()].join("|")})"?(?![\w])`,
  "gi"
);

/** The personal tables a SQL statement reads or writes that it does not filter by owner itself. */
export function unfilteredPersonalTables(sql: string): string[] {
  if (!STATEMENT_START.test(sql)) {
    return [];
  }
  const tables = new Set<string>();
  for (const match of sql.matchAll(TABLE_REFERENCE)) {
    tables.add((match[1] ?? "").toLowerCase());
  }
  return [...tables].filter((table) => {
    const path = PERSONAL_TABLES.get(table);
    if (!path) {
      return false;
    }
    const ownerColumn = path.via === "owner" ? path.column : "owner_subject_id";
    return !new RegExp(String.raw`\b${ownerColumn}\b`, "i").test(sql);
  });
}

function nodeName(node: ts.Node): string | undefined {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.name
  ) {
    return node.name.getText();
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (ts.isFunctionExpression(node) && node.name) {
      return node.name.text;
    }
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
      return parent.name.getText();
    }
    if (ts.isCallExpression(parent)) {
      const callee = parent.expression.getText();
      return `${callee.length > 40 ? `${callee.slice(0, 40)}…` : callee}(callback)`;
    }
    return "(anonymous)";
  }
  if (ts.isClassDeclaration(node) && node.name) {
    return node.name.text;
  }
  return undefined;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

/** "outer.inner" names of the named functions and classes around a node; "(module)" at top level. */
function enclosingPath(node: ts.Node): string {
  const names: string[] = [];
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (isFunctionLike(current) || ts.isClassDeclaration(current)) {
      names.unshift(nodeName(current) ?? "(anonymous)");
    }
  }
  return names.length === 0 ? "(module)" : names.join(".");
}

/**
 * Whether a function around the node takes a `SystemScope`: its caller declared the work install-wide.
 * The parameter is required and typed exactly `SystemScope` (not optional, no default, no union). A
 * function in between that takes a `PersonScope` acts for one person, so the node is not install-wide.
 */
function insideSystemScope(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (!isFunctionLike(current)) {
      continue;
    }
    if (current.parameters.some((parameter) => parameter.type?.getText().includes("PersonScope"))) {
      return false;
    }
    if (
      current.parameters.some(
        (parameter) =>
          parameter.type?.getText().trim() === "SystemScope" && !parameter.questionToken && !parameter.initializer
      )
    ) {
      return true;
    }
  }
  return false;
}

function nearestFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (isFunctionLike(current)) {
      return current;
    }
  }
  return undefined;
}

function calledNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (child: ts.Node) => {
    if (ts.isCallExpression(child)) {
      const callee = child.expression;
      if (ts.isIdentifier(callee)) {
        names.add(callee.text);
      } else if (ts.isPropertyAccessExpression(callee)) {
        names.add(callee.name.text);
      }
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return names;
}

/** Functions in this file that apply the person filter, directly or through another such function here. */
function personFilterFunctions(sourceFile: ts.SourceFile): Set<ts.Node> {
  const functions: ts.FunctionLikeDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (isFunctionLike(node)) {
      functions.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const calls = new Map(functions.map((fn) => [fn as ts.Node, calledNames(fn)]));
  const appliers = new Set<ts.Node>();
  const applierNames = new Set(PERSON_FILTER_HELPERS);
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of functions) {
      if (appliers.has(fn)) {
        continue;
      }
      const called = calls.get(fn) ?? new Set<string>();
      if ([...called].some((name) => applierNames.has(name))) {
        appliers.add(fn);
        const name = nodeName(fn);
        if (name && !name.includes("(")) {
          applierNames.add(name);
        }
        changed = true;
      }
    }
  }
  return appliers;
}

function literalSql(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => ` \${} ${span.literal.text}`)].join("");
  }
  return undefined;
}

function typeIsStringish(type: ts.TypeNode | undefined): boolean {
  return type === undefined || STRINGISH_TYPE.test(type.getText().replace(/\s+/g, " ").trim());
}

function optionalScope(questionToken: boolean, type: ts.TypeNode | undefined): boolean {
  if (!type || !SCOPE_TYPE.test(type.getText())) {
    return false;
  }
  return questionToken || /\|\s*(?:undefined|null)\b|\b(?:undefined|null)\s*\|/.test(type.getText());
}

/** Raw-person and optional-scope violations among one function's parameters. */
function parameterViolations(fn: ts.FunctionLikeDeclaration): number {
  let count = 0;
  for (const parameter of fn.parameters) {
    if (ts.isIdentifier(parameter.name)) {
      const name = parameter.name.text;
      if (SUBJECT_NAME.test(name) && typeIsStringish(parameter.type)) {
        count += 1;
      }
      if (optionalScope(Boolean(parameter.questionToken || parameter.initializer), parameter.type)) {
        count += 1;
      }
    } else if (ts.isObjectBindingPattern(parameter.name)) {
      const inlineMembers = new Map<string, ts.PropertySignature>();
      if (parameter.type && ts.isTypeLiteralNode(parameter.type)) {
        for (const member of parameter.type.members) {
          if (ts.isPropertySignature(member) && member.name) {
            inlineMembers.set(member.name.getText().replace(/["']/g, ""), member);
          }
        }
      }
      for (const element of parameter.name.elements) {
        const key = (element.propertyName ?? element.name).getText().replace(/["']/g, "");
        const member = inlineMembers.get(key);
        if (SUBJECT_NAME.test(key) && typeIsStringish(member?.type)) {
          count += 1;
        }
        if (member && optionalScope(Boolean(member.questionToken), member.type)) {
          count += 1;
        }
      }
    }
    if (!ts.isObjectBindingPattern(parameter.name) && parameter.type && ts.isTypeLiteralNode(parameter.type)) {
      for (const member of parameter.type.members) {
        if (!(ts.isPropertySignature(member) && member.name)) {
          continue;
        }
        const key = member.name.getText().replace(/["']/g, "");
        if (SUBJECT_NAME.test(key) && typeIsStringish(member.type)) {
          count += 1;
        }
        if (optionalScope(Boolean(member.questionToken), member.type)) {
          count += 1;
        }
      }
    }
  }
  return count;
}

/**
 * A use of a maker by name: a call, a call through a namespace (`scopes.systemScope(...)`),
 * a renamed import (`import { systemScope as s }`, counted where it is renamed) or a
 * reference passed on (`const make = systemScope`). A plain import, an export list and the
 * maker's own declaration are not uses.
 */
function isMakerReference(node: ts.Node): node is ts.Identifier {
  if (!ts.isIdentifier(node)) {
    return false;
  }
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) {
    return parent.propertyName === node;
  }
  if (ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return false;
  }
  if ((ts.isFunctionDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) {
    return false;
  }
  return true;
}

function bump(listing: Record<string, number>, key: string, by = 1): void {
  if (by > 0) {
    listing[key] = (listing[key] ?? 0) + by;
  }
}

/** The listing for one TypeScript source. Exported for the scanner's own tests. */
export function scanTypeScript(file: string, source: string): PersonScopeListing {
  const rawSubjectParameters: Record<string, number> = {};
  const unscopedPersonalSql: Record<string, number> = {};
  const scopeMakers: Record<string, number> = {};
  const serverWorkOwnerScopes: Record<string, number> = {};
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const appliers = personFilterFunctions(sourceFile);
  // The scope module is where a checked credential becomes a person: it is the one place a raw id is taken.
  const checkParameters = file !== SCOPE_MODULE;
  const visit = (node: ts.Node) => {
    if (checkParameters && isFunctionLike(node) && node.body) {
      const where = `${file}#${[enclosingPath(node), nodeName(node) ?? "(anonymous)"].filter((part) => part !== "(module)").join(".")}`;
      bump(rawSubjectParameters, where, parameterViolations(node));
    }
    const sql = literalSql(node);
    if (sql !== undefined) {
      const unfiltered = unfilteredPersonalTables(sql);
      const fn = nearestFunction(node);
      if (unfiltered.length > 0 && !(fn && appliers.has(fn)) && !insideSystemScope(node)) {
        bump(unscopedPersonalSql, `${file}#${enclosingPath(node)}`);
      }
    }
    if (isMakerReference(node)) {
      if (SCOPE_MAKERS.test(node.text)) {
        bump(scopeMakers, `${file}#${enclosingPath(node)}`);
      }
      if (SERVER_WORK_OWNER_SCOPES.test(node.text)) {
        bump(serverWorkOwnerScopes, `${file}#${enclosingPath(node)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { rawSubjectParameters, scopeMakers, serverWorkOwnerScopes, unscopedPersonalSql };
}

function sqlComments(source: string): string {
  return source.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

const QUERIES_PREFIX = "server/queries/";
const REGISTRY_MODULE = "server/queries/index.ts";
/** Stands for every registry key: the registry was indexed by a computed key or handed on whole. */
export const ANY_REGISTRY_KEY = "*";

/** The registry key of a `.sql` file, as server/queries/index.ts names it (kebab-case path to camelCase). */
export function registryKey(file: string): string {
  return file
    .slice(QUERIES_PREFIX.length, -".sql".length)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part, index) => {
      const lower = part.toLowerCase();
      return index === 0 ? lower : `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join("");
}

const DETACHED_BLOB_RECLAIM_FILE = "server/stores/blob-reclamation-store.ts";
const DETACHED_BLOB_RECLAIM_QUERY = "recordsDeleteDeleteUnboundBlobCandidates";
const DETACHED_BLOB_BATCH = "DetachedBlobBindingBatch";

interface RegistryUse {
  installWide: number;
  other: number;
  detachedBindingBatch?: number;
}

function usesSerializedDetachedIds(node: ts.Expression | undefined): boolean {
  if (!node || !ts.isArrayLiteralExpression(node) || node.elements.length !== 1) {
    return false;
  }
  const [json] = node.elements;
  if (
    !json ||
    !ts.isCallExpression(json) ||
    !ts.isPropertyAccessExpression(json.expression) ||
    !ts.isIdentifier(json.expression.expression) ||
    json.expression.expression.text !== "JSON" ||
    json.expression.name.text !== "stringify" ||
    json.arguments.length !== 1
  ) {
    return false;
  }
  const [array] = json.arguments;
  if (!array || !ts.isArrayLiteralExpression(array) || array.elements.length !== 1) {
    return false;
  }
  const [spread] = array.elements;
  if (!spread || !ts.isSpreadElement(spread) || !ts.isNewExpression(spread.expression)) {
    return false;
  }
  const set = spread.expression;
  if (!ts.isIdentifier(set.expression) || set.expression.text !== "Set" || set.arguments?.length !== 1) {
    return false;
  }
  const [ids] = set.arguments;
  return (
    !!ids &&
    ts.isPropertyAccessExpression(ids) &&
    ts.isIdentifier(ids.expression) &&
    ids.expression.text === "batch" &&
    ids.name.text === "blobIds"
  );
}

function isPrivateDetachedBlobReclaim(file: string, access: ts.PropertyAccessExpression): boolean {
  if (file !== DETACHED_BLOB_RECLAIM_FILE || access.name.text !== DETACHED_BLOB_RECLAIM_QUERY) {
    return false;
  }
  const call = access.parent;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== "exec") {
    return false;
  }
  const [query, binds] = call.arguments;
  if (
    query !== access ||
    call.arguments.length !== 2 ||
    !usesSerializedDetachedIds(binds)
  ) {
    return false;
  }
  const statement = call.parent;
  const body = statement.parent;
  const fn = body.parent;
  if (
    !ts.isExpressionStatement(statement) ||
    !ts.isBlock(body) ||
    !ts.isFunctionDeclaration(fn) ||
    fn.parent !== access.getSourceFile() ||
    fn.name?.text !== "reclaimDetachedSqliteBlobs" ||
    fn.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) ||
    body.statements.length !== 1 ||
    fn.parameters.length !== 1
  ) {
    return false;
  }
  const [parameter] = fn.parameters;
  if (
    !parameter ||
    !ts.isIdentifier(parameter.name) ||
    parameter.name.text !== "batch" ||
    parameter.questionToken ||
    parameter.initializer ||
    parameter.dotDotDotToken ||
    parameter.type?.getText() !== DETACHED_BLOB_BATCH
  ) {
    return false;
  }
  const declarations = access.getSourceFile().statements;
  const alias = declarations.find(
    (entry): entry is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(entry) && entry.name.text === DETACHED_BLOB_BATCH
  );
  const privateBrand =
    alias !== undefined &&
    !alias.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) &&
    ts.isTypeLiteralNode(alias.type) &&
    alias.type.members.some(
      (member) =>
        ts.isPropertySignature(member) &&
        ts.isComputedPropertyName(member.name) &&
        ts.isIdentifier(member.name.expression) &&
        member.name.expression.text === "detachedBlobBindings" &&
        !member.questionToken &&
        member.type?.getText() === "true"
    );
  return privateBrand && declarations.some(
    (entry) =>
      ts.isVariableStatement(entry) &&
      !entry.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) &&
      entry.declarationList.declarations.some(
        (declaration) =>
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === "detachedBlobBindings" &&
          declaration.type?.getText() === "unique symbol"
      )
  );
}

/**
 * Where each registry query is used: `referenceQueries.<key>` inside a function
 * that takes a `SystemScope`, at the single private detached-binding batch call,
 * or anywhere else. Any other use of the registry
 * (a computed key, the registry passed on) is listed under `ANY_REGISTRY_KEY`. A `.sql` file cannot apply the
 * person filter itself unless its SQL names the owner, so a registry query on a
 * person's table counts as scoped only when every use has the required authority.
 */
export function scanRegistryUses(file: string, source: string): Record<string, RegistryUse> {
  const uses: Record<string, RegistryUse> = {};
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === "referenceQueries" && file !== REGISTRY_MODULE) {
      const parent = node.parent;
      const keyed = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      // A direct qualified member in a type query is erased; it cannot use the registry at runtime.
      const staticTypeLookup = ts.isQualifiedName(parent) && parent.left === node && ts.isTypeQueryNode(parent.parent);
      // A renamed import or export (`referenceQueries as q`) hides its uses under another name.
      // lib/db.ts takes the registry under another name only to export it as `referenceQueries` again.
      const renamed =
        (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
        parent.propertyName === node &&
        parent.name.text !== "referenceQueries" &&
        file !== "lib/db.ts";
      const named =
        !renamed &&
        (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || (ts.isVariableDeclaration(parent) && parent.name === node));
      if (!keyed && !staticTypeLookup && !named) {
        // `referenceQueries[key]`, or the registry handed on: any query may be used here.
        (uses[ANY_REGISTRY_KEY] ??= { installWide: 0, other: 0 }).other += 1;
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "referenceQueries") {
      const entry = (uses[node.name.text] ??= { installWide: 0, other: 0 });
      if (isPrivateDetachedBlobReclaim(file, node)) {
        entry.detachedBindingBatch = (entry.detachedBindingBatch ?? 0) + 1;
      } else if (insideSystemScope(node)) {
        entry.installWide += 1;
      } else {
        entry.other += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uses;
}

export function scanPersonScope(root = RI_ROOT): PersonScopeListing {
  const rawSubjectParameters: Record<string, number> = {};
  const unscopedPersonalSql: Record<string, number> = {};
  const scopeMakers: Record<string, number> = {};
  const serverWorkOwnerScopes: Record<string, number> = {};
  const registryUses: Record<string, RegistryUse> = {};
  const sqlFiles: { file: string; source: string }[] = [];
  for (const directory of SCANNED_DIRECTORIES) {
    for (const path of sourceFiles(join(root, directory)).sort()) {
      const file = relative(root, path).split("\\").join("/");
      const source = readFileSync(path, "utf8");
      if (file.endsWith(".sql")) {
        sqlFiles.push({ file, source });
        continue;
      }
      for (const [key, use] of Object.entries(scanRegistryUses(file, source))) {
        const entry = (registryUses[key] ??= { installWide: 0, other: 0 });
        entry.installWide += use.installWide;
        entry.other += use.other;
        if (use.detachedBindingBatch) {
          entry.detachedBindingBatch = (entry.detachedBindingBatch ?? 0) + use.detachedBindingBatch;
        }
      }
      const listing = scanTypeScript(file, source);
      for (const [key, value] of Object.entries(listing.rawSubjectParameters)) {
        bump(rawSubjectParameters, key, value);
      }
      for (const [key, value] of Object.entries(listing.unscopedPersonalSql)) {
        bump(unscopedPersonalSql, key, value);
      }
      for (const [key, value] of Object.entries(listing.scopeMakers)) {
        bump(scopeMakers, key, value);
      }
      for (const [key, value] of Object.entries(listing.serverWorkOwnerScopes)) {
        bump(serverWorkOwnerScopes, key, value);
      }
    }
  }
  for (const { file, source } of sqlFiles) {
    const key = file.startsWith(QUERIES_PREFIX) ? registryKey(file) : undefined;
    const use = key === undefined ? undefined : registryUses[key];
    // Only this exact candidate query can use the private batch proof. One
    // more occurrence anywhere (including a SystemScope) invalidates that proof.
    const scoped =
      use !== undefined &&
      use.other === 0 &&
      !registryUses[ANY_REGISTRY_KEY] &&
      (key === DETACHED_BLOB_RECLAIM_QUERY
        ? use.detachedBindingBatch === 1 && use.installWide === 0
        : use.installWide > 0);
    if (!scoped && unfilteredPersonalTables(sqlComments(source)).length > 0) {
      bump(unscopedPersonalSql, `${file}#(file)`);
    }
  }
  return { rawSubjectParameters, scopeMakers, serverWorkOwnerScopes, unscopedPersonalSql };
}

export function totals(listing: PersonScopeListing): Record<keyof PersonScopeListing, number> {
  const sum = (record: Record<string, number>) => Object.values(record).reduce((total, value) => total + value, 0);
  return {
    rawSubjectParameters: sum(listing.rawSubjectParameters),
    scopeMakers: sum(listing.scopeMakers),
    serverWorkOwnerScopes: sum(listing.serverWorkOwnerScopes),
    unscopedPersonalSql: sum(listing.unscopedPersonalSql),
  };
}

function sorted(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The baseline file's JSON for a listing. */
export function baselineJson(listing: PersonScopeListing): string {
  return `${JSON.stringify(
    {
      rawSubjectParameters: sorted(listing.rawSubjectParameters),
      scopeMakers: sorted(listing.scopeMakers),
      serverWorkOwnerScopes: sorted(listing.serverWorkOwnerScopes),
      unscopedPersonalSql: sorted(listing.unscopedPersonalSql),
    },
    null,
    2
  )}\n`;
}

export const BASELINE_PATH = join(RI_ROOT, "test/fixtures/person-scope-ratchet.json");

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--write")) {
  const listing = scanPersonScope();
  writeFileSync(BASELINE_PATH, baselineJson(listing));
  process.stdout.write(`${JSON.stringify(totals(listing))}\n`);
}
