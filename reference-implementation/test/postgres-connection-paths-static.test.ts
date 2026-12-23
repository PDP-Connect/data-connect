// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Static check that no path opens a PostgreSQL connection without going through
 * the test-database check (`server/postgres-test-database-guard.ts`).
 *
 * The guard only protects the owner's database if every connection path uses
 * it. New helpers and scripts are written all the time, so this test reads the
 * source tree and fails when a file opens a `pg` pool or client, or calls the
 * storage initialisers, with no call into the check and no entry here saying
 * why it needs none.
 *
 * It also pins the two lists a reviewer must see change: the one place the
 * production server declares itself, and the names of the owner operations.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const referenceImplementationRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(referenceImplementationRoot, "..");

const SCANNED_ROOTS = [
  "reference-implementation/server",
  "reference-implementation/scripts",
  "reference-implementation/cli",
  "reference-implementation/lib",
  "reference-implementation/test",
  "scripts",
  "deploy",
];
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "fixtures", "quality", ".pool"]);
const SOURCE_FILE = /\.(?:ts|mts|js|mjs)$/;
const TEST_FILE = /\.test\.(?:ts|mts|js|mjs)$|\.source\.ts$/;

/** A value import of `pg` (a type-only import cannot open a connection). */
const PG_VALUE_IMPORT = /^import\s+(?!type\b)[^;]*?from\s+["']pg["']|require\(\s*["']pg["']\s*\)/m;
/** Opens a pool or client. A string of test code that spawns a child program counts too. */
const OPENS_CONNECTION = /\bnew\s+(?:pg\.)?(?:Pool|Client)\s*\(/;
const CALLS_STORAGE_INIT = /\b(?:initPostgresStorage|initExistingPostgresRepairStorage)\s*\(/;
const CHECK_CALL =
  /\b(?:assertTestDatabaseMarker|assertTestDatabase|provisionTestDatabase|admitOwnerOperationDatabase|declareOwnerOperation)\s*\(/;
/** What a test file may import so that its database URL has already been admitted. */
const ADMITTED_URL_SOURCE =
  /postgres-test-urls|postgres-temp-database|dedicated-postgres-test-url|postgres-test-database-guard|initPostgresStorage/;

/**
 * Files that open a connection and need no call into the check, each with the
 * reason. Keep this short: a new entry is a decision a reviewer must read.
 */
const OPENS_WITHOUT_CHECK_CALL: Readonly<Record<string, string>> = {
  "reference-implementation/server/postgres-storage.ts":
    "initPostgresStorage and initExistingPostgresRepairStorage run the check before any pool exists; the other clients open on the already-admitted URL.",
  "reference-implementation/server/postgres-test-database-guard.ts":
    "It is the check; it opens only the marker connection.",
  "reference-implementation/scripts/run-tests.ts":
    "The test runner. It refuses any address that is not the dedicated loopback listener before it opens an admin connection, and every per-file database it creates is stamped through scripts/postgres-test-template.ts.",
  "reference-implementation/server/bounded-pg-statement.ts":
    "Its cancel connection reuses the connection settings of a statement already running on a database the caller admitted.",
  "reference-implementation/server/postgres-relation-key-indexes.ts":
    "Its callers are the server, whose database was admitted at start-up, and scripts/build-relation-key-indexes.ts, which calls admitOwnerOperationDatabase before it.",
  "reference-implementation/test/helpers/people/fence-faults.ts":
    "A test helper: the caller passes the URL of the database its test already admitted, and the helper only holds a lock there.",
  "reference-implementation/test/postgres-commit-abort-race.test.ts":
    "No connection is made: a fake client replaces the pg client.",
  "reference-implementation/scripts/migrate-storage/postgres-target.ts":
    "openPostgresTarget and bootstrapTargetSchema call declareOwnerOperation; the check call is in the same file.",
};

/** The only code that may declare the production server, and where. */
const PRODUCTION_DECLARATION_FILE = "reference-implementation/server/index.ts";

/**
 * Every owner operation. A new command that opens the owner's database must be
 * added here, which puts its name in front of a reviewer.
 */
const OWNER_OPERATIONS = [
  "adjudicate-orphaned-runs",
  "apply-browser-surface-replacement-correction",
  "build-relation-key-indexes",
  "compact-record-history",
  "compact-record-history-dry-run-all",
  "connector-cursor-reset",
  "connector-instance-groups-migrate",
  "erase-earlier-owner-deletes",
  "gmail-backfill-target-extend",
  "gmail-delta-blanked-envelope-restore",
  "mark-storage-restored",
  "migrate-slack-env-config-to-spine",
  "migrate-storage",
  "orphaned-record-disposition-dry-run",
  "record-current-projection-repair",
  "record-current-projection-scan-all",
  "requeue-fabricated-too-large-detail-gaps",
  "requeue-quarantined-detail-gaps",
  "reset-owner-password",
  "seed",
  "transplanted-archive-binding-repair",
  "verify-client-domains",
];

type SourceTree = ReadonlyMap<string, string>;

function listSources(directory: string, into: Map<string, string>): void {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry);
    if (SKIPPED_DIRECTORIES.has(entry)) continue;
    const stats = statSync(path);
    if (stats.isDirectory()) {
      listSources(path, into);
    } else if (SOURCE_FILE.test(entry)) {
      into.set(relative(repoRoot, path), readFileSync(path, "utf8"));
    }
  }
}

function readSourceTree(): SourceTree {
  const sources = new Map<string, string>();
  for (const root of SCANNED_ROOTS) {
    listSources(join(repoRoot, root), sources);
  }
  return sources;
}

/** Drop comments, so a sentence that names `initPostgresStorage(` is not read as a call. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

function opensConnection(source: string): boolean {
  return PG_VALUE_IMPORT.test(source) && OPENS_CONNECTION.test(source);
}

/** Paths that open a database without going through the check. Pure, so a test can feed it a bad file. */
export function findUnguardedConnectionPaths(
  sources: SourceTree,
  allowed: Readonly<Record<string, string>> = OPENS_WITHOUT_CHECK_CALL,
): string[] {
  const unguarded: string[] = [];
  for (const [path, rawSource] of sources) {
    const source = withoutComments(rawSource);
    const isTest = TEST_FILE.test(path) || path.startsWith("reference-implementation/test/");
    if (opensConnection(source) && !(CHECK_CALL.test(source) || path in allowed)) {
      // A test file is covered when its URL comes from a source that already ran the check.
      if (!(isTest && ADMITTED_URL_SOURCE.test(source))) {
        unguarded.push(`${path}: opens a pg connection with no call into the test-database check`);
      }
    }
    const isStorageInitCaller = CALLS_STORAGE_INIT.test(source) && !path.endsWith("server/postgres-storage.ts");
    if (isStorageInitCaller && !isTest && path !== PRODUCTION_DECLARATION_FILE && !CHECK_CALL.test(source)) {
      unguarded.push(`${path}: calls a storage initialiser without declaring an owner operation`);
    }
  }
  return unguarded;
}

test("every path that opens a PostgreSQL connection goes through the test-database check", () => {
  const unguarded = findUnguardedConnectionPaths(readSourceTree());
  assert.deepEqual(
    unguarded,
    [],
    `Route these through server/postgres-test-database-guard.ts:\n${unguarded.join("\n")}`,
  );
});

test("a new helper that opens a pool with no check is caught", () => {
  const sources: SourceTree = new Map([
    [
      "reference-implementation/test/helpers/new-driver.ts",
      'import { Pool } from "pg";\nexport const open = (connectionString: string) => new Pool({ connectionString });\n',
    ],
    [
      "reference-implementation/scripts/new-repro.ts",
      'import pg from "pg";\nconst client = new pg.Client({ connectionString: process.env.PDPP_DATABASE_URL });\n',
    ],
    [
      "reference-implementation/scripts/new-repro-storage.ts",
      'import { initPostgresStorage } from "../server/postgres-storage.ts";\nawait initPostgresStorage({ backend: "postgres", databaseUrl: process.env.PDPP_DATABASE_URL });\n',
    ],
  ]);
  const unguarded = findUnguardedConnectionPaths(sources);
  assert.equal(unguarded.length, 3, unguarded.join("\n"));
});

test("a helper that calls the check, or a test that takes an admitted URL, passes", () => {
  const sources: SourceTree = new Map([
    [
      "reference-implementation/test/helpers/new-driver.ts",
      'import { Pool } from "pg";\nimport { assertTestDatabaseMarker } from "../../server/postgres-test-database-guard.ts";\nexport async function open(connectionString: string) {\n  await assertTestDatabaseMarker(connectionString);\n  return new Pool({ connectionString });\n}\n',
    ],
    [
      "reference-implementation/test/new.test.ts",
      'import { Pool } from "pg";\nimport { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";\nnew Pool({ connectionString: configuredPostgresTestUrl });\n',
    ],
    ["reference-implementation/test/type-only.test.ts", 'import type { Pool } from "pg";\nexport type P = Pool;\n'],
  ]);
  assert.deepEqual(findUnguardedConnectionPaths(sources), []);
});

test("the production server declares itself in exactly one place: the entry-point block of server/index.ts", () => {
  const sources = readSourceTree();
  const declarers = [...sources]
    .filter(([path, source]) => !TEST_FILE.test(path) && /\bdeclareProductionServerProcess\s*\(/.test(source))
    .map(([path]) => path)
    // The function's own definition lives in the guard module.
    .filter((path) => !path.endsWith("server/postgres-test-database-guard.ts"));
  assert.deepEqual(declarers, [PRODUCTION_DECLARATION_FILE]);

  const index = sources.get(PRODUCTION_DECLARATION_FILE) ?? "";
  assert.equal(index.match(/\bdeclareProductionServerProcess\s*\(/g)?.length, 1);
  const entryBlock = index.indexOf("if (isMainModule(import.meta.url, process.argv[1]))");
  assert.ok(entryBlock >= 0, "server/index.ts lost its entry-point block");
  assert.ok(
    index.indexOf("declareProductionServerProcess();", entryBlock) > entryBlock,
    "the declaration must sit inside the entry-point block, not in an exported function tests call",
  );
});

test("the owner operations are exactly the reviewed list", () => {
  const found = new Set<string>();
  for (const [path, source] of readSourceTree()) {
    if (TEST_FILE.test(path) || path.endsWith("server/postgres-test-database-guard.ts")) continue;
    for (const match of source.matchAll(/\b(?:declareOwnerOperation|admitOwnerOperationDatabase)\(\s*"([^"]+)"/g)) {
      found.add(match[1] as string);
    }
  }
  assert.deepEqual([...found].sort(), [...OWNER_OPERATIONS].sort());
});
