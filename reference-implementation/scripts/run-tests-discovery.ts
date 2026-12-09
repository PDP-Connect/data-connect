// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { compareStrings, containedPath } from "./test-accounting/inventory.ts";

export const NODE_TEST_EXTENSIONS = [".test.js", ".test.mjs", ".test.ts"];

// Co-located unit tests for focused server modules and operator scripts. The
// discovery is intentionally narrow by directory, but extension-complete for the
// Node loader used by the supported RI CI lines, including erasable TypeScript.
//
// This list is the standalone (no accounting authority) discovery fallback
// only. It is a second, hand-maintained mirror of test-accounting.manifest.json's
// `include` globs for the `ri-default` suite and can silently drift from it --
// as happened for test/seam-spike/*.test.ts, present in the manifest but absent
// here until this directory entry was added. When an authority is available,
// discoverSelectedTestFiles() below uses it directly instead of this list.
export const COLOCATED_TEST_DIRS = [
  { dir: "runtime", extensions: NODE_TEST_EXTENSIONS },
  { dir: join("test", "seam-spike"), extensions: NODE_TEST_EXTENSIONS },
  { dir: join("server", "streaming"), extensions: NODE_TEST_EXTENSIONS },
  { dir: "scripts", extensions: NODE_TEST_EXTENSIONS },
  { dir: join("scripts", "test-accounting"), extensions: NODE_TEST_EXTENSIONS },
  { dir: join("scripts", "hermetic"), extensions: NODE_TEST_EXTENSIONS },
  { dir: join("scripts", "lib"), extensions: NODE_TEST_EXTENSIONS },
  { dir: join("scripts", "quality-ratchet"), extensions: NODE_TEST_EXTENSIONS },
  { dir: join("scripts", "stream-health-audit"), extensions: NODE_TEST_EXTENSIONS },
  { dir: "server", extensions: NODE_TEST_EXTENSIONS },
];

/**
 * Files that only run inside a private, loopback-only network namespace: they start a fixture that
 * refuses any other network (e2e/harness-safety.mjs). The shards do not run on such a network, so
 * discovery leaves these out and the shards, their planner and the shard verifier all agree on the
 * same list. CI runs them once, as a non-root user inside `unshare --net`
 * (the "Test the files that need a private network" step in reference-implementation.yml), with
 * `run-tests.ts --private-network-files`; `npm run test:private-network` runs the same files.
 */
export const PRIVATE_NETWORK_TEST_FILES: readonly string[] = [
  "test/people-provider-sign-in.test.ts",
  "test/people-provider-contract.test.ts",
  // Sign-in service joins and a member's first password through the service, against the loopback service (helpers/people/provider-world.ts).
  "test/people-first-invite-already-unlocked-service.test.ts",
  "test/people-provider-password-owner-cache.test.ts",
  // Per-route person-isolation proofs that run against the loopback sign-in service (helpers/people/provider-world.ts).
  "test/people-provider-policy-isolation-a.test.ts",
  "test/people-provider-policy-isolation-b.test.ts",
  "test/people-provider-policy-isolation-c.test.ts",
  "test/people-provider-policy-isolation-d.test.ts",
  // Runs the proofs above and checks that each registered route has its passed, unskipped leaf (the shards cannot run them).
  "test/people-private-focused-proofs-guard.test.ts",
];

/** Independent directory-walk discovery used only for standalone (no-authority) runs. */
export async function discoverTestFiles(repoRoot: string, testDir: string): Promise<string[]> {
  const entries = await readdir(testDir, { withFileTypes: true });
  const isNodeTest = (name: string) => NODE_TEST_EXTENSIONS.some((extension) => name.endsWith(extension));
  const topLevelTests = entries
    .filter((entry) => entry.isFile() && isNodeTest(entry.name))
    .map((entry) => join("test", entry.name));

  const colocatedTests: string[] = [];
  for (const { dir: relDir, extensions } of COLOCATED_TEST_DIRS) {
    const absDir = join(repoRoot, relDir);
    let dirEntries: Dirent[];
    try {
      // biome-ignore lint/performance/noAwaitInLoops: COLOCATED_TEST_DIRS is a fixed small static list read once at startup; sequential try/catch-per-dir scopes a missing directory's error to that entry alone.
      dirEntries = await readdir(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirEntries) {
      if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
        colocatedTests.push(join(relDir, entry.name));
      }
    }
  }

  return [...topLevelTests, ...colocatedTests].filter((file) => !PRIVATE_NETWORK_TEST_FILES.includes(file)).sort();
}

// The test-accounting authority (test-accounting.manifest.json's `include`
// globs, evaluated against the tracked repository) is the single source of
// truth for which RI files belong to this suite. When an authority is
// supplied, it drives selection directly instead of this runner maintaining
// its own second, independently-hand-maintained discovery list that can
// silently drift from the manifest. Each authority-issued path is still
// validated to resolve inside the RI tree and exist on disk, so a corrupted
// or malicious authority file cannot smuggle in an arbitrary path.
export function riRelativeFromAuthorityPath(repoRoot: string, path: string): string {
  const prefix = "reference-implementation/";
  if (!path.startsWith(prefix)) {
    throw new Error(`authority file is outside reference-implementation: ${path}`);
  }
  const relative = path.slice(prefix.length);
  containedPath(repoRoot, relative, { existing: true, label: "authority file" });
  return relative;
}

/**
 * Resolve the RI child-selection file list. Uses the authority's issued
 * files directly when present (the single canonical selection); otherwise
 * falls back to the standalone directory-walk discovery.
 */
export async function discoverSelectedTestFiles(
  repoRoot: string,
  testDir: string,
  authorityFiles: readonly string[] | undefined
): Promise<string[]> {
  if (authorityFiles) {
    return [...authorityFiles].map((path) => riRelativeFromAuthorityPath(repoRoot, path)).sort(compareStrings);
  }
  return await discoverTestFiles(repoRoot, testDir);
}
