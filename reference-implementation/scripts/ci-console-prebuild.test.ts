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
 * file.
 *
 * Each reference lane now builds the console once in a producer job and gives
 * every shard that run's .next output. These assertions keep the producer,
 * artifact path, and shard dependency together so a future workflow edit
 * cannot silently put the build back inside every shard.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = join(__dirname, "../../.github/workflows/reference-implementation.yml");
const POSTGRES_WORKFLOW_PATH = join(__dirname, "../../.github/workflows/reference-implementation-postgres.yml");
const MUTATION_WORKFLOW_PATH = join(__dirname, "../../.github/workflows/mutation.yml");
const ARTIFACT_NAME = "reference-console-${{ github.run_id }}";

interface ReferenceLane {
  workflowPath: string;
  producerJob: string;
  shardJob: string;
  testStep: string;
}

const REFERENCE_LANES: ReferenceLane[] = [
  {
    workflowPath: WORKFLOW_PATH,
    producerJob: "typecheck-reference",
    shardJob: "test-reference-shard",
    testStep: "Test reference implementation",
  },
  {
    workflowPath: POSTGRES_WORKFLOW_PATH,
    producerJob: "build-console",
    shardJob: "test-postgres-shard",
    testStep: "Test reference implementation (postgres)",
  },
];

function workflowJob(workflow: string, jobName: string): string {
  const jobsStart = workflow.indexOf("\njobs:\n");
  assert.notEqual(jobsStart, -1, "expected a jobs section in the workflow");

  const marker = `\n  ${jobName}:\n`;
  const markerIndex = workflow.indexOf(marker, jobsStart);
  assert.notEqual(markerIndex, -1, `expected workflow job ${jobName}`);

  const jobStart = markerIndex + 1;
  const bodyStart = jobStart + marker.length - 1;
  const followingJob = /^  [a-zA-Z0-9_-]+:\s*$/m.exec(workflow.slice(bodyStart));
  const jobEnd = followingJob ? bodyStart + followingJob.index : workflow.length;
  return workflow.slice(jobStart, jobEnd);
}

function workflowStep(job: string, stepName: string): string {
  const marker = `      - name: ${stepName}\n`;
  const start = job.indexOf(marker);
  assert.notEqual(start, -1, `expected workflow step ${stepName}`);

  const bodyStart = start + marker.length;
  const nextStep = job.indexOf("\n      - name: ", bodyStart);
  return job.slice(start, nextStep === -1 ? job.length : nextStep);
}

async function assertReferenceLaneUsesSharedConsole(lane: ReferenceLane) {
  const workflow = await readFile(lane.workflowPath, "utf8");
  const producer = workflowJob(workflow, lane.producerJob);
  const shard = workflowJob(workflow, lane.shardJob);
  const build = workflowStep(producer, "Build console");
  const upload = workflowStep(producer, "Upload built console");
  const download = workflowStep(shard, "Download built console");

  const buildSteps = workflow.match(/^\s*run: npm --prefix apps\/console run build\s*$/gm) ?? [];
  assert.equal(buildSteps.length, 1, "each reference workflow must build the console exactly once");
  assert.ok(build.includes("NEXT_TELEMETRY_DISABLED: \"1\""), "the producer must keep the build's existing environment");
  assert.ok(build.includes("run: npm --prefix apps/console run build"), "the producer must use the existing build command");

  const needs = shard.match(/^    needs:.*$/m)?.[0] ?? "";
  assert.ok(needs.includes(lane.producerJob), `${lane.shardJob} must need ${lane.producerJob}`);
  assert.ok(
    !shard.includes("npm --prefix apps/console run build"),
    `${lane.shardJob} must use the shared build instead of building the console again`
  );

  assert.ok(upload.includes("uses: actions/upload-artifact@"), "the producer must upload the build");
  assert.ok(upload.includes(`name: ${ARTIFACT_NAME}`), "the artifact name must be scoped to this run");
  assert.ok(
    !upload.includes("run_attempt") && !download.includes("run_attempt"),
    "the artifact name must not change between attempts, or re-running only a failed shard finds no build"
  );
  assert.ok(upload.includes("overwrite: true"), "a re-run producer must replace the earlier attempt's build");
  assert.ok(upload.includes("path: apps/console/.next/**"), "the artifact must contain the console build output");
  assert.ok(upload.includes("include-hidden-files: true"), "the hidden .next directory must be included");
  assert.ok(upload.includes("if-no-files-found: error"), "a missing console build must fail the producer");
  assert.ok(download.includes("uses: actions/download-artifact@"), "each shard must download the build artifact");
  assert.ok(download.includes(`name: ${ARTIFACT_NAME}`), "each shard must request this run's artifact");
  assert.ok(download.includes("path: apps/console/.next"), "each shard must restore the build to the path the tests read");

  const buildIndex = producer.indexOf(build);
  const uploadIndex = producer.indexOf(upload);
  assert.ok(buildIndex < uploadIndex, "the producer must upload only after the console build completes");

  const downloadIndex = shard.indexOf(download);
  const testIndex = shard.indexOf(`- name: ${lane.testStep}`);
  assert.ok(downloadIndex < testIndex, "each shard must download the console before running its tests");
}

test("each sharded reference lane builds the console once and passes the run's output to every shard", async () => {
  for (const lane of REFERENCE_LANES) {
    await assertReferenceLaneUsesSharedConsole(lane);
  }
});

test("the shared build command is the same target the test would build itself", async () => {
  // Derive the command from the test's own spawn arguments so the producer
  // cannot silently build a different Next app or command.
  const testSource = await readFile(join(__dirname, "../test/composed-origin.test.ts"), "utf8");
  const spawnArgs = testSource.match(/runCommand\("npm",\s*\[([^\]]+)\]/);
  assert.ok(spawnArgs?.[1], "expected composed-origin.test.ts to build the console with runCommand(\"npm\", [...])");

  const argv = [...spawnArgs[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  const command = `npm ${argv.join(" ")}`;
  assert.equal(command, "npm --prefix apps/console run build", "unexpected console build command in the test");

  for (const lane of REFERENCE_LANES) {
    const workflow = await readFile(lane.workflowPath, "utf8");
    const producer = workflowJob(workflow, lane.producerJob);
    assert.ok(producer.includes(command), `${lane.producerJob} must run ${command}`);
  }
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
  // baseline, so it carries the same dependency. It is not a sharded test
  // lane, so its one build remains in the job.
  const workflow = await readFile(MUTATION_WORKFLOW_PATH, "utf8");

  const buildIndex = workflow.indexOf("npm --prefix apps/console run build");
  assert.notEqual(
    buildIndex,
    -1,
    "the mutation workflow must build apps/console, or the dry run times out building it silently"
  );

  const strykerIndex = workflow.indexOf("npx stryker run");
  assert.notEqual(strykerIndex, -1, "expected the workflow to run stryker");

  assert.ok(
    buildIndex < strykerIndex,
    "the console build must come before stryker, otherwise the build happens inside the dry run"
  );
});
