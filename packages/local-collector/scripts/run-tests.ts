// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// package.json's "test" script invokes this directly (no test-scratch/run-command.ts
// wrapper, dropped at Move R): that wrapper coordinated scratch-directory ownership
// across concurrently-running sibling packages in the pdpp monorepo, which does not
// apply with a single tested package here. Revisit if a later merge (e.g. bringing
// the personal-server suite into this repo) reintroduces concurrent scratch use.

import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = path.join(packageRoot, "test");
const testFilePattern = /\.test\.(?:[cm]?[jt]s)$/;

async function discoverTests(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    // biome-ignore lint/suspicious/useAwait: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return discoverTests(full);
      }
      return testFilePattern.test(entry.name) ? [full] : [];
    })
  );
  return files.flat();
}

// biome-ignore lint/suspicious/useArraySortCompare: Input ordering is intentionally the runtime’s established default string order.
const tests = (await discoverTests(testRoot)).sort();
if (tests.length === 0) {
  throw new Error(`No test files matched ${testFilePattern} under ${testRoot}`);
}

// Optional skip list for hosts where a named test cannot run (the Windows CI job). The workflow
// states each name and its reason; a test that is not named still runs and still fails.
const skipPatterns = (process.env.LOCAL_COLLECTOR_TEST_SKIP_PATTERNS ?? "")
  .split("\n")
  .map((pattern) => pattern.trim())
  .filter((pattern) => pattern.length > 0)
  .flatMap((pattern) => ["--test-skip-pattern", pattern]);

// The collector keeps its queue, settings and installed connectors in the home folder. A test must not
// reach those of the person running it, so every test process gets an empty home.
const home = await mkdtemp(path.join(tmpdir(), "pdpp-collector-test-home-"));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
for (const name of ["LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[name];

await new Promise<void>((resolve, reject) => {
  // The same two-worker budget everywhere: CI=1 is also set by agents and
  // scripts on shared hosts, so it is not a signal that the host is dedicated.
  const child = spawn(process.execPath, ["--test", "--test-concurrency=2", "--import", "tsx", ...skipPatterns, ...tests], {
    cwd: packageRoot,
    env,
    stdio: "inherit",
  });
  child.once("error", reject);
  child.once("close", (code, signal) => {
    if (code === 0) {
      resolve();
      return;
    }
    reject(new Error(`Test runner exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}`));
  });
}).finally(() => rm(home, { force: true, maxRetries: 5, recursive: true }));
