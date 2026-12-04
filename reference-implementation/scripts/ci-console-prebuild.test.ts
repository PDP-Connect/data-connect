// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * composed-origin.test.ts requires the console's production build. If it is
 * absent the test builds it in a subprocess whose output the test captures
 * rather than forwards, and Node's test runner owns the file's stdio, so
 * nothing written during the build reaches the gate. The gate kills a file
 * that produces no output for its idle budget (120s by default), so a cold
 * console build turns into a silence long enough to be mistaken for a hung
 * file. How long it takes depends on the share of the machine it gets, which
 * is exactly what file concurrency changes.
 *
 * The gate's continuous-integration job therefore builds the console up front,
 * alongside the other build-time workspace prerequisites. This asserts that
 * ordering holds, so removing the step fails here rather than as an
 * intermittent timeout attributed to concurrency.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = join(__dirname, "../../.github/workflows/reference-implementation.yml");
const MUTATION_WORKFLOW_PATH = join(__dirname, "../../.github/workflows/mutation.yml");

test("the test job builds the console before it runs the gate", async () => {
  const workflow = await readFile(WORKFLOW_PATH, "utf8");

  const buildIndex = workflow.indexOf("npm --prefix apps/console run build");
  assert.notEqual(
    buildIndex,
    -1,
    "the reference-implementation workflow must build apps/console, or composed-origin.test.ts builds it silently mid-run"
  );

  const testIndex = workflow.indexOf("npm --prefix reference-implementation run test");
  assert.notEqual(testIndex, -1, "expected the workflow to run the reference-implementation gate");

  assert.ok(
    buildIndex < testIndex,
    "the console build must come before the gate, otherwise the build still happens inside the test"
  );
});

test("the workflow builds the same target the test would build itself", async () => {
  // A prebuild of some other target would leave composed-origin.test.ts still
  // building silently while the workflow looked correct. Derive the command
  // from the test's own spawn arguments rather than restating it here, so the
  // two cannot drift apart silently.
  const testSource = await readFile(join(__dirname, "../test/composed-origin.test.ts"), "utf8");
  const spawnArgs = testSource.match(/runCommand\("npm",\s*\[([^\]]+)\]/);
  assert.ok(spawnArgs?.[1], "expected composed-origin.test.ts to build the console with runCommand(\"npm\", [...])");

  const argv = [...spawnArgs[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  const command = `npm ${argv.join(" ")}`;
  assert.equal(command, "npm --prefix apps/console run build", "unexpected console build command in the test");

  const workflow = await readFile(WORKFLOW_PATH, "utf8");
  assert.ok(
    workflow.includes(command),
    `the workflow must run ${command}, the exact build composed-origin.test.ts falls back to`
  );
});

test("the stacked People PRs run the PostgreSQL shards", async (t) => {
  const workflow = await readFile(join(__dirname, "../../.github/workflows/reference-implementation-postgres.yml"), "utf8");
  const decision = workflow.match(/      - name: Decide\n[\s\S]*?^        run: \|\n((?: {10}[^\n]*\n)+)/m)?.[1];
  assert.ok(decision, "expected the PostgreSQL lane decision step");

  const directory = await mkdtemp(join(tmpdir(), "pdpp-ci-postgres-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output");
  for (const [base, expected] of [
    ["people/session-isolation-group4-1203", "run=true"],
    ["feat/people", "run=true"],
    ["feature/unrelated", "run=false"],
  ] as const) {
    await writeFile(output, "");
    execFileSync("bash", ["-c", "git() { printf '%s\\n' reference-implementation/server/owner-auth.ts; }\n" + decision], {
      env: { ...process.env, EVENT: "pull_request", BASE_REF: base, GITHUB_OUTPUT: output },
    });
    assert.equal((await readFile(output, "utf8")).trim(), expected, base);
  }
});

test("the reference workflow keeps the existing shard-0 Console build for a People browser check", async () => {
  const workflow = await readFile(WORKFLOW_PATH, "utf8");
  const buildIndex = workflow.indexOf("npm --prefix apps/console run build");
  const step = workflow.match(/      - name: Upload built People Console\n([\s\S]*?)(?=^      - name:)/m);
  assert.ok(step && step.index !== undefined && buildIndex >= 0 && buildIndex < step.index);
  const upload = step[1];
  assert.ok(upload);
  assert.match(upload, /matrix\.shard == 0/);
  assert.match(upload, /github\.event_name == 'pull_request'/);
  assert.match(upload, /github\.base_ref == 'feat\/people'/);
  assert.match(upload, /startsWith\(github\.base_ref, 'people\/'\)/);
  assert.match(upload, /actions\/upload-artifact@/);
  assert.match(upload, /name: reference-console-next-\$\{\{ github\.run_id \}\}/);
  assert.match(upload, /apps\/console\/\.next\/\*\*/);
  assert.match(upload, /overwrite: true/);
  assert.match(upload, /include-hidden-files: true/);
  assert.match(upload, /if-no-files-found: error/);
  assert.match(upload, /retention-days: 3/);
});

test("the mutation job builds the console before Stryker's dry run", async () => {
  // The mutation job runs this cohort's tests too, as Stryker's unmutated
  // baseline, so it carries the same dependency. It is the worse place to omit
  // the build: the silence lands inside the dry-run timeout, and when that
  // expires the run aborts before trying a single mutant and reports no
  // evidence at all -- a failure that reads as a mutation problem rather than
  // a missing build step.
  const workflow = await readFile(MUTATION_WORKFLOW_PATH, "utf8");

  const buildIndex = workflow.indexOf("npm --prefix apps/console run build");
  assert.notEqual(
    buildIndex,
    -1,
    "the mutation workflow must build apps/console, or the dry run times out building it silently"
  );

  const strykerIndex = workflow.indexOf("npx stryker run");
  assert.notEqual(strykerIndex, -1, "expected the mutation workflow to run stryker");

  assert.ok(
    buildIndex < strykerIndex,
    "the console build must come before stryker, otherwise the build happens inside the dry run"
  );
});
