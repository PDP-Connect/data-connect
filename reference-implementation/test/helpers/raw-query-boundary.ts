// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scanner behind test/raw-query-boundary.test.ts.
 *
 * A raw query helper runs SQL for whoever calls it: the SQLite handle
 * (`getDb`), the PostgreSQL pool and query and transaction helpers, and the
 * bounded-statement wrapper of lib/db.ts that runs registry queries. A store
 * module (a file under server/stores/) owns its SQL and takes a person scope or
 * a system scope; every other module asks a store. This lists, per source file
 * under server/ and lib/ that is not a store or a raw module itself, which raw
 * helpers it imports. The listing only shrinks: a converted module asks a store
 * instead and its line goes.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const RI_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCANNED_DIRECTORIES = ["server", "lib", "runtime"];

/** The raw helpers, by the module that exports them. */
export const RAW_HELPERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "lib/db.ts": new Set([
    "allowUnboundedReadAcknowledged",
    "exec",
    "execNamedOn",
    "execDynamicSqlAcknowledged",
    "execOn",
    "execReturningMany",
    "execReturningOne",
    "getMany",
    "getOne",
    "getOneOn",
    "iterate",
    "iterateDynamicSqlAcknowledged",
    "referenceQueries",
  ]),
  "server/db.ts": new Set(["getDb", "initDb"]),
  // Left out on purpose: bootstrap and schema setup (initPostgresStorage, bootstrapPostgresSchema,
  // initExistingPostgresRepairStorage) and catalog-only checks (isPostgresReadIndexValid,
  // isPostgresSemanticInstanceHnswUsable), which read no person's rows.
  "server/postgres-storage.ts": new Set([
    "collectPhysicalFootprint",
    "getPostgresBulkPool",
    "getPostgresLockPool",
    "getPostgresPool",
    "postgresBulkQuery",
    "postgresQuery",
    "postgresQueryBounded",
    "postgresQueryWithoutJit",
    "readPostgresLocalDeviceCanonicalizationReceipt",
    "withPostgresBulkTransaction",
    "withPostgresReadOnlyTransaction",
    "withPostgresSnapshotRead",
    "withPostgresTransaction",
  ]),
};

/** Files that may import raw helpers: the store modules and the raw modules themselves. */
export function isStoreModule(file: string): boolean {
  return file.startsWith("server/stores/") || file in RAW_HELPERS;
}

function sourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(path, out);
    } else if (/\.(?:ts|mts)$/.test(entry.name) && !/\.(?:test|d)\.ts$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

function resolveSpecifier(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const target = normalize(join(dirname(file), specifier)).split("\\").join("/");
  return target.replace(/\.js$/, ".ts");
}

/** "file#helper" -> 1 for each raw helper one source file imports. Exported for the scanner's own test. */
export function scanImports(file: string, source: string): Record<string, number> {
  const found: Record<string, number> = {};
  if (isStoreModule(file)) {
    return found;
  }
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const note = (target: string, name: string) => {
    found[`${file}#${target}:${name}`] = 1;
  };
  const visit = (node: ts.Node) => {
    const specifierNode =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    if (specifierNode && ts.isStringLiteral(specifierNode)) {
      const target = resolveSpecifier(file, specifierNode.text);
      const helpers = target ? RAW_HELPERS[target] : undefined;
      if (target && helpers) {
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause;
          if (clause && !clause.isTypeOnly) {
            const bindings = clause.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings)) {
              note(target, "*");
            } else if (bindings && ts.isNamedImports(bindings)) {
              for (const element of bindings.elements) {
                const name = (element.propertyName ?? element.name).text;
                if (!element.isTypeOnly && helpers.has(name)) {
                  note(target, name);
                }
              }
            }
          }
        } else if (ts.isExportDeclaration(node)) {
          if (!node.isTypeOnly) {
            const clause = node.exportClause;
            if (!clause) {
              note(target, "*");
            } else if (ts.isNamedExports(clause)) {
              for (const element of clause.elements) {
                const name = (element.propertyName ?? element.name).text;
                if (helpers.has(name)) {
                  note(target, name);
                }
              }
            }
          }
        } else {
          note(target, "import()");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

export function scanRawQueryImports(root = RI_ROOT): Record<string, number> {
  const listing: Record<string, number> = {};
  for (const directory of SCANNED_DIRECTORIES) {
    for (const path of sourceFiles(join(root, directory)).sort()) {
      const file = relative(root, path).split("\\").join("/");
      Object.assign(listing, scanImports(file, readFileSync(path, "utf8")));
    }
  }
  return listing;
}

export const BASELINE_PATH = join(RI_ROOT, "test/fixtures/raw-query-importers.json");

export function baselineJson(listing: Record<string, number>): string {
  const sorted = Object.fromEntries(Object.entries(listing).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify({ rawQueryImports: sorted }, null, 2)}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--write")) {
  const listing = scanRawQueryImports();
  writeFileSync(BASELINE_PATH, baselineJson(listing));
  const files = new Set(Object.keys(listing).map((key) => key.split("#")[0]));
  process.stdout.write(`${JSON.stringify({ files: files.size, imports: Object.keys(listing).length })}\n`);
}
