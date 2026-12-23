// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What in the server's source can end a permission. Ending functions are mostly handed to route modules as context
 * properties, so this goes by name: a name in `follow` can end wherever it is used. Within one file the walk also
 * follows its own helpers. Across files nothing is assumed: a new exported function or context property that reaches
 * an ending is reported until it is followed or given a reason, so the list cannot fall behind the code.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = new URL("../../", import.meta.url).pathname;
const SOURCE_DIRS = ["server", "operations", "lib", "runtime"];
/** The statements that end a permission without calling a function that does. */
const RAW_ENDING_SQL = /UPDATE (grants|grant_packages)\b[^;]*?SET status = 'revoked'/;
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

export interface EndingReach {
  /** `METHOD /path` of every route registration that uses a followed name, or a helper of its file that does. */
  readonly routes: readonly string[];
  /** Exported functions and context properties that reach an ending and are in neither list. */
  readonly unlisted: readonly string[];
}

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

const some = (node: ts.Node, test: (child: ts.Node) => boolean): boolean =>
  ts.forEachChild(node, (child) => test(child) || undefined) ?? false;

/** `app.post(...)`, or a route module's own `post(...)`, with the path written out or held in a named constant. */
function routeKey(node: ts.Node, paths: ReadonlyMap<string, string>): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
  const first = node.arguments[0];
  if (!(METHODS.has(method) && first && node.arguments.length > 1)) return null;
  const path = ts.isStringLiteralLike(first) ? first.text : ts.isIdentifier(first) ? paths.get(first.text) : undefined;
  return path?.startsWith("/") ? `${method.toUpperCase()} ${path}` : null;
}

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    ? unwrap(node.expression) : node;
}

/** `name`, or `file.ts:name` for a name too common to follow everywhere. */
export function findEndingReach(follow: readonly string[], decided: readonly string[]): EndingReach {
  const files = SOURCE_DIRS.flatMap(sourceFiles).map((path) =>
    ts.createSourceFile(path, readFileSync(join(ROOT, path), "utf8"), ts.ScriptTarget.Latest, true));
  const paths = new Map<string, string>();
  const constants = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      paths.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, constants);
  };
  files.forEach(constants);
  const routes = new Set<string>();
  const unlisted = new Set<string>();
  for (const file of files) {
    const path = file.fileName;
    const scoped = (names: readonly string[]) =>
      new Set(names.flatMap((entry) => (entry.includes(":") ? (path.endsWith(`/${entry.split(":")[0]}`) ? [entry.split(":")[1]] : []) : [entry])));
    const followed = scoped(follow);
    const stopped = scoped(decided);
    const listed = (name: string) => followed.has(name) || stopped.has(name);
    const registers = (node: ts.Node): boolean => routeKey(node, paths) !== null || some(node, registers);
    const local = new Set<string>();
    const uses = (node: ts.Node): boolean => {
      // A type only describes a function; it cannot run it.
      if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return false;
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const names = (ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) && parent.name === node;
        return !names && (followed.has(node.text) || local.has(node.text));
      }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && RAW_ENDING_SQL.test(node.getText())) return true;
      return some(node, uses);
    };

    // The file's own helpers: every named function or function value, until no new one is found.
    let grew = true;
    const mark = (name: ts.Node | undefined, body: ts.Node) => {
      if (!name || !ts.isIdentifier(name) || local.has(name.text) || stopped.has(name.text) || registers(body) || !uses(body)) return;
      local.add(name.text);
      grew = true;
    };
    const helpers = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.body) mark(node.name, node.body);
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const value = unwrap(node.initializer);
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isCallExpression(value)) {
          if (ts.isSourceFile(node.parent.parent.parent) || !ts.isCallExpression(value)) mark(node.name, value);
        }
      }
      ts.forEachChild(node, helpers);
    };
    while (grew) {
      grew = false;
      helpers(file);
    }

    for (const statement of file.statements) {
      const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      const names = ts.isFunctionDeclaration(statement) && statement.name ? [statement.name]
        : ts.isVariableStatement(statement) ? statement.declarationList.declarations.map((d) => d.name).filter(ts.isIdentifier) : [];
      for (const name of names) if (local.has(name.text) && !listed(name.text)) unlisted.add(`${path}: export ${name.text}`);
    }

    const visit = (node: ts.Node) => {
      // A property handed one of these functions passes it on under its own name.
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && !listed(node.name.text)) {
        const value = unwrap(node.initializer);
        const passes = ts.isIdentifier(value) || ts.isPropertyAccessExpression(value) || ts.isArrowFunction(value) || ts.isFunctionExpression(value);
        if (passes && uses(value)) unlisted.add(`${path}: property ${node.name.text}`);
      }
      if (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent) && ts.isIdentifier(node.name)
        && node.body && !listed(node.name.text) && uses(node.body)) unlisted.add(`${path}: property ${node.name.text}`);
      const key = routeKey(node, paths);
      if (key && ts.isCallExpression(node) && node.arguments.slice(1).some(uses)) routes.add(key);
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { routes: [...routes].sort(), unlisted: [...unlisted].sort() };
}
