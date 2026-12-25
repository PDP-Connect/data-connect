// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pg from "pg";
import { provisionTestDatabase } from "../server/postgres-test-database-guard.ts";
import { resolveReferenceRevision } from "../server/reference-revision.ts";
import {
  dedicatedPostgresTestUrl,
  isDedicatedPostgresTestDatabaseName,
} from "../test/helpers/dedicated-postgres-test-url.ts";
import { ACCOUNTING_REPORTER_FD } from "./child-process-output.ts";
import { deriveDedicatedPostgresDbNameForFile } from "./dedicated-postgres-db-name.ts";
import { resolveFileConcurrency } from "./file-concurrency.ts";
import {
  killedFileDiagnosticsRoot,
  NESTED_DIAGNOSTICS_ROOT_ENV,
  runDirectoryName,
  writeKilledFileTail,
} from "./killed-file-diagnostics.ts";
import { countFileOutcomes, drainFileQueue, type NodeTestResult, superviseFileChild } from "./file-outcome.ts";
import { processGroupAlive, signalProcessGroup, terminateProcessGroup } from "./file-process-group.ts";
import { createOwnedTestResource, type OwnedTestResource, settleAll } from "./owned-test-resource.ts";
import { assertPostgresProfilePreflight } from "./postgres-profile-preflight.ts";
import { isPostgresTemplateEligibleFilePath } from "./postgres-template-eligibility.ts";
import {
  clonePostgresTestDatabaseFromTemplate,
  deriveDedicatedPostgresTemplateName,
  dropPostgresTestTemplate,
  ensurePostgresTestTemplate,
  POSTGRES_TEST_RUNNER_NONCE_BYTES,
} from "./postgres-test-template.ts";
import { needsOuterPostgresDatabase, needsPostgresRestoreDatabase } from "./run-tests-db-requirements.ts";
import { discoverSelectedTestFiles } from "./run-tests-discovery.ts";
import { shardedFiles } from "./run-tests-postgres-lane.ts";
import {
  readShardTimings,
  selectTestShard,
  shardSetupForProfile,
  withoutShardEnvironment,
} from "./run-tests-shard.ts";
import { containedPath, RUN_AUTHORITY_SCHEMA } from "./test-accounting/inventory.ts";
import { namedSkipRowsOwedBy } from "./test-accounting/named-skip-files.ts";
import { type StructuredSummary, StructuredSummaryError } from "./test-accounting/receipt.ts";
import {
  accountingResultLine,
  assertNamedSkipMappingsFullyConsumed,
  repositoryPaths,
  riConfiguredNamedSkipMappingIdentities,
  structuredNodeSummary,
} from "./test-accounting/receipt.ts";
import type { ProcessEnvLike } from "./test-env.ts";
import { buildScrubbedTestEnv } from "./test-env.ts";
import { requireExplicitTestProfile, storageProfileEnvironment } from "./test-profile-env.ts";
import { assertWorkspaceRuntimeDependencies } from "./workspace-runtime-dependency-preflight.ts";
import { writeTestTimingLine } from "./test-timing-context.ts";

/** The `run-authority` JSON file shape accepted via `--accounting-authority`. */
interface AccountingAuthority {
  expires_at: string;
  files: string[];
  nonce: string;
  profile: string;
  run_id: string;
  schema: string;
  suite: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);
const testDir = join(repoRoot, "test");
const reportFeedbackFiles = process.argv.includes("--report-feedback-files");
const rawForwardedArgs = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--") && arg !== "--report-feedback-files");
const accountingIndex = rawForwardedArgs.indexOf("--accounting-authority");
const accountingPath = accountingIndex === -1 ? undefined : rawForwardedArgs[accountingIndex + 1];
if (accountingIndex !== -1 && !accountingPath) {
  throw new Error("--accounting-authority requires PATH");
}
const forwardedArgs =
  accountingIndex === -1
    ? rawForwardedArgs
    : rawForwardedArgs.filter((_, index) => index !== accountingIndex && index !== accountingIndex + 1);
// --test-force-exit is deliberately NOT forwarded to child test processes.
// Node's own test-runner harness stops delivering reporter events partway
// through a run once it decides to force-exit — confirmed directly: a
// reporter's `for await (const event of source)` loop completes normally
// but short by up to ~20% of expected events, non-deterministically, even
// though every test itself ran and passed. That silently truncates whatever
// structured accounting a reporter is building (skip/pass/fail counts) on a
// fully green file. Bounded termination for a genuinely hung file (a leaked
// handle after every test has already finished) is instead enforced by this
// runner's own watchdog in runNodeTest(), which lets a normal run exit on
// its own (draining reporter output completely) and signals a child that
// either stops producing output or exceeds a separate absolute deadline.
const effectiveArgs = forwardedArgs;
const DEFAULT_PER_FILE_IDLE_TIMEOUT_MS = 120_000;
// cli.test.ts took about 343s in isolation, and collection-profile.test.ts
// exceeded the former 480s wall-clock limit while still producing reporter
// events. Fifteen minutes leaves measured headroom and remains below one
// third of the 45-minute CI job limit.
const DEFAULT_PER_FILE_HARD_TIMEOUT_MS = 900_000;

function readPositiveTimeout(name: string, fallbackMs: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallbackMs;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer number of milliseconds`);
  }
  return value;
}

const PER_FILE_IDLE_TIMEOUT_MS = readPositiveTimeout("PDPP_TEST_FILE_TIMEOUT_MS", DEFAULT_PER_FILE_IDLE_TIMEOUT_MS);
const PER_FILE_HARD_TIMEOUT_MS = readPositiveTimeout(
  "PDPP_TEST_FILE_HARD_TIMEOUT_MS",
  DEFAULT_PER_FILE_HARD_TIMEOUT_MS
);
if (PER_FILE_HARD_TIMEOUT_MS < PER_FILE_IDLE_TIMEOUT_MS) {
  throw new Error("PDPP_TEST_FILE_HARD_TIMEOUT_MS must be greater than or equal to PDPP_TEST_FILE_TIMEOUT_MS");
}
// The raw output of a killed file is never printed. Locally it goes to a private
// file under the per-user state directory, which outlives a sandboxed run's
// TMPDIR. On CI the log is public, so nothing is kept.
const killedFileDiagnosticsDir = killedFileDiagnosticsRoot();
const KILLED_FILE_RAW_TAIL_DIR =
  killedFileDiagnosticsDir === undefined ? undefined : join(killedFileDiagnosticsDir, runDirectoryName());
const usesAccountingReporter = !effectiveArgs.some((arg) => arg === "--test-reporter" || arg.startsWith("--test-reporter="));
if (usesAccountingReporter) {
  effectiveArgs.push(
    `--test-reporter=${fileURLToPath(new URL("./test-accounting/node-reporter-pipe.ts", import.meta.url))}`
  );
}
if (!effectiveArgs.some((arg) => arg === "--import" || arg.startsWith("--import="))) {
  effectiveArgs.unshift("--import", "tsx");
}
// Hermetic network guard: activate for every test child so each test-owned
// server auto-grants its own bound origin and any unbound/ambient origin
// (e.g. the live production server on :7662) is fail-closed blocked. See
// scripts/hermetic/{guard,preload}.ts. On by default; set PDPP_HERMETIC_GUARD=0
// to run the suite without it (guard-absent parity). The preload is inert
// unless PDPP_HERMETIC_GUARD=1, which this runner sets in the child env below.
// tsx is registered first (above) so the `.ts` preload can be type-stripped.
const hermeticGuardEnabled = process.env.PDPP_HERMETIC_GUARD !== "0";
if (hermeticGuardEnabled) {
  effectiveArgs.push("--import", fileURLToPath(new URL("./hermetic/preload.ts", import.meta.url)));
}
const accountingAuthority: AccountingAuthority | undefined = accountingPath
  ? JSON.parse(await readFile(accountingPath, "utf8"))
  : undefined;
if (
  accountingAuthority &&
  (accountingAuthority.schema !== RUN_AUTHORITY_SCHEMA || new Date(accountingAuthority.expires_at) < new Date())
) {
  throw new Error("accounting authority is invalid or expired");
}
if (
  accountingAuthority &&
  (accountingAuthority.suite !== "ri-default" || accountingAuthority.profile !== process.env.PDPP_TEST_PROFILE)
) {
  throw new Error("accounting authority does not bind the selected RI profile");
}
// The bound authority check above establishes authority.profile === this
// environment value. Reuse the same explicit-profile policy for both bound
// and unbound invocations, so malformed metadata cannot select the old
// memory-default fallback or reach child execution.
const selectedProfile = requireExplicitTestProfile(process.env);
await assertWorkspaceRuntimeDependencies(dirname(repoRoot));
const requestedConcurrency = Number.parseInt(process.env.PDPP_TEST_CONCURRENCY || "", 10);
// Boot-time schedule auto-enrollment is OFF by default under the test harness.
//
// A test that seeds a connection and then calls `startServer` does not want a
// live schedule attached to it: the scheduler starts real background runs and
// its interval timer holds the event loop open, so the file finishes every
// assertion and then never exits and this runner kills it on the idle timeout.
// ~60 server fixtures force-close their sockets without stopping the scheduler,
// so they would each need their own teardown fix; defaulting the enroller off
// here fixes the class at the seam that owns it.
//
// This stayed invisible until auto-enrollment began keying schedule rows to the
// connection. While rows were keyed by the bare connector id they matched no
// connection, so the scheduler never had anything to start.
//
// A test that genuinely exercises enrollment sets `autoEnrollEligibleSchedules:
// true` on its own `startServer` call (the explicit opt beats this env default),
// and an operator can still force the old behavior with
// PDPP_SKIP_AUTO_SCHEDULE_ENROLLMENT=0.
const testHarnessEnv: NodeJS.ProcessEnv = {
  PDPP_SKIP_AUTO_SCHEDULE_ENROLLMENT: "1",
  ...process.env,
};
// Test files run in separate processes; resolve their identical default once
// here so each first server start avoids spawning Git twice.
if (!testHarnessEnv.PDPP_TEST_REFERENCE_REVISION?.trim()) {
  testHarnessEnv.PDPP_TEST_REFERENCE_REVISION = resolveReferenceRevision();
}
const scrubbedBaseEnv = storageProfileEnvironment(selectedProfile, buildScrubbedTestEnv(testHarnessEnv));
const configuredPostgresTestUrl = scrubbedBaseEnv.PDPP_TEST_POSTGRES_URL;
const configuredPostgresRestoreUrl = scrubbedBaseEnv.PDPP_TEST_POSTGRES_RESTORE_URL;
const dedicatedBasePostgresTestUrl: string | null = configuredPostgresTestUrl
  ? dedicatedPostgresTestUrl(configuredPostgresTestUrl)
  : null;

// Validate every persistent PostgreSQL target before the runner derives an
// admin URL, opens a connection, or starts a test child. `pg` lets query
// parameters override connection-string authority and path, so only the
// narrow dedicated-url contract reaches the real-Postgres lane. The restore
// target is independently preflighted, then receives its own cold per-file
// database before the backup oracle can touch it.
await assertPostgresProfilePreflight({
  primaryUrl: configuredPostgresTestUrl,
  profile: selectedProfile,
  restoreUrl: configuredPostgresRestoreUrl,
});

// --- Per-file Postgres database isolation ---
//
// When PDPP_TEST_POSTGRES_URL is set, each test file receives its own
// ephemeral database created before spawn and dropped after its child exits,
// whether or not the file passes. This eliminates cross-file state pollution
// without requiring any changes to individual test files.

let fileCounter = 0;
const runnerId = randomBytes(4).toString("hex");
const testTimingRunId = randomBytes(8).toString("hex");
// Test files can start a nested runner (for example, the signal-cleanup test).
// It inherits the selected outer file's environment, but its captured output
// is part of that test's behavior, so only the top-level CI runner reports
// runner-boundary timings.
const reportRunnerTimings = process.env.PDPP_TEST_FILE === undefined;
const reportChildRusage = process.env.PDPP_TEST_TIMING === "1";
if (reportRunnerTimings && reportChildRusage) {
  effectiveArgs.push("--import", fileURLToPath(new URL("./test-accounting/child-rusage.mjs", import.meta.url)));
}
// A separate, wider nonce names the run's TEMPLATE. It is not the same value
// as `runnerId` above because the two have different jobs: `runnerId` is
// embedded in per-file database names, whose authorization grammar
// (test/helpers/dedicated-postgres-test-url.ts) pins it at exactly 8 hex
// chars, while the template name is the only thing separating this run's
// template from any other run's on a shared cluster. External review P1-2
// required >=128 bits there, since a collision is precisely the condition
// under which one run could inherit another's template.
const templateRunnerId = randomBytes(POSTGRES_TEST_RUNNER_NONCE_BYTES).toString("hex");

// Set once, before the worker pool starts, when a Postgres profile is
// active (see the ensurePostgresTestTemplate() call below). Per-file/per-test
// database creation clones from this template instead of bootstrapping schema
// from scratch -- see scripts/postgres-test-template.ts for the fail-closed
// contract (a missing/unusable template throws, it is never silently skipped).
let postgresTestTemplateName: string | null = null;
// Identity token of the template THIS run built (scripts/postgres-test-template.ts,
// `identityDigest`): handed to every child as PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY so a
// child's clone-time check accepts only this exact build, not any template that
// happens to carry the same name.
let postgresTestTemplateIdentity: string | null = null;
let postgresTestTemplateSchemaVersion: string | null = null;

/**
 * Derive the admin connection URL from a per-test URL by replacing the
 * database path segment with 'postgres' (always present on any standard PG
 * server). This gives us a stable admin connection independent of the base
 * DB name the operator chose.
 */
function adminUrlFromBase(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.pathname = "/postgres";
  return u.toString();
}

/**
 * Derive a short, safe DB name from the test file path, a per-run random ID,
 * and a monotonic counter so concurrent runners and workers never collide.
 * The pure derivation itself lives in `dedicated-postgres-db-name.ts` so it
 * can be unit-tested without importing this top-level-await CLI script.
 */
function deriveDbName(filePath: string, label?: "restore"): string {
  fileCounter += 1;
  const fileName = filePath.split("/").pop() ?? filePath;
  const labeledPath = label ? `${label}_${fileName}` : filePath;
  const dbName = deriveDedicatedPostgresDbNameForFile(labeledPath, runnerId, fileCounter);
  if (!isDedicatedPostgresTestDatabaseName(dbName)) {
    throw new Error(`runner derived a database name outside the dedicated test contract: ${dbName}`);
  }
  return dbName;
}

interface TestDbAllocation {
  release: () => Promise<void>;
  // True only when the runner cloned this per-file database from its verified
  // schema template. Cold databases retain the full bootstrap path.
  schemaBootstrappedFromTemplate: boolean;
  schemaVersion: string | null;
  url: string;
}

// Databases remain registered from CREATE until DROP succeeds. The first
// signal stops admission and drains workers before releasing these resources.
const activeAllocations = new Set<OwnedTestResource>();
const activeTemplates = new Set<OwnedTestResource>();
const activeChildren = new Set<ChildProcess>();
let stopping = false;
let signalExitCode: number | undefined;
let signalCleanupArmed = false;

function armSignalCleanup(): void {
  if (signalCleanupArmed) {
    return;
  }
  signalCleanupArmed = true;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      stopping = true;
      signalExitCode ??= sig === "SIGINT" ? 130 : 143;
      // Main stops new work, signals active children, and cleans up after
      // in-flight allocation and worker operations settle. A hung CREATE or
      // DROP is bounded outside the runner: it always runs under
      // scripts/test-scratch/run-command.ts or test-sandbox, which SIGKILL
      // the whole process group after a grace period.
      for (const child of activeChildren) terminateProcessGroup(child).catch(() => undefined);
    });
  }
  // Children run in their own process groups, so a runner that exits
  // without its workers draining must still take them down.
  process.on("exit", () => {
    for (const child of activeChildren) signalProcessGroup(child, "SIGKILL");
  });
}

async function allocateTestDb(
  filePath: string,
  baseUrl: string,
  { cold, label }: { cold: boolean; label?: "restore" }
): Promise<TestDbAllocation> {
  const dbName = deriveDbName(filePath, label);
  const adminUrl = adminUrlFromBase(baseUrl);
  const testUrl = new URL(baseUrl);
  testUrl.pathname = `/${dbName}`;
  // DEFAULT IS COLD: only explicitly reviewed files can use a template. This
  // is fail-closed, not an opt-out; an eligible file must fail if its template
  // is missing or unusable rather than silently taking the cold path.
  const useTemplate = !cold && isPostgresTemplateEligibleFilePath(filePath);
  const coldReason = cold ? (label === "restore" ? "restore-database" : "forced-cold") : useTemplate ? undefined : "file-not-template-eligible";
  const provisionStartedAt = reportRunnerTimings ? Date.now() : undefined;
  const allocation = await createOwnedTestResource({
    registry: activeAllocations,
    create: async (onCreated) => {
      if (useTemplate) {
        const templateName = postgresTestTemplateName;
        const identity = postgresTestTemplateIdentity;
        if (!(templateName && identity && postgresTestTemplateSchemaVersion)) {
          throw new Error("missing runner-bound template identity");
        }
        await clonePostgresTestDatabaseFromTemplate(baseUrl, dbName, templateName, identity, onCreated);
      } else {
        const client = new pg.Client({ connectionString: adminUrl });
        try {
          await client.connect();
          // No pre-emptive DROP: a collision must never destroy another run.
          await client.query(`CREATE DATABASE "${dbName}"`);
          onCreated();
        } finally {
          await client.end().catch(() => undefined);
        }
      }
      return testUrl.toString();
    },
    provision: async (url) => {
      try {
        if (!useTemplate) await provisionTestDatabase(url);
      } finally {
        const event: Record<string, unknown> = {
          database: dbName,
          file: label ? `${filePath}.${label}` : filePath,
          path: useTemplate ? "template-clone" : "cold-bootstrap",
          startupSchema: useTemplate ? "prebootstrapped" : "cold",
        };
        if (reportRunnerTimings) {
          event.ms = Date.now() - (provisionStartedAt as number);
          event.runId = testTimingRunId;
          if (coldReason) event.reason = coldReason;
        }
        writeTestTimingLine(`PDPP_TEST_DB_PROVISION ${JSON.stringify(event)}\n`);
      }
    },
    destroy: async () => {
      const dropStartedAt = reportRunnerTimings ? Date.now() : undefined;
      const client = new pg.Client({ connectionString: adminUrl });
      try {
        await client.connect();
        await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await client.end().catch(() => undefined);
        if (reportRunnerTimings) {
          writeTestTimingLine(`PDPP_TEST_DB_DROP ${JSON.stringify({ database: dbName, file: label ? `${filePath}.${label}` : filePath, ms: Date.now() - (dropStartedAt as number), runId: testTimingRunId })}\n`);
        }
      }
    },
  });
  return {
    url: allocation.value,
    release: allocation.release,
    schemaBootstrappedFromTemplate: useTemplate,
    schemaVersion: useTemplate ? postgresTestTemplateSchemaVersion : null,
  };
}

async function runNodeTest(filePath: string, extraArgs: string[]): Promise<NodeTestResult> {
  const startedAt = Date.now();
  const baseEnv: ProcessEnvLike = scrubbedBaseEnv;
  const baseUrl = dedicatedBasePostgresTestUrl;

  // Unknown files retain an outer DB. Restore allocation is separate and cold.
  let allocation: TestDbAllocation | undefined;
  let restoreAllocation: TestDbAllocation | undefined;
  const releaseFileResources = () => settleAll(
    [allocation, restoreAllocation].flatMap((item) => (item ? [item.release()] : []))
  );
  try {
    if (baseUrl && needsOuterPostgresDatabase(filePath)) {
      try {
        allocation = await allocateTestDb(filePath, baseUrl, { cold: false });
      } catch (error) {
        // Never fall back to the shared base database after allocation fails.
        throw new Error(`could not allocate a dedicated Postgres test database for ${filePath}`, { cause: error });
      }
    }

    if (baseUrl && configuredPostgresRestoreUrl && needsPostgresRestoreDatabase(filePath)) {
      restoreAllocation = await allocateTestDb(filePath, configuredPostgresRestoreUrl, { cold: true, label: "restore" });
    }
    if (stopping) {
      throw new Error("test runner interrupted before child spawn");
    }
  } catch (error) {
    try {
      await releaseFileResources();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "file setup and cleanup failed");
    }
    throw error;
  }

  const childEnvBase: ProcessEnvLike = withoutShardEnvironment(baseEnv);
  // Do not let a caller-provided marker authorize a different allocation.
  // Only the template-clone branch below binds this to the current database.
  delete childEnvBase.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME;
  delete childEnvBase.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION;
  if (allocation) {
    childEnvBase.PDPP_TEST_POSTGRES_URL = allocation.url;
    if (allocation.schemaBootstrappedFromTemplate) {
      // The child may skip only the bootstrap already completed in this exact
      // clone. Its database name, expected schema version and in-database
      // clone state bind the fast path to the current database contents.
      childEnvBase.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME = new URL(allocation.url).pathname.slice(1);
      if (!allocation.schemaVersion) {
        throw new Error("template clone allocation has no verified bootstrap schema version");
      }
      childEnvBase.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION = allocation.schemaVersion;
    }
  }
  if (postgresTestTemplateName && postgresTestTemplateIdentity) {
    // Passed to every child: helper-owned databases use the same explicit
    // eligibility allowlist and keep DEFAULT IS COLD independently.
    childEnvBase.PDPP_TEST_POSTGRES_TEMPLATE = postgresTestTemplateName;
    childEnvBase.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY = postgresTestTemplateIdentity;
  }
  if (restoreAllocation) {
    childEnvBase.PDPP_TEST_POSTGRES_RESTORE_URL = restoreAllocation.url;
  }
  if (KILLED_FILE_RAW_TAIL_DIR !== undefined) {
    childEnvBase[NESTED_DIAGNOSTICS_ROOT_ENV] = join(KILLED_FILE_RAW_TAIL_DIR, "nested");
  }
  if (reportRunnerTimings) {
    childEnvBase.PDPP_TEST_TIMING = "1";
    childEnvBase.PDPP_TEST_FILE = filePath;
    childEnvBase.PDPP_TEST_TIMING_RUN_ID = testTimingRunId;
  } else {
    delete childEnvBase.PDPP_TEST_TIMING;
    delete childEnvBase.PDPP_TEST_FILE;
    delete childEnvBase.PDPP_TEST_TIMING_RUN_ID;
  }
  // Turn the preload (appended to effectiveArgs above) live in the child. Left
  // unset when the guard is disabled so the child is byte-identical to a
  // pre-guard run (guard-absent parity).
  const childEnv: ProcessEnvLike = hermeticGuardEnabled ? { ...childEnvBase, PDPP_HERMETIC_GUARD: "1" } : childEnvBase;
  // A server writes its identity key file to its data directory on first start, and its database
  // remembers that identity. Files that run side by side must not share the default directory
  // (`<repo>/data`): two of them would race to make the file and one database would then hold an
  // identity the file no longer has. Each file gets its own folder unless the caller chose one.
  const fileDataDir = childEnv.PDPP_DATA_DIR ? undefined : mkdtempSync(join(tmpdir(), "pdpp-test-file-data-"));
  if (fileDataDir) childEnv.PDPP_DATA_DIR = fileDataDir;

  return new Promise<NodeTestResult>((resolve) => {
    const childStartedAt = reportRunnerTimings ? Date.now() : undefined;
    const child = spawn(process.execPath, ["--test", ...extraArgs, filePath], {
      cwd: repoRoot,
      env: childEnv,
      // Own process group: `node --test` runs the file in a descendant, so a
      // timeout or signal must kill the group, not only this child.
      detached: true,
      stdio: usesAccountingReporter ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);
    const reporterPipe = child.stdio[ACCOUNTING_REPORTER_FD];
    let outputLine = "";
    let firstTestEventMs: number | undefined;
    const onReporterChunk = (chunk: string): void => {
      if (firstTestEventMs !== undefined) return;
      outputLine += chunk;
      const lines = outputLine.split(/\r?\n/);
      outputLine = lines.pop() ?? "";
      if (lines.some((line) => /^PDPP_TEST_ACCOUNTING_EVENT \{"type":"test:(?:running|pass|fail)"/.test(line))) {
        firstTestEventMs = Date.now() - (childStartedAt as number);
      }
    };
    if (process.env.PDPP_TEST_SIGNAL_CLEANUP_HANDSHAKE_FOR_TEST === "1") {
      process.stdout.write(
        `PDPP_TEST_SIGNAL_CLEANUP_FILE_STARTED ${JSON.stringify({ file: filePath })}\n`
      );
    }
    child.once("close", () => activeChildren.delete(child));
    // A watchdog kill or a signal death is a failed file, not a runner error.
    resolve(
      superviseFileChild({
        child,
        filePath,
        hardDeadlineMs: PER_FILE_HARD_TIMEOUT_MS,
        idleBudgetMs: PER_FILE_IDLE_TIMEOUT_MS,
        rawTailDir: KILLED_FILE_RAW_TAIL_DIR,
        ...(usesAccountingReporter ? { reporterPipe: reporterPipe instanceof Readable ? reporterPipe : null } : {}),
        ...(reportRunnerTimings ? { onReporterChunk } : {}),
        startedAt,
      }).then(async (outcome) => {
        if (reportRunnerTimings) {
          writeTestTimingLine(`PDPP_TEST_CHILD_TIMING ${JSON.stringify({ file: filePath, firstTestEventMs: firstTestEventMs ?? null, totalMs: Date.now() - (childStartedAt as number), runId: testTimingRunId })}\n`);
        }
        // The file's slot is released only when nothing it started is alive,
        // including after a runner signal, where only the SIGTERM went out.
        if (processGroupAlive(child)) {
          await terminateProcessGroup(child);
        }
        return outcome;
      })
    );
  }).then(
    async (result) => {
      if (fileDataDir) rmSync(fileDataDir, { force: true, recursive: true });
      try {
        await releaseFileResources();
      } catch (cleanupError) {
        if (result.exitCode !== 0) {
          throw new AggregateError(
            [
              new Error(`test process for ${filePath} exited with code ${result.exitCode}:\n${result.output}`),
              cleanupError,
            ],
            "test execution and file cleanup failed"
          );
        }
        throw cleanupError;
      }
      return result;
    },
    async (error) => {
      if (fileDataDir) rmSync(fileDataDir, { force: true, recursive: true });
      try {
        await releaseFileResources();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "test execution and file cleanup failed");
      }
      throw error;
    }
  );
}

const filesFromIndex = effectiveArgs.indexOf("--files-from");
const privateNetworkIndex = effectiveArgs.indexOf("--private-network-files");
let testFiles = await discoverSelectedTestFiles(repoRoot, testDir, accountingAuthority?.files);
if (privateNetworkIndex !== -1) {
  // Exactly the files discovery leaves out because they need a loopback-only network. The caller supplies that
  // network; the fixture inside each file refuses to start without it.
  if (filesFromIndex !== -1 || accountingAuthority || process.env.PDPP_TEST_SHARD_INDEX !== undefined || process.env.PDPP_TEST_SHARD_COUNT !== undefined) {
    throw new Error("--private-network-files runs alone: no shard, accounting authority or --files-from");
  }
  effectiveArgs.splice(privateNetworkIndex, 1);
  const { PRIVATE_NETWORK_TEST_FILES } = await import("./run-tests-discovery.ts");
  testFiles = PRIVATE_NETWORK_TEST_FILES.map((file) => {
    containedPath(repoRoot, file, { existing: true, label: "private-network test file" });
    return file;
  });
} else if (filesFromIndex !== -1) {
  const path = effectiveArgs[filesFromIndex + 1];
  if (!path) throw new Error("--files-from requires PATH");
  effectiveArgs.splice(filesFromIndex, 2);
  const { discoverTestFiles } = await import("./run-tests-discovery.ts");
  const { validateFilesFrom } = await import("./run-tests-affected.ts");
  const requested = (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean);
  testFiles = await validateFilesFrom(requested, await discoverTestFiles(repoRoot, testDir));
}
const shardIndex = process.env.PDPP_TEST_SHARD_INDEX;
const shardCount = process.env.PDPP_TEST_SHARD_COUNT;
const shardReceiptPath = process.env.PDPP_TEST_SHARD_RECEIPT;
if (shardIndex !== undefined || shardCount !== undefined) {
  if (shardIndex === undefined || shardCount === undefined || !shardReceiptPath || accountingAuthority) {
    throw new Error("sharded runs require index, count, receipt path, and no accounting authority");
  }
  const count = Number(shardCount);
  testFiles = selectTestShard(
    shardedFiles(repoRoot, testFiles, selectedProfile, process.env),
    Number(shardIndex),
    count,
    readShardTimings(selectedProfile),
    shardSetupForProfile(selectedProfile, count)
  );
} else if (shardReceiptPath !== undefined) {
  throw new Error("PDPP_TEST_SHARD_RECEIPT requires a test shard");
}
const availableCpus = availableParallelism?.() ?? null;
const fileConcurrency = resolveFileConcurrency({
  availableCpus,
  profile: selectedProfile,
  requestedConcurrency,
  selectedFileCount: testFiles.length,
});
const fileWorkersEvent: Record<string, unknown> = { availableCpus, workers: fileConcurrency, selectedFiles: testFiles.length };
if (reportRunnerTimings) fileWorkersEvent.runId = testTimingRunId;
writeTestTimingLine(`PDPP_TEST_FILE_WORKERS ${JSON.stringify(fileWorkersEvent)}\n`);

const queue = [...testFiles];
const results: NodeTestResult[] = [];

function formatRunnerError(error: unknown): string {
  if (error instanceof AggregateError) {
    const nested = error.errors.map(formatRunnerError).join("\n");
    return `${error.stack ?? error.message}\n${nested}`;
  }
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

// Build the per-run Postgres schema template once, before any child spawns,
// when Postgres is in play and there is at least one file to run it for. This
// pays the full ~2000-line DDL bootstrap exactly once per gate run instead of
// once per file (or once per test() block for files using
// withTemporaryPostgresDatabase) -- see scripts/postgres-test-template.ts.
// A failure here is fatal (not caught): a gate that silently fell back to
// per-file bootstrap on template-build failure would hide a broken template
// behind a normal-looking (slow) green run, which is the one thing the task
// this exists for explicitly rules out.
armSignalCleanup();
const runnerErrors: unknown[] = [];
try {
  if (dedicatedBasePostgresTestUrl && testFiles.some(isPostgresTemplateEligibleFilePath)) {
    // The builder returns the identity it committed before publishing the
    // template. Do not re-read it off the template afterwards: an expectation
    // sourced from the thing being verified proves nothing (external review
    // P1-2).
    // Name the template before it exists, so a run interrupted mid-build
    // still tells its observer which database it may have created.
    process.stdout.write(
      `PDPP_TEST_DB_TEMPLATE ${JSON.stringify({ database: deriveDedicatedPostgresTemplateName(templateRunnerId) })}\n`
    );
    let createdOid: string | undefined;
    const template = await createOwnedTestResource({
      registry: activeTemplates,
      create: (onCreated) => ensurePostgresTestTemplate(dedicatedBasePostgresTestUrl, templateRunnerId, (oid) => {
        createdOid = oid;
        onCreated();
      }),
      destroy: async () => {
        await dropPostgresTestTemplate(
          dedicatedBasePostgresTestUrl,
          deriveDedicatedPostgresTemplateName(templateRunnerId),
          createdOid
        );
      },
    });
    postgresTestTemplateName = template.value.templateName;
    postgresTestTemplateIdentity = template.value.identityDigest;
    postgresTestTemplateSchemaVersion = template.value.schemaVersion;
  }

  const worker = () =>
    drainFileQueue({
      isStopping: () => stopping,
      onResult: (result) => {
        results.push(result);
        process.stdout.write(result.output);
        // Read by scripts/update-shard-timings.ts to keep the shard split balanced.
        const fileTimingEvent: Record<string, unknown> = { file: result.filePath, ms: result.durationMs };
        if (reportRunnerTimings) fileTimingEvent.runId = testTimingRunId;
        writeTestTimingLine(`PDPP_TEST_FILE_TIMING ${JSON.stringify(fileTimingEvent)}\n`);
      },
      queue,
      runFile: (file) => runNodeTest(file, effectiveArgs),
      stop: () => {
        stopping = true;
      },
    });

  await settleAll(Array.from({ length: fileConcurrency }, () => worker()));
} catch (error) {
  runnerErrors.push(error);
}
try {
  await settleAll([...activeAllocations].map((allocation) => allocation.release()));
} catch (error) {
  runnerErrors.push(error);
}
try {
  await settleAll([...activeTemplates].map((template) => template.release()));
} catch (error) {
  runnerErrors.push(error);
}

const selectedFiles = repositoryPaths("reference-implementation", testFiles);
if (accountingAuthority && JSON.stringify(selectedFiles) !== JSON.stringify(accountingAuthority.files)) {
  runnerErrors.push(new Error("RI discovery differs from authority-issued child selection"));
}
const EMPTY_KILLED_SUMMARY: StructuredSummary = {
  assertions: 0,
  consumed_mapping_identities: [],
  failed: 0,
  passed: 0,
  skip_reasons: {},
  skipped: 0,
};
// A killed child's result holds no event stream, so it contributes no
// assertion counts; its failure shows in failed_files and
// the exit code. A file whose events cannot be accounted (a rejected todo, an
// unexplained skip, a malformed event) is not a runner crash either: it
// contributes an empty summary and is reported after the accounting result.
const accountingErrors: { error: unknown; filePath: string }[] = [];
const summaries: StructuredSummary[] = results.map((result) => {
  if (result.killed) {
    return EMPTY_KILLED_SUMMARY;
  }
  try {
    // A custom or missing reporter cannot produce a canonical receipt. Never
    // fall back to arbitrary output, including for the last-start diagnostic.
    return structuredNodeSummary(result.accountingOutput ?? "");
  } catch (error) {
    accountingErrors.push({ error, filePath: result.filePath });
    return EMPTY_KILLED_SUMMARY;
  }
});
const skipReasons: Record<string, number> = {};
for (const summary of summaries) {
  for (const [reason, count] of Object.entries(summary.skip_reasons)) {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + count;
  }
}
const failed = results.find((result) => result.exitCode !== 0);
// A child can exit 0 while its reporter recorded a failure (`node --test`
// exits 0 when only a `todo` test fails). Exit codes alone would turn that run
// green, so a recorded failure event fails the gate too.
const silentFailures = results.filter(
  (result, index) => result.exitCode === 0 && (summaries[index]?.failed ?? 0) > 0
);
// A file fails once: on a non-zero exit, a recorded failure, or an accounting error.
const failedOtherwise = new Set([
  ...silentFailures,
  ...results.filter((result) => accountingErrors.some((entry) => entry.filePath === result.filePath)),
]);
const counts = {
  assertions: summaries.reduce((sum, summary) => sum + summary.assertions, 0),
  ...countFileOutcomes(results, failedOtherwise),
  failed: summaries.reduce((sum, summary) => sum + summary.failed, 0),
  passed: summaries.reduce((sum, summary) => sum + summary.passed, 0),
  planned_files: testFiles.length,
  skip_reasons: skipReasons,
  skipped: summaries.reduce((sum, summary) => sum + summary.skipped, 0),
};
// A full run checks the exact named-skip set here. Shards write their consumed
// identities for the aggregate job to check against that same configured set.
// Partial --files-from runs keep their prior behavior and skip this check.
if (
  filesFromIndex === -1 &&
  !failed &&
  silentFailures.length === 0 &&
  accountingErrors.length === 0 &&
  signalExitCode === undefined &&
  results.length === testFiles.length
) {
  const consumedMappingIdentities = summaries.flatMap((summary) => summary.consumed_mapping_identities);
  if (shardIndex !== undefined && shardReceiptPath) {
    await writeFile(
      shardReceiptPath,
      JSON.stringify({
        index: Number(shardIndex),
        count: Number(shardCount),
        files: selectedFiles,
        consumedMappingIdentities,
      }),
      { flag: "wx", mode: 0o600 }
    );
  } else {
    try {
      const configured = riConfiguredNamedSkipMappingIdentities(selectedProfile);
      // A run of some files owes only the rows those files emit; a row nothing emits is owed by every run.
      const { discoverTestFiles, PRIVATE_NETWORK_TEST_FILES } = await import("./run-tests-discovery.ts");
      const sources = new Map<string, string>();
      for (const file of [...(await discoverTestFiles(repoRoot, testDir)), ...PRIVATE_NETWORK_TEST_FILES]) {
        sources.set(file, await readFile(join(repoRoot, file), "utf8"));
      }
      assertNamedSkipMappingsFullyConsumed(
        consumedMappingIdentities,
        configured,
        namedSkipRowsOwedBy(configured, new Set(testFiles), sources)
      );
    } catch (error) {
      runnerErrors.push(error);
    }
  }
}
// The error's message can carry test-controlled text (a test name), so the
// public line holds only the file and a fixed kind. Locally the message goes to
// a private 0600 file next to the killed-file tails; on CI it is not kept.
for (const { error, filePath } of accountingErrors) {
  const kind = error instanceof StructuredSummaryError ? error.kind : "malformed-events";
  let line = `accounting error in ${filePath}: ${kind}`;
  if (KILLED_FILE_RAW_TAIL_DIR !== undefined) {
    const detail = error instanceof Error ? error.message : String(error);
    const path = await writeKilledFileTail(KILLED_FILE_RAW_TAIL_DIR, filePath, Buffer.from(`${detail}\n`));
    line += ` (details: ${path ?? "not saved"})`;
  }
  runnerErrors.push(new Error(line));
}
if (runnerErrors.length > 0 && failed) {
  runnerErrors.push(new Error(`test process for ${failed.filePath} exited with code ${failed.exitCode}:\n${failed.output}`));
}
if (accountingAuthority) {
  process.stdout.write(
    `${accountingResultLine({ counts, files: selectedFiles, nonce: accountingAuthority.nonce, profile: accountingAuthority.profile, run_id: accountingAuthority.run_id, suite: "ri-default" })}\n`
  );
}

const failedResults = results.flatMap((result, index) =>
  result.exitCode !== 0 || failedOtherwise.has(result) ? [{ index, result }] : []
);
// Display only. Partial feedback never produces or changes full-suite accounting receipts.
if (reportFeedbackFiles) {
  const observed = new Map(results.map((result) =>
    [result.filePath, result.exitCode !== 0 || failedOtherwise.has(result) ? "FAIL" : "PASS"] as const,
  ));
  for (const path of testFiles) {
    const outcome = observed.get(path);
    if (!outcome) runnerErrors.push(new Error(`selected feedback file did not run: ${JSON.stringify(path)}`));
    process.stdout.write(`[affected] ${outcome ?? "NOT RUN"} ${JSON.stringify(path)}\n`);
  }
}
function failureReasonFor(result: NodeTestResult, index: number): string {
  switch (result.failureReason?.kind) {
    case "hard-timeout":
      return `hard deadline exceeded after ${result.failureReason.afterMs} ms`;
    case "idle-timeout":
      return "idle timeout";
    case "terminated":
      return `signal ${result.failureReason.termination}`;
    default: {
      const summary = summaries[index];
      if (summary && summary.failed > 0) {
        return `test failures: ${summary.failed}`;
      }
      const accountingError = accountingErrors.find((entry) => entry.filePath === result.filePath);
      if (accountingError) {
        const kind = accountingError.error instanceof StructuredSummaryError
          ? accountingError.error.kind
          : "malformed-events";
        return `test accounting error: ${kind}`;
      }
      return `exit code ${result.exitCode}`;
    }
  }
}
function escapeAnnotationValue(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}
if (failedResults.length > 0 || runnerErrors.length > 0 || signalExitCode !== undefined) {
  const entries = failedResults.map(({ index, result }) => ({
    filePath: result.filePath,
    reason: failureReasonFor(result, index),
  }));
  process.stderr.write(
    `[run-tests] failure summary\nFailed test files (${counts.failed_files}):\n` +
      entries.map(({ filePath, reason }) => `- ${filePath}: ${reason}`).join("\n") +
      `\nTotal failed files: ${counts.failed_files}\n` +
      entries
        .map(({ filePath, reason }) => `::error file=${escapeAnnotationValue(filePath)}::${escapeAnnotationValue(reason)}`)
        .join("\n") +
      "\n"
  );
}

if (runnerErrors.length > 0) {
  const error = runnerErrors.length === 1
    ? runnerErrors[0]
    : new AggregateError(runnerErrors, "test runner execution and cleanup failed");
  if (signalExitCode !== undefined) {
    process.stderr.write(`${formatRunnerError(error)}\n`);
    process.exitCode = signalExitCode;
  } else {
    throw error;
  }
}
if (signalExitCode !== undefined) {
  process.exitCode = signalExitCode;
} else if (failed) {
  process.exitCode = failed.exitCode;
} else if (silentFailures.length > 0) {
  process.stderr.write(
    `[run-tests] ${silentFailures.map((result) => result.filePath).join(", ")} recorded failure events although the test process exited 0\n`
  );
  process.exitCode = 1;
}
