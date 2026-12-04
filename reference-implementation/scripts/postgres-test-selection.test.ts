// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  backendIndependentReason,
  classifyBackendIndependentTestFiles,
  selectPostgresTestFiles,
} from "./postgres-test-selection.ts";

async function makeFixture(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "postgres-test-selection-"));
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return root;
}

test("a direct import from a backend module is sensitive", async (t) => {
  const root = await makeFixture({
    "test/direct.test.ts": 'import { connect } from "../server/database.ts";\nvoid connect;\n',
    "server/database.ts": "export function connect() {}\n",
    "test/adapter.test.ts": 'import { open } from "../storage/adapter.ts";\nvoid open;\n',
    "storage/adapter.ts": "export function open() {}\n",
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const classifications = await classifyBackendIndependentTestFiles(root, [
    "test/direct.test.ts",
    "test/adapter.test.ts",
  ]);
  assert.ok(classifications.every(({ backendIndependent }) => !backendIndependent));
  assert.match(classifications[0]?.reason ?? "", /backend module path server\/database\.ts/);
  assert.match(classifications[1]?.reason ?? "", /backend module path storage\/adapter\.ts/);
});

test("a transitive import from a backend module is sensitive", async (t) => {
  const root = await makeFixture({
    "test/transitive.test.ts": 'import { open } from "./helpers/fixture.ts";\nvoid open;\n',
    "test/helpers/fixture.ts": 'export { open } from "../../runtime/database.ts";\n',
    "runtime/database.ts": "export function open() {}\n",
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const [classification] = await classifyBackendIndependentTestFiles(root, ["test/transitive.test.ts"]);
  assert.equal(classification?.backendIndependent, false);
  assert.match(classification?.reason ?? "", /runtime\/database\.ts/);
});

test("dynamic imports, child process spawns, and environment reads fail closed", async (t) => {
  const root = await makeFixture({
    "test/dynamic.test.ts": 'await import("../server/index.ts");\n',
    "test/spawn.test.ts": 'import { spawn } from "node:child_process";\nspawn("node", []);\n',
    "test/environment.test.ts": 'const profile = process.env.PDPP_TEST_PROFILE;\nvoid profile;\n',
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const classifications = await classifyBackendIndependentTestFiles(root, [
    "test/dynamic.test.ts",
    "test/spawn.test.ts",
    "test/environment.test.ts",
  ]);
  assert.equal(classifications.length, 3);
  assert.ok(classifications.every(({ backendIndependent }) => !backendIndependent));
  assert.match(classifications[0]?.reason ?? "", /dynamic import/);
  assert.match(classifications[1]?.reason ?? "", /spawn|uninspected module/);
  assert.match(classifications[2]?.reason ?? "", /process\.env/);
});

test("capturing a global network API also fails closed", async (t) => {
  const root = await makeFixture({
    "test/network-alias.test.ts": "const request = fetch;\nvoid request;\n",
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const [classification] = await classifyBackendIndependentTestFiles(root, ["test/network-alias.test.ts"]);
  assert.equal(classification?.backendIndependent, false);
  assert.match(classification?.reason ?? "", /global network or worker API fetch/);
});

test("type-only references to a global network API stay backend-independent", async (t) => {
  const root = await makeFixture({
    "test/fetch-type.test.ts": 'import test from "node:test";\ntype Fetcher = typeof fetch;\ntest("type", () => {});\n',
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const [classification] = await classifyBackendIndependentTestFiles(root, ["test/fetch-type.test.ts"]);
  assert.equal(classification?.backendIndependent, true, classification?.reason ?? "classification missing");
});

test("filesystem access fails closed because it can read backend data or environment files", async (t) => {
  const root = await makeFixture({
    "test/filesystem.test.ts": 'import { readFile } from "node:fs/promises";\nvoid readFile("/proc/self/environ");\n',
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const [classification] = await classifyBackendIndependentTestFiles(root, ["test/filesystem.test.ts"]);
  assert.equal(classification?.backendIndependent, false);
  assert.match(classification?.reason ?? "", /uninspected module.*node:fs\/promises/);
});

test("uninspected packages, unresolved imports, and import cycles fail closed", async (t) => {
  const root = await makeFixture({
    "test/package.test.ts": 'import { run } from "unknown-storage-client";\nvoid run;\n',
    "test/missing.test.ts": 'import { run } from "./missing.ts";\nvoid run;\n',
    "test/cycle.test.ts": 'import "./cycle-helper.ts";\n',
    "test/cycle-helper.ts": 'import "./cycle.test.ts";\n',
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const classifications = await classifyBackendIndependentTestFiles(root, [
    "test/package.test.ts",
    "test/missing.test.ts",
    "test/cycle.test.ts",
  ]);
  assert.ok(classifications.every(({ backendIndependent }) => !backendIndependent));
  assert.match(classifications[0]?.reason ?? "", /uninspected module/);
  assert.match(classifications[1]?.reason ?? "", /cannot resolve local module/);
  assert.match(classifications[2]?.reason ?? "", /cyclic module dependency/);
});

test("local modules with allowlisted Node imports are backend-independent", async (t) => {
  const root = await makeFixture({
    "test/format.test.ts":
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { format } from "../lib/format.ts";\ntest("format", () => assert.equal(format("a"), "A"));\n',
    "lib/format.ts": 'export function format(value: string): string { return value.toUpperCase(); }\n',
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const [classification] = await classifyBackendIndependentTestFiles(root, ["test/format.test.ts"]);
  assert.equal(classification?.backendIndependent, true, classification?.reason ?? "classification missing");
  assert.equal(classification?.reason, backendIndependentReason);
});

test("PostgreSQL selection skips only proven-independent files, unless full matrix is requested", async (t) => {
  const root = await makeFixture({
    "test/pure.test.ts": 'import test from "node:test";\ntest("pure", () => {});\n',
    "test/backend.test.ts": 'import { open } from "../server/database.ts";\nvoid open;\n',
    "server/database.ts": "export function open() {}\n",
  });
  t.after(() => rm(root, { force: true, recursive: true }));

  const files = ["test/pure.test.ts", "test/backend.test.ts"];
  const filtered = await selectPostgresTestFiles(root, files, false);
  assert.equal(filtered.mode, "postgres-sensitive-only");
  assert.deepEqual(filtered.files, ["test/backend.test.ts"]);
  assert.deepEqual(filtered.skippedBackendIndependent, [{ file: "test/pure.test.ts", reason: backendIndependentReason }]);

  const full = await selectPostgresTestFiles(root, files, true);
  assert.equal(full.mode, "full");
  assert.deepEqual(full.files, files);
  assert.deepEqual(full.skippedBackendIndependent, []);
});
