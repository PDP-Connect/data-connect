// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { requireConsoleBuild } from "../test/helpers/console-build.ts";
import { discoverTestFiles } from "./run-tests-discovery.ts";
import { readShardTimings, selectTestShard, shardSetupForProfile } from "./run-tests-shard.ts";
import { predictShardSeconds } from "./update-shard-timings.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const REPO_ROOT = join(REFERENCE_IMPL_DIR, "..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/reference-implementation.yml");
const POSTGRES_WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/reference-implementation-postgres.yml");
const CONSOLE_CACHE_ACTION_PATH = join(REPO_ROOT, ".github/actions/console-build-cache/action.yml");
const MUTATION_WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/mutation.yml");
const REFERENCE_DEPENDENCY_ACTION_PATH = join(REPO_ROOT, ".github/actions/reference-dependencies/action.yml");
const CONSOLE_BUILD_HELPER = "test/helpers/console-build.ts";
const CONSOLE_BUILD_STRUCTURE_TEST = "scripts/ci-console-prebuild.test.ts";
const CONSOLE_BUILD_SEGMENT = "." + "next";
const CONSOLE_BUILD_HELPER_EXPORT = ["ensureConsole", "Build"].join("");
const CONSOLE_BUILD_LOOKUP_EXPORT = ["requireConsole", "Build"].join("");
const CONSOLE_BUILD_PATH_MARKERS = [
  `/${CONSOLE_BUILD_SEGMENT}/`,
  `/${CONSOLE_BUILD_SEGMENT}"`,
  `/${CONSOLE_BUILD_SEGMENT}'`,
  `"${CONSOLE_BUILD_SEGMENT}"`,
  `'${CONSOLE_BUILD_SEGMENT}'`,
  `\`${CONSOLE_BUILD_SEGMENT}\``,
];
const CONSOLE_CACHE_PATH = ["apps/console", CONSOLE_BUILD_SEGMENT, "cache"].join("/");

const CONSOLE_OUTPUT_READERS = [
  "test/composed-origin.test.ts",
  "test/dashboard-proxy-redirect.test.ts",
].sort();

interface ReferenceLane {
  workflowPath: string;
  shardJob: string;
  gateJob?: string;
  testStep: string;
  profile: string;
  shardCount: number;
  consoleShards: number[];
  preservedSteps?: string[];
}

const REFERENCE_LANES: ReferenceLane[] = [
  {
    workflowPath: WORKFLOW_PATH,
    shardJob: "test-reference-shard",
    gateJob: "gate",
    testStep: "Test reference implementation",
    profile: "memory-default",
    shardCount: 6,
    consoleShards: [0, 3],
  },
  {
    workflowPath: POSTGRES_WORKFLOW_PATH,
    shardJob: "test-postgres-shard",
    testStep: "Test reference implementation (postgres)",
    profile: "postgres",
    shardCount: 7,
    consoleShards: [0, 4],
    preservedSteps: ["Check the skip gate", "Install PostgreSQL server tools and pgvector"],
  },
];

const WORKSPACE_BUILD_COMMANDS = [
  "pnpm --dir packages/connector-protocol run build",
  "pnpm --dir packages/collector-runtime run build",
  "pnpm --dir reference-implementation/vendor/read-core run build",
  "pnpm --dir reference-implementation/vendor/mcp-server run build",
];

test("missing console build output explains how to build it locally", async () => {
  const emptyRepoRoot = await mkdtemp(join(tmpdir(), "console-build-missing-"));
  const previousShard = process.env.PDPP_TEST_SHARD_INDEX;
  process.env.PDPP_TEST_SHARD_INDEX = "test-missing-build";
  try {
    assert.throws(() => requireConsoleBuild(emptyRepoRoot), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Console build output is missing/);
      assert.match(error.message, /BUILD_ID/);
      assert.match(error.message, /prerender-manifest\.json/);
      assert.ok(error.message.includes("standalone"));
      assert.ok(error.message.includes("server.js"));
      assert.match(error.message, /in shard test-missing-build/);
      assert.match(error.message, /pnpm --dir apps\/console run build.*locally/);
      return true;
    });
  } finally {
    if (previousShard === undefined) {
      delete process.env.PDPP_TEST_SHARD_INDEX;
    } else {
      process.env.PDPP_TEST_SHARD_INDEX = previousShard;
    }
    await rm(emptyRepoRoot, { recursive: true, force: true });
  }
});

function workflowJob(workflow: string, jobName: string): string {
  const jobsStart = workflow.indexOf("\njobs:\n");
  assert.notEqual(jobsStart, -1, "expected a jobs section in the workflow");

  const marker = `\n  ${jobName}:\n`;
  const markerIndex = workflow.indexOf(marker, jobsStart);
  assert.notEqual(markerIndex, -1, `expected workflow job ${jobName}`);

  const jobStart = markerIndex + 1;
  const bodyStart = jobStart + marker.length - 1;
  const followingJob = /^ {2}[a-zA-Z0-9_-]+:\s*$/m.exec(workflow.slice(bodyStart));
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

test("console build paths have one helper and every reader uses it", async () => {
  const testFiles = await discoverTestFiles(REFERENCE_IMPL_DIR, join(REFERENCE_IMPL_DIR, "test"));
  const sourcePaths = [...testFiles, CONSOLE_BUILD_HELPER].sort();
  const sources = new Map(
    await Promise.all(
      sourcePaths.map(async (file) => [file, await readFile(join(REFERENCE_IMPL_DIR, file), "utf8")] as const)
    )
  );
  const buildPathReferences = [...sources]
    .filter(([, source]) => CONSOLE_BUILD_PATH_MARKERS.some((marker) => source.includes(marker)))
    .map(([file]) => file);
  assert.deepEqual(buildPathReferences, [CONSOLE_BUILD_HELPER]);
  const helperUsers = [...sources]
    .filter(
      ([file, source]) =>
        file !== CONSOLE_BUILD_HELPER &&
        file !== CONSOLE_BUILD_STRUCTURE_TEST &&
        source.includes(CONSOLE_BUILD_HELPER_EXPORT)
    )
    .map(([file]) => file);
  assert.deepEqual(helperUsers, CONSOLE_OUTPUT_READERS);
  for (const reader of CONSOLE_OUTPUT_READERS) {
    const source = sources.get(reader) ?? "";
    const startServer = source.indexOf("async function startWebServer");
    assert.notEqual(startServer, -1, `${reader} must keep console startup in startWebServer`);
    assert.doesNotMatch(source.slice(0, startServer), /ensureConsoleBuild\s*\(/);
    assert.match(source.slice(startServer), /ensureConsoleBuild\s*\(/);
  }
  const helper = sources.get(CONSOLE_BUILD_HELPER) ?? "";
  assert.deepEqual(
    [...helper.matchAll(/^export function ([A-Za-z_$][\w$]*)/gm)].map((match) => match[1]),
    [CONSOLE_BUILD_LOOKUP_EXPORT, CONSOLE_BUILD_HELPER_EXPORT],
    "console build lookup must have one exported function, and test files one way to get a build"
  );
  assert.match(helper, /Console build output is missing/);
  assert.match(helper, /pnpm --dir apps\/console run build/);

  for (const lane of REFERENCE_LANES) {
    const timings = readShardTimings(lane.profile);
    const setup = shardSetupForProfile(lane.profile, lane.shardCount);
    const selected = Array.from({ length: lane.shardCount }, (_, index) =>
      selectTestShard(testFiles, index, lane.shardCount, timings, setup)
    );
    const assignedShards = selected.flatMap((shardFiles, index) =>
      shardFiles.some((file) => CONSOLE_OUTPUT_READERS.includes(file)) ? [index] : []
    );
    assert.deepEqual(assignedShards, lane.consoleShards, `${lane.profile} console reader shard assignment changed`);

    const baselineLoads = predictShardSeconds(timings, lane.shardCount, 4).map(
      (seconds, index) => seconds + (setup.secondsByShard[index] ?? 0)
    );
    const adjustedLoads = predictShardSeconds(timings, lane.shardCount, 4, setup);
    assert.ok(
      Math.max(...adjustedLoads) < Math.max(...baselineLoads),
      `${lane.profile} setup-aware assignment must lower the predicted slowest shard`
    );
  }
});

test("each reference lane builds only in shards that read console output and clears stale output first", async () => {
  const workflows: string[] = [];
  for (const lane of REFERENCE_LANES) {
    const workflow = await readFile(lane.workflowPath, "utf8");
    workflows.push(workflow);
    const shard = workflowJob(workflow, lane.shardJob);
    const checkout = workflowStep(shard, "Checkout");
    const dependencyInstall = workflowStep(shard, "Install reference dependencies");
    const workspaceBuild = workflowStep(shard, "Build workspace packages");
    const clear = workflowStep(shard, "Remove stale console build output");
    const restoreCache = workflowStep(shard, "Restore Console build cache");
    const build = workflowStep(shard, "Build console for dependent tests");
    const testIndex = shard.indexOf(`- name: ${lane.testStep}`);

    assert.ok(shard.includes(`shard: [${Array.from({ length: lane.shardCount }, (_, index) => index).join(", ")}]`));
    assert.match(checkout, /fetch-depth: 0/);
    assert.match(checkout, /pinned historical commit/);
    assert.match(dependencyInstall, /id: reference-dependencies/);
    assert.match(workspaceBuild, /if: steps\.reference-dependencies\.outputs\.cache-hit == 'true'/);
    assert.match(clear, /run: rm -rf apps\/console\/\.next/);
    assert.equal(restoreCache.match(/^ {8}if:.*$/m)?.[0]?.trim(), `if: matrix.shard == ${lane.consoleShards.join(" || matrix.shard == ")}`);
    assert.match(restoreCache, /id: console-cache/);
    assert.match(restoreCache, /uses: \.\/\.github\/actions\/console-build-cache/);
    assert.match(build, /run: pnpm --dir apps\/console run build/);
    assert.match(build, /NEXT_TELEMETRY_DISABLED: "1"/);
    assert.match(build, /PDPP_WEB_BUILD_WORKERS: "1"/);
    assert.match(build, /NEXT_PUBLIC_ASK_E2E: ""/);
    const expectedBuildCondition = `if: matrix.shard == ${lane.consoleShards.join(" || matrix.shard == ")}`;
    assert.equal(build.match(/^ {8}if:.*$/m)?.[0]?.trim(), expectedBuildCondition);
    assert.ok(shard.indexOf(clear) < shard.indexOf(restoreCache), "stale output must be removed before cache restore");
    assert.ok(shard.indexOf(restoreCache) < shard.indexOf(build), "Next cache restore must precede the scoped build");
    assert.ok(shard.indexOf(clear) < shard.indexOf(build), "stale output must be removed before the scoped build");
    assert.ok(shard.indexOf(build) < testIndex, "the selected shard must build before its tests start");
    assert.equal(
      (shard.match(/^\s*run: pnpm --dir apps\/console run build\s*$/gm) ?? []).length,
      1,
      "each shard job must have one inline console build step guarded by its dependent shard condition"
    );
    assert.doesNotMatch(workflow, /build-console:/, "the serialized console producer job must be removed");
    assert.doesNotMatch(
      workflow,
      /name: reference-console-\$\{\{ github\.run_id \}\}/,
      "the removed shared console artifact must not return"
    );
    for (const command of WORKSPACE_BUILD_COMMANDS) {
      assert.ok(shard.includes(command), `${lane.profile} shard must build ${command}`);
    }
    for (const stepName of lane.preservedSteps ?? []) {
      assert.ok(shard.includes(`- name: ${stepName}\n`), `${stepName} must remain in ${lane.shardJob}`);
    }
    if (lane.profile === "postgres") {
      assert.ok(shard.includes("uses: ./.github/actions/pgvector-cache"), "keep the shared PostgreSQL setup");
      assert.ok(shard.includes("scripts/ci/postgres-skip-gate-test.sh"), "keep the PostgreSQL shard preflight");
      const skipGate = workflowStep(shard, "Check the skip gate");
      const pgvector = workflowStep(shard, "Install PostgreSQL server tools and pgvector");
      assert.match(skipGate, /run: bash scripts\/ci\/postgres-skip-gate-test\.sh/);
      assert.match(pgvector, /uses: \.\/\.github\/actions\/pgvector-cache/);
      assert.doesNotMatch(skipGate, /^ {8}if:/m, "the skip-gate preflight must always run");
      assert.doesNotMatch(pgvector, /^ {8}if:/m, "PostgreSQL setup must always run");
      assert.ok(shard.indexOf(skipGate) < shard.indexOf(pgvector));
      assert.ok(shard.indexOf(pgvector) < testIndex);
    }
  }

  const postgresWorkflow = workflows[1] ?? "";
  const postgresShard = workflowJob(postgresWorkflow, "test-postgres-shard");
  const proofJob = workflowJob(postgresWorkflow, "verify-console-distdir");
  const proofCache = workflowStep(proofJob, "Restore Console build cache");
  assert.match(proofCache, /uses: \.\/\.github\/actions\/console-build-cache/);

  // Every Console build shares one Next cache: its key lives only in the shared action.
  const action = await readFile(CONSOLE_CACHE_ACTION_PATH, "utf8");
  assert.match(action, /uses: actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.deepEqual(
    [...action.matchAll(/^ {8}path: (.+)$/gm)].map((match) => match[1]),
    [CONSOLE_CACHE_PATH],
    "restore only Next's incremental cache, never the test-read build output"
  );
  for (const input of [
    /key: next-build-cache-v1-/,
    /hashFiles\('pnpm-lock\.yaml', 'pnpm-workspace\.yaml'\)/,
    /apps\/console\/\*\*/,
    /!apps\/console\/node_modules\/\*\*/,
    /!apps\/console\/\.next\/\*\*/,
    /packages\/\*\*/,
    /!packages\/\*\*\/dist\/\*\*/,
    /reference-implementation\/\*\*/,
    /!reference-implementation\/\*\*\/dist\/\*\*/,
    /src\/lib\/open-resource\.ts/,
    /public\/\*\*/,
    /docs\/agent-skills/,
    /scripts\/dev-origins\.ts/,
    /\.npmrc/,
    /node24\.22\.1-workers1-ask-e2e-empty/,
  ]) {
    assert.match(action, input);
  }
  const restoreKeys = action.split("restore-keys:")[1] ?? "";
  assert.match(restoreKeys, /next-build-cache-v1-/);
  assert.match(restoreKeys, /hashFiles\('pnpm-lock\.yaml', 'pnpm-workspace\.yaml'\)/);
  assert.match(action, /cache-primary-key:[\s\S]*?value: \$\{\{ steps\.restore\.outputs\.cache-primary-key \}\}/);
  assert.match(action, /cache-hit:[\s\S]*?value: \$\{\{ steps\.restore\.outputs\.cache-hit \}\}/);
  for (const workflow of workflows) {
    assert.doesNotMatch(workflow, /next-build-cache-v1-/, "restore the Console cache through the shared action");
  }

  const cacheSave = workflowStep(postgresShard, "Save Console build cache");
  assert.match(cacheSave, /uses: actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.match(cacheSave, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/integration' && matrix\.shard == 4/);
  assert.match(cacheSave, /steps\.build-console\.outcome == 'success'/);
  assert.match(cacheSave, /steps\.console-cache\.outputs\.cache-hit != 'true'/);
  assert.match(cacheSave, /path: apps\/console\/\.next\/cache/);
  assert.match(cacheSave, /key: \$\{\{ steps\.console-cache\.outputs\.cache-primary-key \}\}/);
  assert.doesNotMatch(cacheSave, /pull_request/);
  assert.ok(postgresShard.indexOf(cacheSave) > postgresShard.indexOf(workflowStep(postgresShard, "Build console for dependent tests")));
  assert.ok(postgresShard.indexOf(cacheSave) < postgresShard.indexOf("- name: Test reference implementation (postgres)"));
  assert.equal((workflows.join("\n").match(/- name: Save Console build cache/g) ?? []).length, 1);
  assert.doesNotMatch(workflows[0] ?? "", /- name: Save Console build cache/);
});

test("the installed-tree cache includes verified connector outputs and avoids duplicate workspace builds", async () => {
  const action = await readFile(REFERENCE_DEPENDENCY_ACTION_PATH, "utf8");
  const restoredLifecycle = action.match(/- name: Run install lifecycle scripts on a restored tree[\s\S]*?(?=\n {4}- name:|$)/)?.[0] ?? "";
  const prepareSave = action.match(/- name: Install Patchright Chromium before saving[\s\S]*?(?=\n {4}- name:|$)/)?.[0] ?? "";
  const prepareSaveCondition = prepareSave.match(/^ {6}if:.*$/m)?.[0]?.trim() ?? "";

  assert.match(action, /node-modules-v6-/);
  assert.match(action, /outputs:\n {2}cache-hit:[\s\S]*?value: \$\{\{ steps\.installed\.outputs\.cache-hit \}\}/);
  assert.match(action, /connectors\/lock\.json/);
  assert.match(action, /readFileSync\("connectors\/lock\.json"/);
  assert.match(action, /artifactKind === "pdpp-collection-profile"/);
  assert.match(action, /sourceFiles\?\.metadata/);
  assert.match(action, /connectors\/collection-profiles/);
  assert.match(action, /paths\.add\(`connectors\/\$\{company\}`\)/);
  assert.match(restoredLifecycle, /run: pnpm run postinstall/);
  for (const command of WORKSPACE_BUILD_COMMANDS) {
    assert.ok(!restoredLifecycle.includes(command), `restored lifecycle must not repeat ${command}`);
  }
  assert.equal(
    prepareSaveCondition,
    "if: inputs.save == 'true' && steps.installed.outputs.cache-hit != 'true' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/integration' && inputs.warm-only == 'true'))"
  );
  assert.doesNotMatch(prepareSave, /pull_request/);

  const workspacePackages = [
    "packages/connector-protocol/package.json",
    "packages/collector-runtime/package.json",
    "reference-implementation/vendor/read-core/package.json",
    "reference-implementation/vendor/mcp-server/package.json",
  ];
  for (const path of workspacePackages) {
    const packageJson = JSON.parse(await readFile(join(REPO_ROOT, path), "utf8")) as {
      scripts?: Record<string, string>;
    };
    assert.match(packageJson.scripts?.prepare ?? "", /run build/, `${path} must build during pnpm install`);
  }
  const mcpServerPackage = JSON.parse(
    await readFile(join(REPO_ROOT, "reference-implementation/vendor/mcp-server/package.json"), "utf8")
  ) as { scripts?: Record<string, string> };
  assert.match(mcpServerPackage.scripts?.build ?? "", /pnpm --dir \.\.\/cli run build/);
});

test("typecheck runs beside default shards and remains required by the aggregate gate", async () => {
  const workflow = await readFile(WORKFLOW_PATH, "utf8");
  const shard = workflowJob(workflow, "test-reference-shard");
  const typecheck = workflowJob(workflow, "typecheck-reference");
  const gate = workflowJob(workflow, "gate");
  const shardNeeds = shard.match(/^ {4}needs:.*$/m)?.[0] ?? "";

  assert.equal(shardNeeds, "    needs: [classify]");
  assert.match(workflowStep(typecheck, "Install reference dependencies"), /id: reference-dependencies/);
  assert.match(
    workflowStep(typecheck, "Build workspace packages"),
    /if: steps\.reference-dependencies\.outputs\.cache-hit == 'true'/
  );
  assert.match(
    workflowStep(shard, "Build workspace packages"),
    /if: steps\.reference-dependencies\.outputs\.cache-hit == 'true'/
  );
  assert.ok(typecheck.includes("- name: Typecheck reference implementation"));
  assert.ok(gate.includes("typecheck-reference"), "the aggregate gate must depend on typecheck");
  assert.ok(gate.includes('TYPECHECK_RESULT="${{ needs.typecheck-reference.result }}"'));
  assert.ok(gate.includes('if [[ "${TYPECHECK_RESULT}" == "skipped" ]]'));
  assert.ok(
    gate.includes('if [[ "${REFERENCE_IMPACTING}" != "false" && "${HAS_CONTENT}" != "false" ]]'),
    "typecheck may be skipped only when the classifier skips the whole lane"
  );
  assert.ok(!typecheck.includes("actions/upload-artifact@"), "typecheck must not export build outputs to shards");
  assert.ok(!shard.includes("actions/download-artifact@"), "shards must not consume typecheck artifacts");

  for (const command of WORKSPACE_BUILD_COMMANDS) {
    assert.ok(typecheck.includes(command), `typecheck must build its own ${command}`);
    assert.ok(shard.includes(command), `each shard must build its own ${command}`);
  }

  const packageJson = JSON.parse(await readFile(join(REFERENCE_IMPL_DIR, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.match(packageJson.scripts?.typecheck ?? "", /tsc --noEmit/);
  assert.match(packageJson.scripts?.typecheck ?? "", /tsc --noEmit -p test\/tsconfig\.dom\.json/);
});

test("the stacked People PRs run the PostgreSQL shards", async () => {
  const repoRoot = join(__dirname, "../..");
  const workflow = await readFile(join(repoRoot, ".github/workflows/reference-implementation-postgres.yml"), "utf8");
  assert.match(workflow, /bash scripts\/ci\/postgres-lane-gate-test\.sh/, "the gate's own test runs before it decides");
  assert.match(workflow, /bash scripts\/ci\/postgres-lane-gate\.sh "\$EVENT_NAME" "\$BASE_REF"/, "the Decide step runs the gate script");

  // A change to a document is not one of the lane's inputs, so only the base decides.
  // Give bash a file as stdin: a gate that can decide from the base alone may
  // exit without reading, which races spawnSync writing an input pipe (EPIPE).
  const fixtureDir = await mkdtemp(join(tmpdir(), "postgres-lane-paths-"));
  try {
    const fixturePath = join(fixtureDir, "changed-paths");
    await writeFile(fixturePath, "docs/260224-product-language.md\n");
    for (const [base, expected] of [
      ["people/session-isolation-group4-1203", "run=true"],
      ["feat/people", "run=true"],
      ["feature/unrelated", "run=false"],
    ] as const) {
      const input = await open(fixturePath, "r");
      try {
        const decided = execFileSync("bash", ["scripts/ci/postgres-lane-gate.sh", "pull_request", base], {
          cwd: repoRoot,
          encoding: "utf8",
          env: { ...process.env, POSTGRES_LANE_GATE_PATHS: "stdin" },
          stdio: [input.fd, "pipe", "pipe"],
        });
        assert.equal(decided.trim(), expected, base);
      } finally {
        await input.close();
      }
    }
  } finally {
    await rm(fixtureDir, { force: true, recursive: true });
  }
});

test("the mutation job builds the console before Stryker's dry run", async () => {
  // The mutation job runs this cohort's tests too, as Stryker's unmutated
  // baseline. It is not a sharded test lane, so its one build remains in the job.
  const workflow = await readFile(MUTATION_WORKFLOW_PATH, "utf8");

  const buildIndex = workflow.indexOf("pnpm --dir apps/console run build");
  assert.notEqual(buildIndex, -1, "the mutation workflow must build apps/console before the dry run");

  const strykerIndex = workflow.indexOf("pnpm exec stryker run");
  assert.notEqual(strykerIndex, -1, "expected the workflow to run stryker");
  assert.ok(buildIndex < strykerIndex, "the console build must come before stryker");
});

test("PostgreSQL shard 0 publishes the retained console build and the parallel proof gates the lane", async () => {
  const workflow = await readFile(POSTGRES_WORKFLOW_PATH, "utf8");
  const shard = workflowJob(workflow, "test-postgres-shard");
  const build = workflowStep(shard, "Build console for dependent tests");
  const proofJob = workflowJob(workflow, "verify-console-distdir");
  const proofInstall = workflowStep(proofJob, "Install reference dependencies");
  const proofWorkspaceBuild = workflowStep(proofJob, "Build workspace packages");
  const proofCache = workflowStep(proofJob, "Restore Console build cache");
  const baselineBuild = workflowStep(proofJob, "Build default Console output for comparison");
  const proof = workflowStep(proofJob, "Verify custom Console distDir at runtime");
  const failureEvidence = workflowStep(proofJob, "Upload custom Console distDir failure evidence");
  const testIndex = shard.indexOf("- name: Test reference implementation (postgres)");
  const publish = workflowStep(shard, "Publish retained console build for People browser run");
  const buildIndex = shard.indexOf(build);
  const publishIndex = shard.indexOf(publish);

  assert.match(build, /id: build-console/);
  assert.match(shard, /needs: \[gate\]/);
  assert.match(proofJob, /needs: \[gate\]/);
  assert.match(proofJob, /if: needs\.gate\.outputs\.run == 'true'/);
  assert.match(baselineBuild, /run: pnpm --dir apps\/console run build/);
  assert.match(proof, /PDPP_TEST_NEXT_DIST_DIR: \.next-test-ci-\$\{\{ github\.run_id \}\}/);
  assert.match(proof, /run: node scripts\/console-custom-distdir-proof\.mjs/);
  assert.match(proofInstall, /id: reference-dependencies/);
  assert.match(proofWorkspaceBuild, /if: steps\.reference-dependencies\.outputs\.cache-hit == 'true'/);
  assert.ok(proofJob.indexOf(proofCache) < proofJob.indexOf(baselineBuild));
  for (const command of WORKSPACE_BUILD_COMMANDS) {
    assert.ok(proofWorkspaceBuild.includes(command), `custom distDir proof must build ${command} after a cache hit`);
  }
  assert.match(failureEvidence, /if: failure\(\)/);
  assert.match(failureEvidence, /name: reference-console-distdir-proof-\$\{\{ github\.run_id \}\}/);
  assert.ok(proofJob.indexOf(baselineBuild) < proofJob.indexOf(proof));
  assert.ok(!shard.includes("Verify custom Console distDir at runtime"));
  assert.ok(!shard.includes("Upload custom Console distDir failure evidence"));
  assert.match(publish, /if: matrix\.shard == 0 && steps\.build-console\.outcome == 'success'/);
  assert.match(publish, /uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2/);
  assert.match(publish, /name: reference-console-next-\$\{\{ github\.run_id \}\}/);
  assert.match(publish, /overwrite: true/);
  assert.match(publish, /path: apps\/console\/\.next\/\*\*/);
  assert.match(publish, /include-hidden-files: true/);
  assert.match(publish, /if-no-files-found: error/);
  assert.match(publish, /retention-days: 3/);
  assert.ok(buildIndex < publishIndex, "upload follows the selected shard's successful console build");
  assert.ok(publishIndex < testIndex, "upload preserves the console build before tests can modify it");
  assert.equal((workflow.match(/name: reference-console-next-/g) ?? []).length, 1);

  const aggregate = workflowJob(workflow, "test-postgres");
  assert.match(aggregate, /needs: \[gate, test-postgres-shard, verify-console-distdir\]/);
  const laneGate = workflowStep(aggregate, "Require the PostgreSQL lane checks to pass");
  assert.match(laneGate, /if: always\(\)/);
  assert.match(laneGate, /DISTDIR_RESULT: \$\{\{ needs\.verify-console-distdir\.result \}\}/);
  assert.match(laneGate, /DISTDIR_RESULT.*== success/);
  assert.match(laneGate, /DISTDIR_RESULT.*== skipped/);

  const proofSource = await readFile(join(REPO_ROOT, "scripts/console-custom-distdir-proof.mjs"), "utf8");
  assert.match(proofSource, /const consoleServer = launch\(/);
  assert.match(proofSource, /observeChild\(consoleServer\)/);
  assert.match(proofSource, /const harnessExitCode = await runOwnedHarness\(/);
  assert.match(proofSource, /assert\.equal\(harnessExitCode, 0/);

  const defaultWorkflow = await readFile(WORKFLOW_PATH, "utf8");
  assert.doesNotMatch(defaultWorkflow, /reference-console-next-/);
});

test("PostgreSQL lane runs on isolated custom Console proof inputs for a main-bound PR", async () => {
  const workflow = await readFile(POSTGRES_WORKFLOW_PATH, "utf8");
  const gate = workflowJob(workflow, "gate");
  const decide = workflowStep(gate, "Decide");
  const laneTest = workflowStep(gate, "Test the PostgreSQL lane gate");
  assert.match(laneTest, /bash scripts\/ci\/postgres-lane-gate-test\.sh/);
  assert.ok(gate.indexOf(laneTest) < gate.indexOf(decide), "the gate job tests the decision first");
  assert.match(decide, /bash scripts\/ci\/postgres-lane-gate\.sh "\$EVENT_NAME" "\$BASE_REF"/);
  const mainBoundPullRequestRunsLane = (changedPath: string) =>
    execFileSync("bash", [join(REPO_ROOT, "scripts/ci/postgres-lane-gate.sh"), "pull_request", "main"], {
      encoding: "utf8",
      env: { ...process.env, POSTGRES_LANE_GATE_PATHS: "stdin" },
      input: `${changedPath}\n`,
    }).trim() === "run=true";

  const isolatedChanges = [
    "scripts/console-custom-distdir-proof.mjs",
    "scripts/test-scratch/console-build-output.mjs",
    "scripts/reachability/disk-floor.mjs",
    "e2e/harness.mjs",
    "e2e/harness-safety.mjs",
    "apps/console/next.config.mjs",
    "apps/console/package.json",
    "pnpm-lock.yaml",
  ];
  for (const changedPath of isolatedChanges) {
    assert.equal(
      mainBoundPullRequestRunsLane(changedPath),
      true,
      `a main-bound PR changing only ${changedPath} must run the PostgreSQL proof lane`
    );
  }
  assert.equal(mainBoundPullRequestRunsLane("docs/unrelated.md"), false, "a docs-only main-bound PR skips the lane");

  const shard = workflowJob(workflow, "test-postgres-shard");
  assert.match(workflowStep(shard, "Upload shard accounting receipt"), /overwrite: true/);
  assert.match(workflowStep(shard, "Upload the slice's PostgreSQL case count"), /overwrite: true/);
});
