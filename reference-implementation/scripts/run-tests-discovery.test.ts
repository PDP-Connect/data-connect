// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverSelectedTestFiles, discoverTestFiles, PRIVATE_NETWORK_TEST_FILES, riRelativeFromAuthorityPath } from "./run-tests-discovery.ts";

const OUTSIDE_RI_PATTERN = /outside reference-implementation/;
const MISSING_FILE_PATTERN = /is missing/;
const ESCAPES_REPOSITORY_PATTERN = /repository-relative|escapes repository/;

async function makeRiFixture(): Promise<{ repoRoot: string; testDir: string; cleanup: () => Promise<void> }> {
  const repoRoot = await mkdtemp(join(tmpdir(), "ri-discovery-"));
  const testDir = join(repoRoot, "test");
  await mkdir(testDir, { recursive: true });
  await writeFile(join(testDir, "top-level.test.ts"), "");
  const seamSpike = join(testDir, "seam-spike");
  await mkdir(seamSpike, { recursive: true });
  await writeFile(join(seamSpike, "nested.test.ts"), "");
  const scriptsDir = join(repoRoot, "scripts");
  await mkdir(scriptsDir, { recursive: true });
  await writeFile(join(scriptsDir, "helper.test.ts"), "");
  const accountingDir = join(scriptsDir, "test-accounting");
  await mkdir(accountingDir, { recursive: true });
  await writeFile(join(accountingDir, "accounting.test.ts"), "");
  return { cleanup: () => rm(repoRoot, { force: true, recursive: true }), repoRoot, testDir };
}

test("standalone discovery finds nested test/seam-spike and scripts/test-accounting files alongside top-level and colocated tests", async () => {
  const fixture = await makeRiFixture();
  try {
    const files = await discoverTestFiles(fixture.repoRoot, fixture.testDir);
    assert.deepEqual(files, [
      "scripts/helper.test.ts",
      "scripts/test-accounting/accounting.test.ts",
      "test/seam-spike/nested.test.ts",
      "test/top-level.test.ts",
    ]);
  } finally {
    await fixture.cleanup();
  }
});

test("authority-driven selection uses the issued files directly instead of re-discovering", async () => {
  const fixture = await makeRiFixture();
  try {
    // An authority that omits the top-level file and only names the nested
    // seam-spike file: proves selection is driven by the authority, not
    // independently re-derived (which would also return top-level.test.ts).
    const files = await discoverSelectedTestFiles(fixture.repoRoot, fixture.testDir, [
      "reference-implementation/test/seam-spike/nested.test.ts",
    ]);
    assert.deepEqual(files, ["test/seam-spike/nested.test.ts"]);
  } finally {
    await fixture.cleanup();
  }
});

test("an authority file outside reference-implementation is rejected fail-closed", () => {
  assert.throws(
    () => riRelativeFromAuthorityPath("/repo/reference-implementation", "packages/cli/test/escape.test.ts"),
    OUTSIDE_RI_PATTERN
  );
});

test("an authority file that does not exist on disk is rejected fail-closed", async () => {
  const fixture = await makeRiFixture();
  try {
    assert.throws(
      () => riRelativeFromAuthorityPath(fixture.repoRoot, "reference-implementation/test/does-not-exist.test.ts"),
      MISSING_FILE_PATTERN
    );
  } finally {
    await fixture.cleanup();
  }
});

test("an authority path attempting to escape the RI tree via .. is rejected fail-closed", async () => {
  const fixture = await makeRiFixture();
  try {
    assert.throws(
      () => riRelativeFromAuthorityPath(fixture.repoRoot, "reference-implementation/../outside.test.ts"),
      ESCAPES_REPOSITORY_PATTERN
    );
  } finally {
    await fixture.cleanup();
  }
});

// Every co-located test file in the real tree must be reachable by the default runner; a test in a directory the
// list omits passes locally and runs in no CI job.
test("standalone discovery reaches every tracked co-located test file outside the unit-test directory", async () => {
  const { execFileSync } = await import("node:child_process");
  const repoRoot = join(import.meta.dirname, "..");
  const tracked = execFileSync("git", ["ls-files", "--", "*.test.ts", "*.test.mjs", "*.test.js"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !file.startsWith("vendor/") && !file.startsWith("test/") && !file.includes("node_modules"));
  const discovered = new Set(await discoverTestFiles(repoRoot, join(repoRoot, "test")));
  const unreached = tracked.filter((file) => !discovered.has(file));
  assert.deepEqual(unreached, [], "co-located tests the runner would never run");
});

test("files that need a private network are left out of discovery and exist on disk", async () => {
  const fixture = await makeRiFixture();
  try {
    for (const file of PRIVATE_NETWORK_TEST_FILES) {
      await writeFile(join(fixture.repoRoot, file), "");
    }
    const files = await discoverTestFiles(fixture.repoRoot, fixture.testDir);
    for (const file of PRIVATE_NETWORK_TEST_FILES) {
      assert.equal(files.includes(file), false, `${file} must run only in the private-network step`);
    }
  } finally {
    await fixture.cleanup();
  }
  const here = join(import.meta.dirname, "..");
  const real = await discoverTestFiles(here, join(here, "test"));
  for (const file of PRIVATE_NETWORK_TEST_FILES) {
    assert.equal(real.includes(file), false);
    await assert.doesNotReject(import("node:fs/promises").then((fs) => fs.access(join(here, file))), `${file} is listed but missing`);
  }
});
