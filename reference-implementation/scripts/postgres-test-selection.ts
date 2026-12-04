// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parse } from "@babel/parser";
import { realpath, readFile, stat } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";

const BACKEND_INDEPENDENT_REASON =
  "static import graph resolves only to local modules and allowlisted Node built-ins; no backend, environment, network, or child-process access was found";

const ALLOWED_NODE_BUILTINS = new Set([
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "fs",
  "fs/promises",
  "os",
  "path",
  "querystring",
  "stream",
  "string_decoder",
  "test",
  "timers",
  "timers/promises",
  "url",
  "util",
  "util/types",
]);

const BACKEND_MODULE_PATH_SEGMENTS = new Set([
  "database",
  "databases",
  "db",
  "migrations",
  "migration",
  "postgres",
  "postgresql",
  "provision",
  "provisioning",
  "runtime",
  "server",
  "sqlite",
  "storage",
  "stores",
]);

const BACKEND_MODULE_NAME = /(?:^|[._-])(database|databases|db|migration|migrations|postgres|postgresql|provision|provisioning|server|sqlite|storage|stores)(?:[._-]|$)/i;
const STORAGE_ENV_NAME = /^(?:DATABASE_URL|POSTGRES_[A-Z0-9_]+|POSTGRES_URL|PG(?:HOST|PORT|DATABASE|USER|PASSWORD|SSLMODE)|SQLITE_[A-Z0-9_]+|STORAGE_PROFILE|PDPP_(?:DATABASE(?:_[A-Z0-9_]+)?|DB_PATH|STORAGE(?:_[A-Z0-9_]+)?|TEST_PROFILE|TEST_POSTGRES(?:_[A-Z0-9_]+)?))$/;
const SAFE_PROCESS_PROPERTIES = new Set(["arch", "platform", "release", "version", "versions"]);
const PROCESS_BOUNDARY_CALLS = new Set([
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
  "Worker",
  "SharedWorker",
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
]);
const GLOBAL_EFFECT_IDENTIFIERS = new Set(["fetch", "SharedWorker", "WebSocket", "Worker", "XMLHttpRequest"]);
const DYNAMIC_CODE_IDENTIFIERS = new Set([
  "__dirname",
  "__filename",
  "eval",
  "exports",
  "Function",
  "global",
  "globalThis",
  "module",
  "require",
  "self",
  "window",
]);

const INDEPENDENT_SELECTION_MODE = "postgres-sensitive-only" as const;
const FULL_SELECTION_MODE = "full" as const;

export type PostgresTestSelectionMode = typeof INDEPENDENT_SELECTION_MODE | typeof FULL_SELECTION_MODE;

export interface SkippedBackendIndependentFile {
  file: string;
  reason: typeof BACKEND_INDEPENDENT_REASON;
}

export interface PostgresTestSelection {
  mode: PostgresTestSelectionMode;
  files: string[];
  skippedBackendIndependent: SkippedBackendIndependentFile[];
}

interface SourceAnalysis {
  imports: string[];
  unsafeReason?: string;
}

type AstNode = Record<string, unknown>;

function asRecord(value: unknown): AstNode | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as AstNode) : undefined;
}

function stringValue(node: unknown): string | undefined {
  const record = asRecord(node);
  return record && typeof record.value === "string" ? record.value : undefined;
}

function identifierName(node: unknown): string | undefined {
  const record = asRecord(node);
  return record?.type === "Identifier" && typeof record.name === "string" ? record.name : undefined;
}

function moduleSpecifierFromNode(node: AstNode): string | undefined {
  if (
    node.type === "ImportDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration"
  ) {
    return stringValue(node.source);
  }
  return undefined;
}

function analyzeSource(source: string, file: string): SourceAnalysis {
  let ast: unknown;
  try {
    ast = parse(source, { sourceFilename: file, sourceType: "unambiguous", plugins: ["typescript", "jsx"] });
  } catch {
    return { imports: [], unsafeReason: `cannot parse ${file}; unknown syntax fails closed` };
  }

  const imports: string[] = [];
  let unsafeReason: string | undefined;
  const visited = new Set<object>();

  function walk(value: unknown, parent?: AstNode): void {
    if (unsafeReason) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, parent);
      return;
    }
    const node = asRecord(value);
    if (!node || visited.has(node)) return;
    visited.add(node);

    const staticModule = moduleSpecifierFromNode(node);
    const isImport = node.type === "ImportDeclaration";
    const isReExport =
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source !== undefined &&
      node.source !== null;
    if ((isImport || isReExport) && !staticModule) {
      unsafeReason = `contains an unresolved static import in ${file}`;
      return;
    }
    if (staticModule) imports.push(staticModule);

    const callee = asRecord(node.callee);
    const calleeName = identifierName(callee);
    if (node.type === "ImportExpression" || (node.type === "CallExpression" && callee?.type === "Import")) {
      unsafeReason = `uses a dynamic import in ${file}`;
      return;
    }
    if (
      (node.type === "CallExpression" || node.type === "OptionalCallExpression") &&
      (calleeName === "require" || calleeName === "eval" || PROCESS_BOUNDARY_CALLS.has(calleeName ?? ""))
    ) {
      unsafeReason = `uses ${calleeName} in ${file}; child, network, or dynamic code effects cannot be ruled out`;
      return;
    }
    if (node.type === "NewExpression" && PROCESS_BOUNDARY_CALLS.has(calleeName ?? "")) {
      unsafeReason = `constructs ${calleeName} in ${file}; process or network effects cannot be ruled out`;
      return;
    }
    if (node.type === "Identifier" && typeof node.name === "string" && DYNAMIC_CODE_IDENTIFIERS.has(node.name)) {
      unsafeReason = `uses dynamic or CommonJS runtime access ${node.name} in ${file}`;
      return;
    }
    if (node.type === "Identifier" && typeof node.name === "string" && GLOBAL_EFFECT_IDENTIFIERS.has(node.name)) {
      const isTypeQuery = parent?.type === "TSTypeQuery" && parent.exprName === node;
      if (!isTypeQuery) {
        unsafeReason = `references global network or worker API ${node.name} in ${file}`;
        return;
      }
    }
    if (
      (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      node.computed === true &&
      GLOBAL_EFFECT_IDENTIFIERS.has(stringValue(node.property) ?? "")
    ) {
      unsafeReason = `references computed global network or worker API ${stringValue(node.property)} in ${file}`;
      return;
    }
    if (
      (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      (identifierName(node.property) === "env" || stringValue(node.property) === "env") &&
      asRecord(node.object)?.type === "MetaProperty"
    ) {
      unsafeReason = `reads import.meta.env in ${file}`;
      return;
    }
    if (node.type === "Identifier" && (node.name === "Deno" || node.name === "Bun")) {
      unsafeReason = `uses ${String(node.name)} state in ${file}; environment or process effects cannot be ruled out`;
      return;
    }
    if (node.type === "Identifier" && node.name === "process") {
      const property = parent?.object === node ? parent.property : undefined;
      const propertyName = identifierName(property) ?? stringValue(property);
      if (propertyName === "env") {
        unsafeReason = `reads process.env in ${file}`;
        return;
      }
      if (parent?.object === node && propertyName && SAFE_PROCESS_PROPERTIES.has(propertyName)) {
        // These immutable runtime facts do not select storage or start work.
      } else {
        unsafeReason = `uses an unrecognized process property or alias in ${file}; environment or process effects cannot be ruled out`;
        return;
      }
    }
    if (node.type === "Identifier" && typeof node.name === "string" && STORAGE_ENV_NAME.test(node.name)) {
      unsafeReason = `references storage profile environment name ${node.name} in ${file}`;
      return;
    }
    if (node.type === "StringLiteral" && typeof node.value === "string" && STORAGE_ENV_NAME.test(node.value)) {
      unsafeReason = `references storage profile environment name ${node.value} in ${file}`;
      return;
    }

    for (const [key, child] of Object.entries(node)) {
      if (key !== "loc" && key !== "start" && key !== "end" && key !== "extra" && key !== "comments") {
        walk(child, node);
      }
    }
  }

  walk(ast);
  return unsafeReason ? { imports, unsafeReason } : { imports };
}

function pathAsPosix(path: string): string {
  return path.split(sep).join("/");
}

function backendModulePathReason(root: string, file: string): string | undefined {
  const relativeFile = pathAsPosix(relative(root, file));
  const segments = relativeFile.split("/");
  if (segments.some((segment) => BACKEND_MODULE_PATH_SEGMENTS.has(segment.toLowerCase()))) {
    return `reaches backend module path ${relativeFile}`;
  }
  if (segments.some((segment) => BACKEND_MODULE_NAME.test(segment.replace(/\.[^.]+$/, "")))) {
    return `reaches backend module name ${relativeFile}`;
  }
  return undefined;
}

function sourceCandidates(target: string): string[] {
  const extension = extname(target);
  const substitutions: Record<string, string[]> = {
    ".cjs": [".cts", ".cjs"],
    ".js": [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"],
    ".mjs": [".mts", ".mjs"],
  };
  if (extension) {
    return [...(substitutions[extension] ?? [extension]), ".json"].map((suffix) => `${target.slice(0, -extension.length)}${suffix}`);
  }
  const suffixes = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];
  return [...suffixes.map((suffix) => `${target}${suffix}`), ...suffixes.map((suffix) => resolve(target, `index${suffix}`))];
}

async function resolveLocalModule(root: string, importer: string, specifier: string): Promise<string | undefined> {
  const target = resolve(dirname(importer), specifier);
  for (const candidate of sourceCandidates(target)) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      const canonical = await realpath(candidate);
      const fromRoot = relative(root, canonical);
      if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || resolve(root, fromRoot) !== canonical) {
        return undefined;
      }
      return canonical;
    } catch {
      // Try the next TypeScript/JavaScript extension or index file.
    }
  }
  return undefined;
}

function allowedNodeBuiltin(specifier: string): boolean {
  const normalized = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  return ALLOWED_NODE_BUILTINS.has(normalized);
}

async function moduleUnsafeReason(
  root: string,
  file: string,
  visiting: ReadonlySet<string>,
  cache: Map<string, string | undefined>
): Promise<string | undefined> {
  const canonical = await realpath(file).catch(() => undefined);
  if (!canonical) return `cannot resolve source file ${file}`;
  const fromRoot = relative(root, canonical);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || resolve(root, fromRoot) !== canonical) {
    return `reaches a module outside reference-implementation: ${canonical}`;
  }
  const cached = cache.get(canonical);
  if (cache.has(canonical)) return cached;
  if (visiting.has(canonical)) return `contains a cyclic module dependency at ${pathAsPosix(relative(root, canonical))}`;

  const pathReason = backendModulePathReason(root, canonical);
  if (pathReason) {
    cache.set(canonical, pathReason);
    return pathReason;
  }

  let source: string;
  try {
    source = await readFile(canonical, "utf8");
  } catch {
    const reason = `cannot read source file ${canonical}`;
    cache.set(canonical, reason);
    return reason;
  }
  const analysis = analyzeSource(source, pathAsPosix(relative(root, canonical)));
  if (analysis.unsafeReason) {
    cache.set(canonical, analysis.unsafeReason);
    return analysis.unsafeReason;
  }

  const nextVisiting = new Set(visiting);
  nextVisiting.add(canonical);
  for (const specifier of analysis.imports) {
    if (allowedNodeBuiltin(specifier)) continue;
    if (!specifier.startsWith(".") || specifier.startsWith("..\\")) {
      const reason = `uses uninspected module ${JSON.stringify(specifier)} in ${pathAsPosix(relative(root, canonical))}`;
      cache.set(canonical, reason);
      return reason;
    }
    const dependency = await resolveLocalModule(root, canonical, specifier);
    if (!dependency) {
      const reason = `cannot resolve local module ${JSON.stringify(specifier)} from ${pathAsPosix(relative(root, canonical))}`;
      cache.set(canonical, reason);
      return reason;
    }
    const dependencyReason = await moduleUnsafeReason(root, dependency, nextVisiting, cache);
    if (dependencyReason) {
      const reason = `${pathAsPosix(relative(root, canonical))} imports ${pathAsPosix(relative(root, dependency))}: ${dependencyReason}`;
      cache.set(canonical, reason);
      return reason;
    }
  }

  cache.set(canonical, undefined);
  return undefined;
}

/** Classify discovered reference test files from their current static import graph. */
export async function classifyBackendIndependentTestFiles(
  referenceRoot: string,
  files: readonly string[]
): Promise<{ file: string; backendIndependent: boolean; reason: string }[]> {
  const root = await realpath(referenceRoot);
  const cache = new Map<string, string | undefined>();
  const classifications: { file: string; backendIndependent: boolean; reason: string }[] = [];
  for (const file of files) {
    const absolute = resolve(root, file);
    const unsafeReason = await moduleUnsafeReason(root, absolute, new Set(), cache);
    classifications.push({
      file,
      backendIndependent: unsafeReason === undefined,
      reason: unsafeReason ?? BACKEND_INDEPENDENT_REASON,
    });
  }
  return classifications;
}

/**
 * Choose the PostgreSQL lane's file list. Normal PostgreSQL runs execute only
 * files proven backend-sensitive; scheduled, integration-push, and explicit
 * full-matrix runs execute the complete suite.
 */
export async function selectPostgresTestFiles(
  referenceRoot: string,
  files: readonly string[],
  fullMatrix: boolean
): Promise<PostgresTestSelection> {
  if (fullMatrix) {
    return { mode: FULL_SELECTION_MODE, files: [...files], skippedBackendIndependent: [] };
  }
  const classifications = await classifyBackendIndependentTestFiles(referenceRoot, files);
  const skippedBackendIndependent = classifications
    .filter((classification) => classification.backendIndependent)
    .map(({ file, reason }) => ({ file, reason: reason as typeof BACKEND_INDEPENDENT_REASON }));
  const independent = new Set(skippedBackendIndependent.map(({ file }) => file));
  return {
    mode: INDEPENDENT_SELECTION_MODE,
    files: files.filter((file) => !independent.has(file)),
    skippedBackendIndependent,
  };
}

export const backendIndependentReason = BACKEND_INDEPENDENT_REASON;
