// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Three storage tables held totals for the whole install with no way to say whose they were:
 * `dataset_summary_projection`, `dataset_summary_stream_projection` and `retained_size_global`.
 * A person's dataset page now comes from that person's own rows, so no code may read or write them.
 *
 * The tables still exist in the schema for one release, so an older build can run against the same
 * database. This test keeps them unused until the migration that drops them: outside the files that
 * only declare or classify tables, no source file may name them. The drop migration removes the
 * allow-list below together with the tables.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONSOLE_BUILD_DIR } from "./helpers/console-build.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RETIRED = ["dataset_summary_projection", "dataset_summary_stream_projection", "retained_size_global"];

/** Declares or classifies the tables; none of these reads or writes a row. */
const DECLARES_ONLY = new Set([
  "server/backup-table-policy.ts",
  "server/db.ts",
  "server/person-scope-tables.ts",
  "server/postgres-storage.ts",
]);

/** In the schema files a table may be created and nothing else may name it, comments aside. */
const SCHEMA_FILES = new Set(["server/db.ts", "server/postgres-storage.ts"]);

const SOURCE_DIRS = ["cli", "lib", "operations", "runtime", "scripts", "server", "vendor"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "test", "tests", "__tests__", DEFAULT_CONSOLE_BUILD_DIR]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs|sql)$/.test(entry.name) && !/\.test\.(ts|tsx|mts|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

function namingLines(file: string): { line: number; text: string }[] {
  return readFileSync(join(ROOT, file), "utf8")
    .split("\n")
    .flatMap((text, index) => (RETIRED.some((name) => text.includes(name)) ? [{ line: index + 1, text }] : []));
}

const FILES = SOURCE_DIRS.flatMap((dir) => {
  try {
    return sourceFiles(join(ROOT, dir)).map((path) => relative(ROOT, path));
  } catch {
    return [];
  }
});

test("the scan reads real source files", () => {
  assert.ok(FILES.includes("server/records.ts"));
  assert.ok(FILES.includes("server/routes/ref-dataset.ts"));
});

test("no source reads or writes the three retired summary tables", () => {
  const offenders = FILES.filter((file) => !DECLARES_ONLY.has(file)).flatMap((file) =>
    namingLines(file).map(({ line, text }) => `${file}:${line}: ${text.trim()}`)
  );
  assert.deepEqual(offenders, []);
});

test("the schema files only create the retired tables, and the declaring files do nothing else with them", () => {
  const misuse = [...SCHEMA_FILES].flatMap((file) =>
    namingLines(file)
      .filter(({ text }) => !/^\s*(--|\/\/|\*|\/\*)/.test(text) && !/CREATE TABLE IF NOT EXISTS (dataset_summary_projection|dataset_summary_stream_projection|retained_size_global)\b/.test(text))
      .map(({ line, text }) => `${file}:${line}: ${text.trim()}`)
  );
  assert.deepEqual(misuse, []);
});
