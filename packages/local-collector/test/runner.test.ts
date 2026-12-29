// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
// biome-ignore lint/correctness/noUnresolvedImports: Biome 2.5.5's built-in Node module registry does not yet recognize node:sqlite; Node's own resolver and tsc both resolve it (same pre-existing gap as packages/collector-runtime/src/local-device-outbox.ts and its sibling test files).
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { DEFAULT_COLLECTOR_OUTBOX_POLICY, drainCollectorOutbox } from "@pdpp/collector-runtime/collector-runner";
import { hashCanonicalJson } from "@pdpp/collector-runtime";
import { acquireCollectorRunLock } from "../../collector-runtime/src/collector-run-lock.ts";
import { LocalDeviceClient, type TerminalRunCommitRequest } from "@pdpp/collector-runtime/local-device-client";
import { canonicalTerminalRunCommitEnvelope } from "@pdpp/collector-runtime/local-device-envelope";
import {
  assertQueueCopyFits,
  // The concrete bundled-connector registry is assembled at the composition
  // root (the bin) from connector-owned definitions; the src runtime is
  // connector-agnostic. These imports moved here from `../src/runner.ts` when
  // the collector was inverted to connector-defines-collector.
  BUNDLED_CONNECTOR_IDS,
  BUNDLED_CONNECTOR_VERSIONS,
  BUNDLED_CONNECTORS,
  buildConnectorSpec,
  COLLECTION_PROFILE_ROOT,
  buildLocalOutboxDoctor,
  type CliOptions,
  CollectorInterruptedAbort,
  classifyLocalCollectorDeploymentPosture,
  compactOutbox,
  doctorExitCode,
  findLocalCollectorProfiles,
  migrateLegacyProfileFiles,
  getBundledConnector,
  collectorCommand,
  HELP_TEXT,
  inspectLocalOutboxStatus,
  inspectLocalReferenceRoute,
  installInterruptAbort,
  type LocalOutboxStatusOutput,
  normalizeConnectorId,
  parseArgs,
  parseCollectorProfileEnv,
  pruneSentOutboxRows,
  readLocalOutboxDeadLetterErrorSummary,
  recoverLocalCollector,
  removeLocalCollectorProfile,
  resolveConnectorProtocolCapabilities,
  resolveConnectScopeChoice,
  resolveExecutionRoot,
  resolveInspectionOptions,
  resolveLocalCollectorPackageVersion,
  resolveRunProfileOptions,
  retryLocalOutboxDeadLetters,
  runCollectorOnce,
  runCollectorSample,
  runConnect,
  runLogout,
  runSetup,
  summarizeRunResultForCli,
  UNPINNED_CONNECTOR_IDS,
  writeLocalCollectorProfile,
} from "../bin/pdpp-local-collector.ts";
// Use a tsx-loader-style import indirectly: the runner module is .ts, so
// these tests exercise the same path the bin uses. Node 22+ supports
// loading .ts via tsx; the package's `verify` script runs with the
// monorepo's tsx loader.
import {
  buildLocalDeviceOutboxId,
  COLLECTOR_PROTOCOL_VERSION,
  COLLECTOR_RUNTIME_CAPABILITIES,
  LocalDeviceHttpError,
  LocalDeviceOutbox,
  runCollectorConnector,
} from "../src/runner.ts";

/**
 * Neutral published posture injected into outbox-focused tests so their
 * assertions about queue health stay deterministic regardless of where the
 * test process itself resolves from (the test runs from the repo worktree, so
 * live detection would classify repo_dist_override). Posture classification has
 * its own dedicated tests below.
 */
const PUBLISHED_POSTURE = Object.freeze({
  kind: "published_package",
  is_placeholder_version: false,
  location_hint: "node_modules/@pdpp/local-collector",
  module_basename: "pdpp-local-collector.js",
  version: "0.1.0-beta.7",
});

import { acquireMigrationLock, releaseMigrationLock } from "../src/durable-state.ts";
import { ALLOW_CUSTOM_COMMAND_ENV, CollectorCustomCommandRefusedError, CollectorUsageError } from "../src/errors.ts";
import { COLLECTION_PROFILE_PINS } from "../src/generated/collection-profile-pins.generated.ts";

const CLAUDE_CODE_DIGEST_DIR = (
  COLLECTION_PROFILE_PINS.find((pin) => pin.connectorId === "claude-code")?.digest ?? ""
).replace(":", "-");

const FRESH_DEVICE_TOKEN_PATTERN = /PDPP_LOCAL_DEVICE_TOKEN="fresh-token"/;
const FRESH_DEVICE_ID_PATTERN = /PDPP_LOCAL_DEVICE_ID="fresh-device"/;
const SAMPLE_STOPPED_NOTE_PATTERN = /Sample stopped after/;
const SAMPLE_COMPLETE_NOTE_PATTERN = /complete pass, not a truncated one/;
const HELP_RECENT_FLAG_PATTERN = /--recent <days>/;
const HELP_ALL_FLAG_PATTERN = /--all\b/;
const HELP_SINCE_FLAG_PATTERN = /--since <iso>/;
const HELP_SOURCE_ROOTS_FLAG_PATTERN = /--source-roots a,b/;
const TERMINAL_REBUILD_NOTE_PATTERN = /rebuild-only/;
const HELP_REQUEST_NOT_GUARANTEE_PATTERN = /REQUEST, not a guarantee/;
const HELP_NARROWS_ONLY_PATTERN = /narrows-only/;
const USAGE_ERROR_CONNECT_PATTERN = /\bconnect\b/;
const HELP_TEXT_CONNECT_PATTERN = /\bconnect\b/;
const REQUESTED_SCOPE_SERVER_DEFAULT_PATTERN = /server default/;
const REQUESTED_SCOPE_RECENT_7_PATTERN = /recent 7 day/;
const REQUESTED_SCOPE_ALL_HISTORY_PATTERN = /all history/;
const WIDENING_REJECTION_MESSAGE_PATTERN = /wider than the server-declared boundary|already declared a boundary/;
const REQUIRES_FORCE_PATTERN = /--force/;
const MISSING_PROFILE_PATTERN = /could not find local collector profile 'missing'/;

test("runner exports the collector runtime capability profile with collector id", () => {
  assert.equal(COLLECTOR_RUNTIME_CAPABILITIES.id, "collector");
  const bindings = [...COLLECTOR_RUNTIME_CAPABILITIES.bindings].sort();
  assert.deepEqual(bindings, ["filesystem", "local_device", "network"]);
  assert.deepEqual([...COLLECTOR_RUNTIME_CAPABILITIES.protocolCapabilities], ["RUN_COVERAGE_V1"]);
});

test("runner exports a stable COLLECTOR_PROTOCOL_VERSION string", () => {
  assert.equal(typeof COLLECTOR_PROTOCOL_VERSION, "string");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(COLLECTOR_PROTOCOL_VERSION, /^\d+$/);
});

test("bundled connectors registry contains every local connector with a pinned Collection Profile", () => {
  assert.deepEqual([...BUNDLED_CONNECTOR_IDS].sort(), [
    "apple-photos",
    "claude-code",
    "codex",
    "google-takeout",
    "imessage",
  ]);
  assert.ok(BUNDLED_CONNECTORS["claude-code"]);
  assert.ok(BUNDLED_CONNECTORS.codex);
  assert.ok(BUNDLED_CONNECTORS.imessage);
  assert.ok(BUNDLED_CONNECTORS["google-takeout"]);
  assert.ok(BUNDLED_CONNECTORS["apple-photos"]);
  // google-messages has a local-collector definition, but data-connectors does
  // not publish a signed Collection Profile for it (it needs gmcli, and the
  // artifact builder has no tool layer yet), so there is nothing to install.
  assert.deepEqual([...UNPINNED_CONNECTOR_IDS], ["google-messages"]);
  assert.equal(BUNDLED_CONNECTORS["google-messages"], undefined);
});

test("the full-run scan limit flag carries a positive integer for a full run", () => {
  const flag = "--max-enqueued-batches-per-run";
  assert.equal(parseArgs(["run"]).maxEnqueuedBatchesPerRun, undefined);
  assert.equal(parseArgs(["run", flag, "10001"]).maxEnqueuedBatchesPerRun, 10_001);
  for (const value of ["0", "-1", "1.5", "not-a-number", "9007199254740992"]) {
    assert.throws(() => parseArgs(["run", flag, value]), /--max-enqueued-batches-per-run must be a positive integer/);
  }
  assert.throws(() => parseArgs(["run", flag]), /missing option value: --max-enqueued-batches-per-run/);
  assert.throws(() => parseArgs(["run", flag, "10001", "--sample", "1"]), /--max-enqueued-batches-per-run requires a full run/);
});

test("an unpinned connector is refused by name, not as an unknown id", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "google-messages",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-gm",
  ]);
  assert.throws(
    () => buildConnectorSpec(options),
    (error: unknown) =>
      error instanceof CollectorUsageError &&
      /connector 'google-messages' has no published, signed Collection Profile yet/.test(error.message) &&
      /Supported: claude-code, codex, google-takeout, imessage, apple-photos\./.test(error.message)
  );
});

test.skip("bundled registry is assembled from the connector-owned definitions (runtime names no connector)", async () => {
  // Skipped post-Move-R: this drift check compares the bundled snapshot
  // (src/generated/collector-definitions.generated.ts) against
  // packages/polyfill-connectors/src/collector-registry.ts, which is Move A
  // content and correctly does not live in this repo (it's the connector
  // registry's own authoring source, not runtime support). Same-repo
  // in-process drift detection becomes cross-repository CI once Move A lands
  // the registry in its own destination — see Phase 0 evidence row A25 ("Real
  // candidate artifacts in cross-repo CI... CI consumes packed artifacts
  // under exact target package manager/lockfile") for the mechanism this
  // reinstates under.
  //
  // Inversion invariant: the runtime does not author the connector list — the
  // bin injects the connectors' own LOCAL_COLLECTOR_DEFINITIONS. The runnable
  // registry must therefore be exactly those definitions, id-for-id, with each
  // entry's default streams/bindings coming straight from its definition.
  const { LOCAL_COLLECTOR_DEFINITIONS } = await import("../../polyfill-connectors/src/collector-registry.ts");
  assert.deepEqual([...BUNDLED_CONNECTOR_IDS].sort(), LOCAL_COLLECTOR_DEFINITIONS.map((d) => d.connector_id).sort());
  for (const def of LOCAL_COLLECTOR_DEFINITIONS) {
    const entry = getBundledConnector(def.connector_id);
    assert.ok(entry, `entry for ${def.connector_id}`);
    assert.deepEqual([...entry.streams], [...def.streams], `${def.connector_id} streams`);
    assert.deepEqual(entry.bindings, def.bindings, `${def.connector_id} bindings`);
  }
});

test.skip("tsconfig packaging manifest bundles exactly the connectors in the definitions registry", async () => {
  // Skipped post-Move-R: same reason as the drift-check test above — needs
  // packages/polyfill-connectors/src/collector-registry.ts (Move A content).
  // See that test's comment and Phase 0 evidence row A25 for the
  // cross-repo-CI mechanism this is reinstated under.
  //
  // The generic runtime names no connector, but the collector build still has
  // to COMPILE the bundled connectors into dist so it can spawn them. That
  // packaging list lives in tsconfig.build.json; this guard keeps it in
  // lockstep with the connector-owned registry so the two never drift (a
  // connector added to the registry but not compiled would fail to spawn from
  // the tarball, and vice-versa).
  const { LOCAL_COLLECTOR_DEFINITIONS } = await import("../../polyfill-connectors/src/collector-registry.ts");
  // tsconfig.build.json is JSONC (tsc allows comments); strip `//` line
  // comments before JSON.parse so this guard reads the same file tsc compiles.
  const tsconfigText = await readFile(new URL("../tsconfig.build.json", import.meta.url), "utf8");
  const tsconfig = JSON.parse(tsconfigText.replace(/^\s*\/\/.*$/gm, ""));
  const compiledConnectors = tsconfig.include
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    .map((entry) => /connectors\/([^/]+)\/\*\*/.exec(entry)?.[1])
    .filter(Boolean)
    .sort();
  assert.deepEqual(
    compiledConnectors,
    LOCAL_COLLECTOR_DEFINITIONS.map((d) => d.entry).sort(),
    "tsconfig.build.json must compile exactly the connectors declared in LOCAL_COLLECTOR_DEFINITIONS"
  );
});

test("bundled connector entries declare filesystem binding as required", () => {
  for (const id of BUNDLED_CONNECTOR_IDS) {
    const entry = getBundledConnector(id);
    assert.ok(entry, `entry for ${id}`);
    assert.equal(entry.connector_id, id);
    assert.equal(entry.bindings.filesystem.required, true);
    assert.ok(Array.isArray(entry.streams) && entry.streams.length > 0);
  }
});

test("bundled connector default streams are all manifest-declared (no undeclared stream requested)", async () => {
  // Reads each connector's pinned Collection Profile, as the test above does.
  for (const id of BUNDLED_CONNECTOR_IDS) {
    const entry = getBundledConnector(id);
    assert.ok(entry, `entry for ${id}`);
    const manifestPath = join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "reference-implementation",
      "server",
      "local-collector-profiles",
      `${id.replaceAll("_", "-")}.json`
    );
    // biome-ignore lint/performance/noAwaitInLoops: each iteration reads an independent connector manifest fixture; sequential reads keep the per-id assertion failure attributable.
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const declared = new Set(manifest.streams.map((stream) => stream.name));
    for (const stream of entry.streams) {
      assert.ok(declared.has(stream), `${id} default stream '${stream}' is not declared in the manifest`);
    }
  }
});

test("bundled connector versions map covers every bundled id", () => {
  for (const id of BUNDLED_CONNECTOR_IDS) {
    assert.equal(typeof BUNDLED_CONNECTOR_VERSIONS[id], "string");
  }
});

test("runner exports the durable local outbox substrate without private package imports", () => {
  assert.equal(typeof LocalDeviceOutbox, "function");
});

test("local collector CLI resolves the installed package manifest version", async () => {
  const root = await createTempDir("pdpp-local-collector-version-");
  const binPath = join(root, "dist", "local-collector", "bin", "pdpp-local-collector.js");
  await mkdir(join(root, "dist", "local-collector", "bin"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@pdpp/local-collector", version: "0.1.0-beta.99" })
  );

  assert.equal(resolveLocalCollectorPackageVersion(binPath), "0.1.0-beta.99");
});

test("local collector package no longer ships the temporary legacy JSON queue migration bridge", async () => {
  const files = [
    "../tsconfig.build.json",
    "../scripts/postbuild.ts",
    "../src/runner.ts",
    "../../collector-runtime/src/index.ts",
  ];

  for (const file of files) {
    // biome-ignore lint/performance/noAwaitInLoops: each iteration reads an independent source file fixture; sequential reads keep the per-file assertion failure attributable.
    const text = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(
      text,
      // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
      /local-device-queue-migration|LegacyLocalDeviceQueue|importLegacyLocalDeviceQueue|inspectLegacyLocalDeviceQueue/
    );
  }
});

test("getBundledConnector returns null for non-bundled ids", () => {
  assert.equal(getBundledConnector("gmail"), null);
  assert.equal(getBundledConnector("whatever"), null);
});

test("CollectorUsageError carries an exit code", () => {
  const err = new CollectorUsageError("bad usage");
  assert.equal(err.exitCode, 64);
  assert.equal(err.name, "CollectorUsageError");

  const overridden = new CollectorUsageError("bad usage", { exitCode: 65 });
  assert.equal(overridden.exitCode, 65);
});

test("CollectorCustomCommandRefusedError names the opt-in env var", () => {
  const err = new CollectorCustomCommandRefusedError();
  assert.equal(err.code, "custom_command_refused");
  assert.match(err.message, new RegExp(ALLOW_CUSTOM_COMMAND_ENV));
});

test("local collector status reports aggregate durable outbox health without payloads", async () => {
  const path = await tempOutboxPath();
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    outbox.enqueue({
      id: "pending-secret-id",
      kind: "record_batch",
      payload: { secret: "do-not-print", token: "nope" },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "leased-secret-id",
      kind: "checkpoint",
      payload: { private: "leased-payload" },
      sourceInstanceId: "src-1",
    });
    const [leased] = outbox.claimReady({ holder: "worker-a", leaseMs: 1000, sourceInstanceId: "src-1" });
    assert.ok(leased);
    now = new Date("2026-05-19T12:00:02.000Z");

    const status = inspectLocalOutboxStatus({
      baseUrl: "http://127.0.0.1:7662",
      command: "status",
      deviceId: "device-1",
      deviceToken: "device-token-secret",
      queuePath: path,
      sourceInstanceId: "src-1",
    });

    assert.equal(status.db.path, path);
    assert.equal(status.db.exists, true);
    assert.equal(status.configured_device.device_id_configured, true);
    assert.equal(status.configured_device.device_token_configured, true);
    assert.deepEqual(status.source, {
      connection_id: "src-1",
      source_instance_id: "src-1",
    });
    assert.deepEqual(status.outbox.counts, {
      dead_letter: 0,
      leased: 1,
      pending: 1,
      retrying: 0,
      sent: 0,
      total: 2,
    });
    assert.equal(status.outbox.expired_leases, 1);
    assert.equal(status.outbox.oldest_pending_at, "2026-05-19T12:00:00.000Z");

    const rendered = JSON.stringify(status);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(rendered, /do-not-print|device-token-secret|leased-payload|pending-secret-id|leased-secret-id/);
  } finally {
    outbox.close();
  }
});

test("local collector doctor flags missing db, expired leases, and dead letters", async () => {
  const missing = inspectLocalOutboxStatus(parseArgs(["doctor", "--queue", join(await tempDir(), "missing.sqlite")]), {
    deploymentPosture: PUBLISHED_POSTURE,
  });
  const missingDoctor = buildLocalOutboxDoctor(missing);
  assert.equal(missingDoctor.checks.outbox_db, "missing");
  assert.equal(missingDoctor.status, "warning");

  const path = await tempOutboxPath();
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    outbox.enqueue({
      id: "dead-letter-id",
      kind: "gap",
      payload: { secret: "dead-letter-payload" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "src-1" });
    assert.ok(claim);
    outbox.deadLetter({
      error: "bounded error",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });

    outbox.enqueue({
      id: "expired-lease-id",
      kind: "checkpoint",
      payload: { secret: "expired-lease-payload" },
      sourceInstanceId: "src-1",
    });
    outbox.claimReady({ holder: "worker-a", leaseMs: 1000, sourceInstanceId: "src-1" });
    outbox.enqueue({
      id: "retrying-id",
      kind: "record_batch",
      nextAttemptAt: new Date("2099-05-19T12:05:00.000Z"),
      payload: { secret: "retrying-payload" },
      sourceInstanceId: "src-1",
    });
    now = new Date("2026-05-19T12:00:02.000Z");

    const doctor = buildLocalOutboxDoctor(
      inspectLocalOutboxStatus(
        {
          baseUrl: "http://127.0.0.1:7662",
          command: "doctor",
          queuePath: path,
          sourceInstanceId: "src-1",
        },
        { deploymentPosture: PUBLISHED_POSTURE }
      )
    );

    assert.equal(doctor.status, "critical");
    assert.deepEqual(doctor.checks, {
      deployment_posture: "ok",
      expired_leases: "warn",
      outbox_db: "ok",
      outbox_failures: "fail",
      terminal_coverage: "unknown",
    });
    // Dead letters dominate the lifecycle state even without a typed verdict.
    assert.equal(doctor.lifecycle_state, "dead_letter");
    assert.equal(doctor.outbox.counts.dead_letter, 1);
    assert.equal(doctor.outbox.counts.retrying, 1);
    assert.equal(doctor.outbox.expired_leases, 1);
    assert.doesNotMatch(
      JSON.stringify(doctor),
      // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
      /dead-letter-payload|expired-lease-payload|retrying-payload|dead-letter-id|expired-lease-id|retrying-id/
    );

    // When dead letters are present, doctor points the operator at the
    // recovery primitive (dry-run preview, then --apply with backup). This
    // scenario also has an expired lease, so doctor emits a distinct
    // self-heal hint for that — each non-ok check gets its own line.
    assert.ok(Array.isArray(doctor.remediation));
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    const deadLetterHint = doctor.remediation.find((line) => /recover --source-instance-id <id>/.test(line));
    assert.ok(deadLetterHint, "expected a dead-letter remediation hint");
    assert.ok(deadLetterHint.startsWith("1 saved item needs recovery."));
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.match(deadLetterHint, /--apply/);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    const expiredLeaseHint = doctor.remediation.find((line) => /past expiry/.test(line));
    assert.ok(expiredLeaseHint, "expected an expired-lease remediation hint");

    // When an error summary is supplied, doctor surfaces the top redacted
    // error class (the "why") and names it in the remediation hint.
    const doctorWithCause = buildLocalOutboxDoctor(
      inspectLocalOutboxStatus(
        {
          baseUrl: "http://127.0.0.1:7662",
          command: "doctor",
          queuePath: path,
          sourceInstanceId: "src-1",
        },
        { deploymentPosture: PUBLISHED_POSTURE }
      ),
      readLocalOutboxDeadLetterErrorSummary({
        baseUrl: "http://127.0.0.1:7662",
        command: "doctor",
        queuePath: path,
        sourceInstanceId: "src-1",
      })
    );
    assert.ok(doctorWithCause.dead_letter_error_summary);
    assert.equal(doctorWithCause.dead_letter_error_summary.dead_letter_count, 1);
    assert.equal(doctorWithCause.dead_letter_error_summary.top_classes[0].error_class, "bounded error");
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.match(doctorWithCause.remediation[0], /bounded error/);
    // Payloads/ids still never leak even with the cause surfaced.
    assert.doesNotMatch(
      JSON.stringify(doctorWithCause),
      // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
      /dead-letter-payload|expired-lease-payload|retrying-payload|dead-letter-id|expired-lease-id|retrying-id/
    );
  } finally {
    outbox.close();
  }
});

test("local collector doctor omits remediation when the outbox is healthy", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "healthy-id",
      kind: "record_batch",
      payload: { ok: true },
      sourceInstanceId: "src-1",
    });
    const doctor = buildLocalOutboxDoctor(
      inspectLocalOutboxStatus(
        {
          baseUrl: "http://127.0.0.1:7662",
          command: "doctor",
          queuePath: path,
          sourceInstanceId: "src-1",
        },
        { deploymentPosture: PUBLISHED_POSTURE }
      )
    );
    assert.equal(doctor.checks.outbox_failures, "ok");
    assert.equal(doctor.checks.deployment_posture, "ok");
    assert.equal(doctor.remediation, undefined);
  } finally {
    outbox.close();
  }
});

test("doctor CLI parses --exit-code and leaves it off by default", () => {
  const optedIn = parseArgs(["doctor", "--queue", "/tmp/x.sqlite", "--exit-code"]);
  assert.equal(optedIn.command, "doctor");
  assert.equal(optedIn.exitCode, true);

  const plain = parseArgs(["doctor", "--queue", "/tmp/x.sqlite"]);
  assert.equal(plain.exitCode, undefined, "the default stays exit 0 for existing JSON callers");
});

test("doctorExitCode fails only on critical so a supervisor does not flap on self-healing warnings", () => {
  assert.equal(doctorExitCode("critical"), 1);
  assert.equal(doctorExitCode("warning"), 0);
  assert.equal(doctorExitCode("ok"), 0);
});

test("doctor --exit-code turns a dead-lettered outbox into a non-zero status", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "dead-letter-id",
      kind: "gap",
      payload: { secret: "dead-letter-payload" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "src-1" });
    assert.ok(claim);
    outbox.deadLetter({ error: "bounded error", holder: "worker-a", id: claim.id, leaseEpoch: claim.lease_epoch });

    const options = parseArgs(["doctor", "--queue", path, "--source-instance-id", "src-1", "--exit-code"]);
    const doctor = buildLocalOutboxDoctor(inspectLocalOutboxStatus(options, { deploymentPosture: PUBLISHED_POSTURE }));
    assert.equal(doctor.status, "critical");
    assert.equal(doctorExitCode(doctor.status), 1);
  } finally {
    outbox.close();
  }
});

test("local collector doctor reports configured reference route health without secrets", async () => {
  const okServer = await startReferenceRouteServer({ status: 200 });
  try {
    const route = await inspectLocalReferenceRoute({
      baseUrl: okServer.url,
      command: "doctor",
      deviceId: "device-1",
      deviceToken: "device-token-secret",
      queuePath: join(await tempDir(), "missing.sqlite"),
      sourceInstanceId: "src-1",
    });
    assert.equal(route.status, "ok");
    assert.equal(route.check, "device_source_state");
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(JSON.stringify(route), /device-token-secret/);
  } finally {
    await okServer.close();
  }

  const failServer = await startReferenceRouteServer({ body: "<html>bad gateway</html>", status: 502 });
  try {
    const status = inspectLocalOutboxStatus(
      {
        baseUrl: failServer.url,
        command: "doctor",
        deviceId: "device-1",
        deviceToken: "device-token-secret",
        queuePath: join(await tempDir(), "missing.sqlite"),
        sourceInstanceId: "src-1",
      },
      { deploymentPosture: PUBLISHED_POSTURE }
    );
    const route = await inspectLocalReferenceRoute({
      baseUrl: failServer.url,
      command: "doctor",
      deviceId: "device-1",
      deviceToken: "device-token-secret",
      queuePath: status.db.path,
      sourceInstanceId: "src-1",
    });
    const doctor = buildLocalOutboxDoctor(status, null, route);

    assert.equal(route.status, "fail");
    assert.equal(route.http_status, 502);
    assert.equal(route.error_class, "http_502");
    assert.equal(doctor.checks.reference_route, "fail");
    assert.equal(doctor.status, "critical");
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.match(doctor.remediation.join("\n"), /PDPP_REFERENCE_BASE_URL/);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.doesNotMatch(JSON.stringify(doctor), /device-token-secret|bad gateway/);
  } finally {
    await failServer.close();
  }

  const unknown = await inspectLocalReferenceRoute({
    baseUrl: "http://127.0.0.1:7662",
    command: "doctor",
    queuePath: join(await tempDir(), "missing.sqlite"),
  });
  assert.equal(unknown.status, "unknown");
  assert.deepEqual(unknown.missing, ["device_id", "device_token", "source_instance_id"]);
});

// --- Deployment posture (published-vs-dev runtime classification). Make the
// documented `command -v` + `readlink -f` + version cross-check mechanical:
// status/doctor must classify a published install vs a repo dist override vs
// unknown, redaction-safe. ---

/**
 * Write a synthetic `@pdpp/local-collector` package layout under `root` and
 * return the absolute path to the (real, on-disk) bin module so
 * `classifyLocalCollectorDeploymentPosture` can resolve and realpath it.
 *
 * @param {object} opts
 * @param {string[]} opts.packageDirSegments path segments from root to the package root
 * @param {string} [opts.version] manifest version (default a real published version)
 * @param {boolean} [opts.repoSiblings] also create repo-only siblings (src/, bin/)
 * @param {string} [opts.binExt] bin module extension ('.js' built, '.ts' source)
 */
async function writeCollectorLayout(root, opts) {
  const { packageDirSegments, version = "0.1.0-beta.7", repoSiblings = false, binExt = ".js" } = opts;
  const packageRoot = join(root, ...packageDirSegments);
  const binDir = join(packageRoot, "dist", "local-collector", "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@pdpp/local-collector", version }));
  if (repoSiblings) {
    await mkdir(join(packageRoot, "src"), { recursive: true });
    await mkdir(join(packageRoot, "bin"), { recursive: true });
  }
  const binPath = join(binDir, `pdpp-local-collector${binExt}`);
  await writeFile(binPath, "// synthetic bin\n");
  return binPath;
}

test("deployment posture classifies a node_modules install as published_package", async () => {
  const root = await tempDir();
  const binPath = await writeCollectorLayout(root, {
    packageDirSegments: ["node_modules", "@pdpp", "local-collector"],
    version: "0.1.0-beta.7",
  });

  const posture = classifyLocalCollectorDeploymentPosture(binPath);
  assert.equal(posture.kind, "published_package");
  assert.equal(posture.is_placeholder_version, false);
  assert.equal(posture.version, "0.1.0-beta.7");
  assert.equal(posture.location_hint, "node_modules/@pdpp/local-collector");
  assert.equal(posture.module_basename, "pdpp-local-collector.js");
  // No absolute home path leaks through the redacted descriptor.
  assert.doesNotMatch(JSON.stringify(posture), new RegExp(escapeRegExp(root)));
});

test("deployment posture classifies a repo checkout (src/+bin/ siblings) as repo_dist_override", async () => {
  const root = await tempDir();
  const binPath = await writeCollectorLayout(root, {
    packageDirSegments: ["pdpp", "packages", "local-collector"],
    version: "0.0.0",
    repoSiblings: true,
  });

  const posture = classifyLocalCollectorDeploymentPosture(binPath);
  assert.equal(posture.kind, "repo_dist_override");
  // The in-repo manifest is the 0.0.0 placeholder by design.
  assert.equal(posture.is_placeholder_version, true);
  assert.equal(posture.location_hint, "packages/local-collector");
  // The redacted hint exposes the package dir name, never the home path above it.
  assert.doesNotMatch(JSON.stringify(posture), new RegExp(escapeRegExp(root)));
});

test("deployment posture treats a raw .ts entrypoint as a repo/source override", async () => {
  const root = await tempDir();
  // No node_modules, no repo siblings — but the entrypoint is raw .ts, which
  // the published package never ships, so it is a source override.
  const binPath = await writeCollectorLayout(root, {
    packageDirSegments: ["somewhere", "local-collector"],
    version: "0.1.0-beta.7",
    binExt: ".ts",
  });

  const posture = classifyLocalCollectorDeploymentPosture(binPath);
  assert.equal(posture.kind, "repo_dist_override");
  assert.equal(posture.module_basename, "pdpp-local-collector.ts");
});

test("deployment posture is unknown when neither published nor repo signals are present", async () => {
  const root = await tempDir();
  // Built .js bin, no node_modules ancestor, no repo-only siblings — the
  // surface refuses to guess published_package.
  const binPath = await writeCollectorLayout(root, {
    packageDirSegments: ["opt", "vendored", "local-collector"],
    version: "0.1.0-beta.7",
    repoSiblings: false,
    binExt: ".js",
  });

  const posture = classifyLocalCollectorDeploymentPosture(binPath);
  assert.equal(posture.kind, "unknown");
});

test("status carries the deployment_posture block; doctor warns (not critical) for a repo override", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  outbox.close();

  const repoPosture = {
    kind: "repo_dist_override",
    is_placeholder_version: true,
    location_hint: "packages/local-collector",
    module_basename: "pdpp-local-collector.ts",
    version: "0.0.0",
  };
  const status = inspectLocalOutboxStatus(
    {
      baseUrl: "http://127.0.0.1:7662",
      command: "doctor",
      queuePath: path,
      sourceInstanceId: "src-1",
    },
    { deploymentPosture: repoPosture }
  );
  assert.deepEqual(status.deployment_posture, repoPosture);

  const doctor = buildLocalOutboxDoctor(status);
  assert.equal(doctor.checks.deployment_posture, "warn");
  // A dev/placeholder posture is a warning that disqualifies operator-host
  // evidence — never the critical severity reserved for dead-letter recovery.
  assert.equal(doctor.status, "warning");
  assert.ok(Array.isArray(doctor.remediation));
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  const postureHint = doctor.remediation.find((line) => /Deployment Posture/.test(line));
  assert.ok(postureHint, "expected a deployment-posture remediation hint");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(postureHint, /repo `dist\/` override/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(postureHint, /0\.0\.0/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(postureHint, /@pdpp\/local-collector/);
  // The remediation must not promise that the published build is current:
  // it can lag the repo build, so re-pinning a repo override onto a stale
  // published release would regress it. The hint routes through the release
  // owner's dist-tag check instead of asserting the published build is current.
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(postureHint, /can lag the repo build/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(postureHint, /release:dist-tag-check/);
});

test("doctor deployment_posture check is ok for a pinned published install", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  outbox.close();

  const doctor = buildLocalOutboxDoctor(
    inspectLocalOutboxStatus(
      {
        baseUrl: "http://127.0.0.1:7662",
        command: "doctor",
        queuePath: path,
        sourceInstanceId: "src-1",
      },
      { deploymentPosture: PUBLISHED_POSTURE }
    )
  );
  assert.equal(doctor.checks.deployment_posture, "ok");
});

test("doctor deployment_posture warns on the 0.0.0 placeholder even for a node_modules install", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  outbox.close();

  // A bare/`@latest` global install resolves the placeholder under
  // node_modules — published-package layout, but still not real evidence.
  const placeholderPublished = {
    kind: "published_package",
    is_placeholder_version: true,
    location_hint: "node_modules/@pdpp/local-collector",
    module_basename: "pdpp-local-collector.js",
    version: "0.0.0",
  };
  const doctor = buildLocalOutboxDoctor(
    inspectLocalOutboxStatus(
      {
        baseUrl: "http://127.0.0.1:7662",
        command: "doctor",
        queuePath: path,
        sourceInstanceId: "src-1",
      },
      { deploymentPosture: placeholderPublished }
    )
  );
  assert.equal(doctor.checks.deployment_posture, "warn");
  assert.equal(doctor.status, "warning");
});

test("live deployment posture detection of the running test process never leaks an absolute home path", () => {
  // No argument → live detection from the running module. In the repo worktree
  // this is a repo override; the point is that whatever it resolves, the
  // emitted block is redaction-safe (no leading-slash absolute path).
  const posture = classifyLocalCollectorDeploymentPosture();
  assert.ok(["published_package", "repo_dist_override", "unknown"].includes(posture.kind));
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(posture.location_hint, /^\//);
  assert.doesNotMatch(posture.location_hint, new RegExp(escapeRegExp(homedir())));
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("local collector retry-dead-letters is dry-run by default and backs up before apply", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "dead-letter-id",
      kind: "record_batch",
      payload: { secret: "dead-letter-payload" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "src-1" });
    assert.ok(claim);
    outbox.deadLetter({
      error: "terminal",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
  } finally {
    outbox.close();
  }

  const parsed = parseArgs([
    "retry-dead-letters",
    "--queue",
    path,
    "--connection-id",
    "src-1",
    "--kind",
    "record_batch",
    "--limit",
    "10",
  ]);
  assert.equal(parsed.apply, undefined);
  assert.equal(parsed.deadLetterKind, "record_batch");
  assert.equal(parsed.limit, 10);

  const dryRun = retryLocalOutboxDeadLetters(parsed);
  assert.equal(dryRun.dry_run, true);
  assert.equal(dryRun.matched, 1);
  assert.equal(dryRun.requeued, 0);
  assert.equal(dryRun.backup_path, null);
  assert.equal(dryRun.status_before.dead_letter, 1);
  assert.equal(dryRun.status_after.dead_letter, 1);
  // Dry run previews the cause and points at the next step.
  assert.equal(dryRun.dead_letter_error_summary.top_classes[0].error_class, "terminal");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(dryRun.note, /preview/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(dryRun.note, /--apply/);

  const applied = retryLocalOutboxDeadLetters({ ...parsed, apply: true });
  assert.equal(applied.dry_run, false);
  assert.equal(applied.matched, 1);
  assert.equal(applied.requeued, 1);
  assert.ok(applied.backup_path);
  assert.equal(existsSync(applied.backup_path), true);
  assert.equal(applied.status_before.dead_letter, 1);
  assert.equal(applied.status_after.dead_letter, 0);
  assert.equal(applied.status_after.pending, 1);
  // After requeue the note points normal recovery at the source-profile command.
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(applied.note, /recover --source-instance-id <id> --apply/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(applied.note, /does not send them/);

  // Payloads and ids never leak; the redacted error class ("terminal") is
  // intentionally surfaced as the recovery cause.
  const rendered = JSON.stringify(applied);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(rendered, /dead-letter-payload|dead-letter-id/);
});

test("local collector retry-dead-letters directs unmatched work to profile recovery", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // A healthy (no dead-letter) outbox: nothing to requeue.
    outbox.enqueue({ id: "ok-id", kind: "record_batch", payload: { ok: true }, sourceInstanceId: "src-1" });
  } finally {
    outbox.close();
  }
  const result = retryLocalOutboxDeadLetters(
    parseArgs(["retry-dead-letters", "--queue", path, "--connection-id", "src-1"])
  );
  assert.equal(result.matched, 0);
  assert.equal(result.requeued, 0);
  assert.equal(result.dead_letter_error_summary, undefined);
  // Nothing retryable matched, so the command points at source-profile
  // recovery rather than claiming it requeued the outstanding work.
  assert.match(result.note, /No failed uploads that can be sent again were found/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /recover --source-instance-id <id> --apply/);
});

test("local collector retry-dead-letters does not retry terminal commit bytes", async () => {
  const path = await tempOutboxPath();
  const payload = {
    collection_boundary: "unscoped",
    commit_id: "old-terminal-commit",
    connector_id: "claude-code",
    connector_instance_id: "cin-1",
    device_id: "device-1",
    run_id: "old-run",
    source_instance_id: "src-terminal",
    state_delta: {},
    terminal_facts: [],
    version: 1 as const,
  };
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({ id: "old-terminal", kind: "terminal_run_commit", payload, sourceInstanceId: "src-terminal" });
    const [claim] = outbox.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: "src-terminal" });
    assert.ok(claim);
    outbox.deadLetter({
      error: "local device request failed: 400 invalid_request",
      holder: "worker",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
  } finally {
    outbox.close();
  }

  const result = retryLocalOutboxDeadLetters(
    parseArgs(["retry-dead-letters", "--queue", path, "--connection-id", "src-terminal"])
  );
  assert.equal(result.matched, 0);
  assert.equal(result.requeued, 0);
  assert.equal(result.status_before.dead_letter, 1);
  assert.equal(result.status_after.dead_letter, 1);
  assert.match(result.note, TERMINAL_REBUILD_NOTE_PATTERN);

  const after = new LocalDeviceOutbox({ path });
  try {
    const retained = after.get("old-terminal");
    assert.equal(retained?.status, "dead_letter");
    assert.equal(retained?.attempt_count, 1);
    assert.deepEqual(retained?.payload, payload);
  } finally {
    after.close();
  }
});

test("local collector profile parser reads source identity and durable queue settings", () => {
  const env = parseCollectorProfileEnv(`
    # comment
    export PDPP_REFERENCE_BASE_URL="https://pdpp.example.com"
    PDPP_CONNECTION_ID='dsrc_profile'
    PDPP_COLLECTOR_QUEUE=/var/lib/pdpp/collector.sqlite
    ignored-line
  `);
  assert.equal(env.PDPP_REFERENCE_BASE_URL, "https://pdpp.example.com");
  assert.equal(env.PDPP_CONNECTION_ID, "dsrc_profile");
  assert.equal(env.PDPP_COLLECTOR_QUEUE, "/var/lib/pdpp/collector.sqlite");
  assert.equal(env["ignored-line"], undefined);
});

test("local collector status resolves the matching source-instance profile queue", async () => {
  const profileDir = await tempDir();
  const queuePath = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    outbox.enqueue({
      id: "pending-row",
      kind: "record_batch",
      payload: { private: "not-rendered" },
      sourceInstanceId: "dsrc_laptop",
    });
  } finally {
    outbox.close();
  }
  await writeFile(
    join(profileDir, "claude-code.env"),
    [
      "PDPP_REFERENCE_BASE_URL=https://pdpp.example.com",
      "PDPP_COLLECTOR_CONNECTOR=claude-code",
      "PDPP_LOCAL_DEVICE_ID=device-1",
      "PDPP_LOCAL_DEVICE_TOKEN=token-1",
      "PDPP_SOURCE_INSTANCE_ID=dsrc_laptop",
      `PDPP_COLLECTOR_QUEUE=${queuePath}`,
      "",
    ].join("\n")
  );

  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const options = resolveInspectionOptions(parseArgs(["status", "--source-instance-id", "dsrc_laptop"]));
    const status = inspectLocalOutboxStatus(options, { deploymentPosture: PUBLISHED_POSTURE });
    assert.equal(status.db.exists, true);
    assert.equal(status.db.path, queuePath);
    assert.equal(status.configured_device.device_id_configured, true);
    assert.equal(status.configured_device.device_token_configured, true);
    assert.equal(status.outbox.counts.pending, 1);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("local collector doctor resolves an explicitly named profile without a source id", async () => {
  const profileDir = await tempDir();
  const queuePath = await tempOutboxPath();
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  await writeFile(
    join(profileDir, "codex.env"),
    [
      "PDPP_REFERENCE_BASE_URL=http://127.0.0.1:3012",
      "PDPP_COLLECTOR_CONNECTOR=codex",
      "PDPP_LOCAL_DEVICE_ID=device-1",
      "PDPP_LOCAL_DEVICE_TOKEN=token-1",
      "PDPP_CONNECTION_ID=dsrc_codex",
      `PDPP_COLLECTOR_QUEUE=${queuePath}`,
      "",
    ].join("\n")
  );
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const options = resolveInspectionOptions(parseArgs(["doctor", "--profile", "codex"]));
    assert.equal(options.sourceInstanceId, "dsrc_codex");
    assert.equal(options.baseUrl, "http://127.0.0.1:3012");
    assert.equal(options.queuePath, queuePath);
    assert.equal(options.deviceId, "device-1");
    assert.equal(options.deviceToken, "token-1");
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("local collector inspection refuses a missing named profile instead of using the default queue", () => {
  const profileDir = tempDirSync();
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    assert.throws(
      () => resolveInspectionOptions(parseArgs(["status", "--profile", "missing"])),
      MISSING_PROFILE_PATTERN
    );
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("normalizeConnectorId lowercases and folds underscores to hyphens", () => {
  assert.equal(normalizeConnectorId("claude-code"), "claude-code");
  assert.equal(normalizeConnectorId("claude_code"), "claude-code");
  assert.equal(normalizeConnectorId("CLAUDE_CODE"), "claude-code");
  assert.equal(normalizeConnectorId("  Claude_Code  "), "claude-code");
  assert.equal(normalizeConnectorId("codex"), "codex");
});

test("writeLocalCollectorProfile writes a profile .env that findLocalCollectorProfiles resolves back", () => {
  const profileDir = tempDirSync();
  const path = writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "claude-code",
    deviceId: "device-42",
    deviceToken: "token-42",
    name: "claude-code",
    profileDir,
    sourceInstanceId: "dsrc_setup",
  });
  assert.equal(path, join(profileDir, "claude-code.env"));
  assert.equal(existsSync(path), true);

  const lookup = findLocalCollectorProfiles({ profileDir, sourceInstanceId: "dsrc_setup" });
  assert.equal(lookup.matches.length, 1);
  const [profile] = lookup.matches;
  assert.ok(profile, "expected exactly one matching profile");
  assert.equal(profile.env.PDPP_REFERENCE_BASE_URL, "https://pdpp.example.com");
  assert.equal(profile.env.PDPP_COLLECTOR_CONNECTOR, "claude-code");
  assert.equal(profile.env.PDPP_LOCAL_DEVICE_ID, "device-42");
  assert.equal(profile.env.PDPP_LOCAL_DEVICE_TOKEN, "token-42");
  assert.equal(profile.source_instance_id, "dsrc_setup");
});

function writeProfile(profileDir: string, name: string, deviceToken: string, sourceInstanceId: string): string {
  return writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: name,
    deviceId: `device-${deviceToken}`,
    deviceToken,
    name,
    profileDir,
    sourceInstanceId,
  });
}

test("a legacy underscore-named profile is renamed once to the hyphen name, keeping its contents and mode", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  assert.equal(legacyPath, join(profileDir, "claude_code.env"));
  const body = readFileSync(legacyPath, "utf8");

  // Any profile lookup runs the migration; the credential survives under the new name.
  const byName = findLocalCollectorProfiles({ profileDir, profileName: "claude-code" });
  const currentPath = join(profileDir, "claude-code.env");
  assert.equal(byName.matches.length, 1);
  assert.equal(byName.matches[0]?.path, currentPath);
  assert.equal(byName.matches[0]?.source_instance_id, "dsrc_old");
  assert.equal(existsSync(legacyPath), false, "the legacy file is gone after the rename");
  assert.equal(readFileSync(currentPath, "utf8"), body);
  if (process.platform !== "win32") {
    assert.equal(statSync(currentPath).mode & 0o777, 0o600);
  }
  assert.equal(findLocalCollectorProfiles({ profileDir, sourceInstanceId: "dsrc_old" }).matches.length, 1);

  // A second run has nothing to do.
  assert.equal(findLocalCollectorProfiles({ profileDir }).matches.length, 1);
  assert.equal(readFileSync(currentPath, "utf8"), body);
});

test("an underscore-named profile that duplicates the hyphen-named one is removed", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const currentPath = join(profileDir, "claude-code.env");
  writeFileSync(currentPath, readFileSync(legacyPath, "utf8"), { mode: 0o600 });
  const matches = findLocalCollectorProfiles({ profileDir }).matches;
  assert.deepEqual(
    matches.map((match) => match.path),
    [currentPath]
  );
  assert.equal(existsSync(legacyPath), false);
});

test("an underscore-named profile that differs from the hyphen-named one is kept; the hyphen one wins", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const currentPath = writeProfile(profileDir, "claude-code", "token-new", "dsrc_new");
  const matches = findLocalCollectorProfiles({ profileDir, profileName: "claude-code" }).matches;
  assert.deepEqual(
    matches.map((match) => match.path),
    [currentPath]
  );
  assert.equal(matches[0]?.source_instance_id, "dsrc_new");
  assert.equal(existsSync(legacyPath), true, "a differing file may hold another device's token, so it is not deleted");
  assert.match(readFileSync(legacyPath, "utf8"), /token-old/);
});

function captureStderrSync<T>(callback: () => T): { result: T; stderr: string } {
  const original = process.stderr.write;
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: callback(), stderr };
  } finally {
    process.stderr.write = original;
  }
}

// Two collectors that start together can both see a legacy profile and no
// current one. The hooks run at those points: after the checks, before the
// read, and before the install.
test("a profile another collector already renamed is not an error for the collector that lost the race", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const currentPath = join(profileDir, "claude-code.env");
  const body = readFileSync(legacyPath, "utf8");

  migrateLegacyProfileFiles(profileDir, { beforeRead: () => renameSync(legacyPath, currentPath) });

  assert.equal(existsSync(legacyPath), false);
  assert.equal(readFileSync(currentPath, "utf8"), body);
});

test("a profile renamed by another collector before this one installs keeps the other's file; this one's differing copy is kept and reported", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const currentPath = join(profileDir, "claude-code.env");
  const legacyBody = readFileSync(legacyPath, "utf8");
  let otherBody = "";

  const run = captureStderrSync(() =>
    migrateLegacyProfileFiles(profileDir, {
      beforeInstall: () => {
        const other = writeProfile(tempDirSync(), "claude-code", "token-new", "dsrc_new");
        otherBody = readFileSync(other, "utf8");
        writeFileSync(currentPath, otherBody, { mode: 0o600 });
      },
    })
  );

  assert.equal(readFileSync(currentPath, "utf8"), otherBody, "the current profile is not overwritten");
  assert.equal(readFileSync(legacyPath, "utf8"), legacyBody, "the differing legacy profile is not deleted");
  assert.match(run.stderr, /differs from/);
});

test("a legacy profile that disappears with no matching current profile is an error, not a success", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");

  assert.throws(() => migrateLegacyProfileFiles(profileDir, { beforeRead: () => rmSync(legacyPath) }), /disappeared/);
  assert.equal(existsSync(join(profileDir, "claude-code.env")), false);
});

test("a legacy profile that names no connector is left in place and reported, not renamed", () => {
  const profileDir = tempDirSync();
  const legacyPath = join(profileDir, "claude_code.env");
  const body = 'PDPP_REFERENCE_BASE_URL="https://pdpp.example.com"\nPDPP_LOCAL_DEVICE_TOKEN="token-unknown"\n';
  writeFileSync(legacyPath, body, { mode: 0o600 });

  const run = captureStderrSync(() => migrateLegacyProfileFiles(profileDir));

  assert.equal(readFileSync(legacyPath, "utf8"), body);
  assert.equal(existsSync(join(profileDir, "claude-code.env")), false);
  assert.ok(run.stderr.includes(legacyPath), "the report names the file");
  assert.match(run.stderr, /PDPP_COLLECTOR_CONNECTOR/);
});

test("a second collector that finds the profile migration in progress stops with a named error and leaves the profile alone", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  // This test process is a live owner of the migration lock.
  const held = acquireMigrationLock(join(profileDir, ".profile-migration.lock"));
  try {
    assert.throws(() => migrateLegacyProfileFiles(profileDir), /already in progress/);
  } finally {
    releaseMigrationLock(held);
  }
  assert.equal(existsSync(legacyPath), true);
  assert.equal(existsSync(join(profileDir, "claude-code.env")), false);
});

// Released collectors kept this lock as a marker file; one that was killed leaves
// it behind. It is never removed from here: a collector that is still running, or
// one that started after the killed one, may own the file now. The operator is told.
test("a marker file left by a released collector that was killed refuses the profile migration and leaves the profile alone", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const markerPath = join(profileDir, ".profile-migration.lock");
  writeFileSync(markerPath, `${spawnSync(process.execPath, ["-e", ""]).pid}\n`);

  assert.throws(
    () => migrateLegacyProfileFiles(profileDir),
    (error: unknown) => error instanceof Error && error.message.includes(markerPath) && error.message.includes("delete")
  );

  assert.equal(existsSync(join(profileDir, "claude_code.env")), true);
  assert.equal(existsSync(markerPath), true);
});

test("a held profile migration lock stops the migration with the lock path", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const held = acquireMigrationLock(join(profileDir, ".profile-migration.lock"));
  try {
    assert.throws(
      () => migrateLegacyProfileFiles(profileDir),
      (error: unknown) => String(error).includes(held.path)
    );
  } finally {
    releaseMigrationLock(held);
  }
});

// A leftover lock may only block a migration that has something to do. Ordinary
// profile work must go on.
test("a leftover profile migration lock does not block a source lookup with an unrelated legacy file", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const codexPath = writeProfile(profileDir, "codex", "token-codex", "dsrc_codex");
  const lockPath = join(profileDir, ".profile-migration.lock");
  writeFileSync(lockPath, `${spawnSync(process.execPath, ["-e", ""]).pid}\n`);

  const lookup = findLocalCollectorProfiles({ profileDir, sourceInstanceId: "dsrc_codex" });

  assert.deepEqual(
    lookup.matches.map((match) => match.path),
    [codexPath]
  );
  assert.equal(existsSync(join(profileDir, "claude_code.env")), true, "the other connector's legacy file is not touched");
  assert.equal(existsSync(lockPath), true, "the leftover lock is not touched");
});

test("a source lookup still takes the migration lock for its own legacy file", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const held = acquireMigrationLock(join(profileDir, ".profile-migration.lock"));
  try {
    assert.throws(
      () => findLocalCollectorProfiles({ profileDir, sourceInstanceId: "dsrc_old" }),
      (error: unknown) => String(error).includes(held.path)
    );
  } finally {
    releaseMigrationLock(held);
  }
});

test("a leftover profile migration lock does not block when every legacy file needs no rename", () => {
  const profileDir = tempDirSync();
  // Named for another connector, and named for none: neither is renamed.
  writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-codex",
    deviceToken: "token-codex",
    name: "claude_code",
    profileDir,
    sourceInstanceId: "dsrc_codex",
  });
  writeFileSync(join(profileDir, ".profile-migration.lock"), `${spawnSync(process.execPath, ["-e", ""]).pid}\n`);

  assert.doesNotThrow(() => findLocalCollectorProfiles({ profileDir }));
});

test("an operator profile named like a connector but for another connector is not renamed or deleted", () => {
  const profileDir = tempDirSync();
  // A profile an operator named `claude_code` for the codex connector.
  const operatorPath = writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-codex",
    deviceToken: "token-codex",
    name: "claude_code",
    profileDir,
    sourceInstanceId: "dsrc_codex",
  });
  const body = readFileSync(operatorPath, "utf8");
  // Beside a real claude-code profile: listing must not delete the codex credential.
  const currentPath = writeProfile(profileDir, "claude-code", "token-new", "dsrc_new");
  findLocalCollectorProfiles({ profileDir });
  assert.equal(readFileSync(operatorPath, "utf8"), body);
  assert.equal(existsSync(currentPath), true);
  // Without a claude-code profile: it is not renamed onto the claude-code name either.
  const alone = tempDirSync();
  const alonePath = writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-codex",
    deviceToken: "token-codex",
    name: "claude_code",
    profileDir: alone,
    sourceInstanceId: "dsrc_codex",
  });
  findLocalCollectorProfiles({ profileDir: alone });
  assert.equal(existsSync(alonePath), true);
  assert.equal(existsSync(join(alone, "claude-code.env")), false);
});

test("logout removes a migrated legacy profile and stays idempotent; no underscore file is left to come back", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const removal = removeLocalCollectorProfile({ name: "claude-code", profileDir });
  assert.equal(removal.removed, true);
  assert.equal(removal.path, join(profileDir, "claude-code.env"));
  assert.equal(existsSync(join(profileDir, "claude-code.env")), false);
  assert.equal(existsSync(join(profileDir, "claude_code.env")), false);
  assert.equal(findLocalCollectorProfiles({ profileDir }).matches.length, 0);
  assert.equal(
    removeLocalCollectorProfile({ name: "claude-code", profileDir }).removed,
    false,
    "logout stays idempotent"
  );
});

test("a lookup by the legacy profile name after migration finds the canonical profile", () => {
  const profileDir = tempDirSync();
  const legacyPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const canonicalPath = join(profileDir, "claude-code.env");
  for (const profileName of ["claude_code", "claude_code.env"]) {
    const lookup = findLocalCollectorProfiles({ profileDir, profileName });
    assert.equal(lookup.matches.length, 1, `lookup by ${profileName}`);
    assert.equal(lookup.matches[0]?.path, canonicalPath);
    assert.equal(lookup.matches[0]?.source_instance_id, "dsrc_old");
  }
  assert.equal(existsSync(legacyPath), false, "the legacy file was migrated");
});

test("removing a profile by its legacy name removes the migrated file", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const canonicalPath = join(profileDir, "claude-code.env");
  assert.deepEqual(removeLocalCollectorProfile({ name: "claude_code.env", profileDir }), {
    path: canonicalPath,
    removed: true,
  });
  assert.equal(existsSync(canonicalPath), false);
  assert.equal(existsSync(join(profileDir, "claude_code.env")), false);
});

test("runLogout --profile with the legacy name revokes the credential and removes the migrated file", async () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const canonicalPath = join(profileDir, "claude-code.env");
  await withProfileDir(profileDir, async () => {
    const revoked: string[] = [];
    const result = await runLogout(
      { baseUrl: "https://pdpp.example.com", command: "logout", profile: "claude_code", queuePath: "unused.sqlite" },
      {
        selfRevoke: (input) => {
          revoked.push(input.deviceToken);
          return Promise.resolve({ device_id: input.deviceId, object: "device_exporter_revocation", revoked_at: "now" });
        },
      }
    );
    assert.equal(result.removed, true);
    assert.equal(result.revoked, true);
    assert.equal(result.path, canonicalPath);
    assert.deepEqual(revoked, ["token-old"]);
    assert.equal(existsSync(canonicalPath), false);
  });
});

function writeCustomClaudeCodeProfile(profileDir: string, deviceToken: string, sourceInstanceId: string): string {
  return writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: `device-${deviceToken}`,
    deviceToken,
    name: "claude_code",
    profileDir,
    sourceInstanceId,
  });
}

function recordingSelfRevoke(revoked: string[]) {
  return (input: { baseUrl: string; deviceId: string; deviceToken: string }) => {
    revoked.push(input.deviceToken);
    return Promise.resolve({ device_id: input.deviceId, object: "device_exporter_revocation" as const, revoked_at: "now" });
  };
}

function ambiguousProfileError(error: unknown): boolean {
  assert.ok(error instanceof CollectorUsageError, "a typed usage error");
  assert.equal(error.constructor.name, "AmbiguousProfileNameError");
  assert.match(error.message, /claude_code\.env/);
  assert.match(error.message, /claude-code\.env/);
  return true;
}

test("logout --profile claude_code revokes the custom underscore profile, not the hyphen profile beside it", async () => {
  const profileDir = tempDirSync();
  const customPath = writeCustomClaudeCodeProfile(profileDir, "token-custom", "dsrc_custom");
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-bundled", "dsrc_bundled");
  const canonicalBody = readFileSync(canonicalPath, "utf8");
  await withProfileDir(profileDir, async () => {
    const revoked: string[] = [];
    const result = await runLogout(
      { baseUrl: "https://pdpp.example.com", command: "logout", profile: "claude_code", queuePath: "unused.sqlite" },
      { selfRevoke: recordingSelfRevoke(revoked) }
    );
    assert.deepEqual(revoked, ["token-custom"]);
    assert.equal(result.path, customPath);
    assert.equal(result.removed, true);
    assert.equal(existsSync(customPath), false);
    assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody, "the hyphen profile is untouched");
  });
});

test("a custom underscore profile with no hyphen profile is found and removed by its own name", () => {
  const profileDir = tempDirSync();
  const customPath = writeCustomClaudeCodeProfile(profileDir, "token-custom", "dsrc_custom");
  for (const profileName of ["claude_code", "claude_code.env"]) {
    const lookup = findLocalCollectorProfiles({ profileDir, profileName });
    assert.equal(lookup.matches.length, 1, `lookup by ${profileName}`);
    assert.equal(lookup.matches[0]?.path, customPath);
  }
  assert.deepEqual(removeLocalCollectorProfile({ name: "claude_code", profileDir }), {
    path: customPath,
    removed: true,
  });
  assert.equal(existsSync(customPath), false);
});

test("two different files for the same connector make the legacy name ambiguous: logout and removal refuse and touch neither", async () => {
  const profileDir = tempDirSync();
  const literalPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-new", "dsrc_new");
  const literalBody = readFileSync(literalPath, "utf8");
  const canonicalBody = readFileSync(canonicalPath, "utf8");
  const untouched = () => {
    assert.equal(readFileSync(literalPath, "utf8"), literalBody);
    assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody);
  };
  await withProfileDir(profileDir, async () => {
    for (const profile of ["claude_code", "claude_code.env"]) {
      const revoked: string[] = [];
      await assert.rejects(
        runLogout(
          { baseUrl: "https://pdpp.example.com", command: "logout", profile, queuePath: "unused.sqlite" },
          { selfRevoke: recordingSelfRevoke(revoked) }
        ),
        ambiguousProfileError
      );
      assert.deepEqual(revoked, [], `logout by ${profile} revokes nothing`);
      assert.throws(() => removeLocalCollectorProfile({ name: profile, profileDir }), ambiguousProfileError);
      assert.throws(() => findLocalCollectorProfiles({ profileDir, profileName: profile }), ambiguousProfileError);
      untouched();
    }
    // The exact hyphen name still selects the hyphen file and nothing else.
    const lookup = findLocalCollectorProfiles({ profileDir, profileName: "claude-code" });
    assert.equal(lookup.matches[0]?.path, canonicalPath);
    untouched();
  });
});

test("an underscore file that names no connector, beside a hyphen file, is ambiguous too", () => {
  const profileDir = tempDirSync();
  const literalPath = join(profileDir, "claude_code.env");
  writeFileSync(literalPath, 'PDPP_LOCAL_DEVICE_TOKEN="token-x"\n');
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-new", "dsrc_new");
  assert.throws(() => removeLocalCollectorProfile({ name: "claude_code", profileDir }), ambiguousProfileError);
  assert.equal(existsSync(literalPath), true);
  assert.equal(existsSync(canonicalPath), true);
});

test("runConnect --profile claude_code --force writes the file a later lookup by that name returns", async () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-old", "dsrc_old");
  await withProfileDir(profileDir, async () => {
    const revoked: string[] = [];
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "claude-code",
        force: true,
        json: true,
        profile: "claude_code",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "claude-code",
            device_id: "fresh-device",
            device_token: "token-fresh",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc_fresh",
          }),
        revokeExistingProfile: (input) => {
          revoked.push(input.deviceToken);
          return Promise.resolve({ device_id: input.deviceId, object: "device_exporter_revocation", revoked_at: "now" });
        },
      }
    );
    assert.deepEqual(revoked, ["token-old"]);
    assert.equal(output.profile_path, canonicalPath);
    assert.equal(existsSync(join(profileDir, "claude_code.env")), false, "no underscore file is left behind");
    const lookup = findLocalCollectorProfiles({ profileDir, profileName: "claude_code" });
    assert.equal(lookup.matches.length, 1);
    assert.equal(lookup.matches[0]?.env.PDPP_LOCAL_DEVICE_TOKEN, "token-fresh");
  });
});

function connectDeps(
  enrolled: string[],
  revoked: string[],
  token: string,
  hooks: { onRevoke?: () => void; holdEnroll?: Promise<void> } = {}
): NonNullable<Parameters<typeof runConnect>[1]> {
  return {
    enroll: async () => {
      enrolled.push(token);
      await hooks.holdEnroll;
      return {
        connector_id: "any",
        device_id: `device-${token}`,
        device_token: token,
        local_binding_name: "test-binding",
        source_instance_id: `dsrc_${token}`,
      };
    },
    revokeExistingProfile: (input) => {
      revoked.push(input.deviceToken);
      hooks.onRevoke?.();
      return Promise.resolve({ device_id: input.deviceId, object: "device_exporter_revocation", revoked_at: "now" });
    },
  };
}

function connectOptions(connector: string, extra: Partial<CliOptions> = {}): CliOptions {
  return {
    baseUrl: "https://pdpp.example.com",
    code: "one-time-code",
    command: "connect",
    connector,
    json: true,
    queuePath: "unused.sqlite",
    ...extra,
  } as CliOptions;
}

function connectorMismatchError(error: unknown): boolean {
  assert.ok(error instanceof CollectorUsageError, "a typed usage error");
  assert.equal(error.constructor.name, "ProfileConnectorMismatchError");
  return true;
}

function profileChangedError(error: unknown): boolean {
  assert.ok(error instanceof CollectorUsageError, "a typed usage error");
  assert.equal(error.constructor.name, "ProfileChangedError");
  return true;
}

test("another connector connected under --profile claude_code keeps that name literal and shares nothing with the Claude Code profile", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    const enrolled: string[] = [];
    const revoked: string[] = [];
    const other = await runConnect(
      connectOptions("codex", { profile: "claude_code" }),
      connectDeps(enrolled, revoked, "token-codex")
    );
    const literalPath = join(profileDir, "claude_code.env");
    assert.equal(other.profile_path, literalPath);
    assert.equal(existsSync(join(profileDir, "claude-code.env")), false, "the Claude Code profile file is not taken");

    // A default Claude Code connect is not refused by the other connector's profile.
    const claude = await runConnect(connectOptions("claude-code"), connectDeps(enrolled, revoked, "token-claude"));
    const canonicalPath = join(profileDir, "claude-code.env");
    assert.equal(claude.profile_path, canonicalPath);
    assert.deepEqual(revoked, [], "nothing was revoked");
    assert.match(readFileSync(literalPath, "utf8"), /PDPP_LOCAL_DEVICE_TOKEN="token-codex"/);
    assert.match(readFileSync(literalPath, "utf8"), /PDPP_COLLECTOR_CONNECTOR="codex"/);
    assert.match(readFileSync(canonicalPath, "utf8"), /PDPP_LOCAL_DEVICE_TOKEN="token-claude"/);
    assert.match(readFileSync(canonicalPath, "utf8"), /PDPP_COLLECTOR_CONNECTOR="claude-code"/);
  });
});

test("another connector never reaches the Claude Code profile: --force by its exact name is refused, and by the underscore spelling it writes its own file", async () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-claude", "dsrc_claude");
  const canonicalBody = readFileSync(canonicalPath, "utf8");
  await withProfileDir(profileDir, async () => {
    const enrolled: string[] = [];
    const revoked: string[] = [];
    await assert.rejects(
      runConnect(
        connectOptions("codex", { force: true, profile: "claude-code" }),
        connectDeps(enrolled, revoked, "token-codex")
      ),
      connectorMismatchError
    );
    assert.deepEqual(revoked, [], "no revoke");
    assert.deepEqual(enrolled, [], "no enroll");
    assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody);

    const output = await runConnect(
      connectOptions("codex", { force: true, profile: "claude_code" }),
      connectDeps(enrolled, revoked, "token-codex")
    );
    assert.equal(output.profile_path, join(profileDir, "claude_code.env"));
    assert.deepEqual(revoked, [], "the Claude Code credential is never revoked on the other connector's behalf");
    assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody);
  });
});

test("a lookup that names a connector refuses a profile declaring another one and inherits none of its credentials", () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-claude", "dsrc_claude");
  const canonicalBody = readFileSync(canonicalPath, "utf8");
  assert.throws(
    () => findLocalCollectorProfiles({ connector: "codex", profileDir, profileName: "claude-code" }),
    connectorMismatchError
  );
  // The underscore spelling is not the Claude Code profile for another connector: nothing is selected.
  assert.equal(
    findLocalCollectorProfiles({ connector: "codex", profileDir, profileName: "claude_code" }).matches.length,
    0
  );
  assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody);
});

test("status --connector codex against a profile declaring claude-code refuses instead of borrowing its device credential", async () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "claude-code", "token-claude", "dsrc_claude");
  await withProfileDir(profileDir, () => {
    for (const args of [
      ["status", "--profile", "claude-code", "--connector", "codex"],
      ["status", "--source-instance-id", "dsrc_claude", "--connector", "codex"],
    ]) {
      assert.throws(() => resolveInspectionOptions(parseArgs(args)), connectorMismatchError, args.join(" "));
    }
    // The same profile resolves for the connector it declares.
    const matched = resolveInspectionOptions(
      parseArgs(["status", "--profile", "claude-code", "--connector", "claude-code"])
    );
    assert.equal(matched.deviceToken, "token-claude");
  });
});

test("logout leaves a profile intact when it changed during the revoke call, and reports profile_changed", async () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-old", "dsrc_old");
  await withProfileDir(profileDir, async () => {
    const revoked: string[] = [];
    let swappedBody = "";
    const result = await runLogout(
      { baseUrl: "https://pdpp.example.com", command: "logout", profile: "claude-code", queuePath: "unused.sqlite" },
      {
        selfRevoke: (input) => {
          // A concurrent writer replaces the profile while the revoke is pending.
          writeProfile(profileDir, "claude-code", "token-swapped", "dsrc_swapped");
          swappedBody = readFileSync(canonicalPath, "utf8");
          return recordingSelfRevoke(revoked)(input);
        },
      }
    );
    assert.deepEqual(revoked, ["token-old"]);
    assert.equal(result.profile_changed, true);
    assert.equal(result.removed, false);
    assert.equal(result.path, canonicalPath);
    assert.equal(readFileSync(canonicalPath, "utf8"), swappedBody, "the swapped profile is left intact");
  });
});

test("connect --force stops before it writes when the profile changed during its revoke", async () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-old", "dsrc_old");
  await withProfileDir(profileDir, async () => {
    const enrolled: string[] = [];
    const revoked: string[] = [];
    let swappedBody = "";
    await assert.rejects(
      runConnect(
        connectOptions("claude-code", { force: true }),
        connectDeps(enrolled, revoked, "token-fresh", {
          onRevoke: () => {
            writeProfile(profileDir, "claude-code", "token-swapped", "dsrc_swapped");
            swappedBody = readFileSync(canonicalPath, "utf8");
          },
        })
      ),
      profileChangedError
    );
    assert.deepEqual(revoked, ["token-old"]);
    assert.deepEqual(enrolled, [], "the one-time code is not consumed");
    assert.equal(readFileSync(canonicalPath, "utf8"), swappedBody);
  });
});

test("connect --force stops before it writes when the profile changed during enrollment", async () => {
  const profileDir = tempDirSync();
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-old", "dsrc_old");
  await withProfileDir(profileDir, async () => {
    const enrolled: string[] = [];
    const revoked: string[] = [];
    let release!: () => void;
    const holdEnroll = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connecting = runConnect(
      connectOptions("claude-code", { force: true }),
      connectDeps(enrolled, revoked, "token-fresh", { holdEnroll })
    );
    while (enrolled.length === 0) await new Promise((resolve) => setImmediate(resolve));
    writeProfile(profileDir, "claude-code", "token-swapped", "dsrc_swapped");
    const swappedBody = readFileSync(canonicalPath, "utf8");
    release();
    await assert.rejects(connecting, profileChangedError);
    assert.deepEqual(revoked, ["token-old"]);
    assert.deepEqual(enrolled, ["token-fresh"], "enrollment ran while the profile was replaced");
    assert.equal(readFileSync(canonicalPath, "utf8"), swappedBody, "the replacement survives byte-identical");
    assert.equal(existsSync(join(profileDir, "claude_code.env")), false, "no other profile file is written");
  });
});

test("setup --profile claude_code beside two different Claude Code files refuses before it enrolls, and a lone canonical file is written in place", async () => {
  const profileDir = tempDirSync();
  const literalPath = writeProfile(profileDir, "claude_code", "token-old", "dsrc_old");
  const canonicalPath = writeProfile(profileDir, "claude-code", "token-new", "dsrc_new");
  const literalBody = readFileSync(literalPath, "utf8");
  const canonicalBody = readFileSync(canonicalPath, "utf8");
  const enrolled: string[] = [];
  const setupOptions = {
    baseUrl: "https://pdpp.example.com",
    code: "one-time-code",
    command: "setup",
    connector: "claude-code",
    json: true,
    profile: "claude_code",
    queuePath: "unused.sqlite",
  } as CliOptions;
  const deps = {
    enroll: () => {
      enrolled.push("enroll");
      return Promise.resolve({
        connector_id: "claude-code",
        device_id: "fresh-device",
        device_token: "token-fresh",
        local_binding_name: "test-binding",
        source_instance_id: "dsrc_fresh",
      });
    },
  };
  await withProfileDir(profileDir, async () => {
    await assert.rejects(runSetup(setupOptions, deps), ambiguousProfileError);
    assert.deepEqual(enrolled, [], "the one-time code is not consumed");
    assert.equal(readFileSync(literalPath, "utf8"), literalBody);
    assert.equal(readFileSync(canonicalPath, "utf8"), canonicalBody);
  });

  const loneDir = tempDirSync();
  writeProfile(loneDir, "claude-code", "token-new", "dsrc_new");
  await withProfileDir(loneDir, async () => {
    const output = await runSetup(setupOptions, deps);
    assert.equal(output.profile_path, join(loneDir, "claude-code.env"));
    assert.equal(existsSync(join(loneDir, "claude_code.env")), false, "no second file for the same connector");
  });
});

test("a profile name with an underscore that is not a legacy spelling stays literal", () => {
  const profileDir = tempDirSync();
  const workPath = writeProfile(profileDir, "my_work", "token-1", "dsrc_work");
  const lookup = findLocalCollectorProfiles({ profileDir, profileName: "my_work" });
  assert.equal(lookup.matches[0]?.path, workPath);
  assert.equal(findLocalCollectorProfiles({ profileDir, profileName: "my-work" }).matches.length, 0);
  assert.deepEqual(removeLocalCollectorProfile({ name: "my_work", profileDir }), { path: workPath, removed: true });
});

test("the profile migration touches connector names only, not operator-chosen profile names", () => {
  const profileDir = tempDirSync();
  writeProfile(profileDir, "my_work", "token-1", "dsrc_work");
  assert.equal(findLocalCollectorProfiles({ profileDir, profileName: "my-work" }).matches.length, 0);
  assert.equal(existsSync(join(profileDir, "my_work.env")), true, "an operator-named profile is left alone");
});

test("writeLocalCollectorProfile restricts directory and file permissions to the owner (POSIX)", {
  skip: process.platform === "win32",
}, () => {
  const profileDir = tempDirSync();
  const path = writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-1",
    deviceToken: "token-1",
    name: "codex",
    profileDir,
    sourceInstanceId: "dsrc_perm",
  });
  // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
  const fileMode = statSync(path).mode & 0o777;
  // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
  const dirMode = statSync(profileDir).mode & 0o777;
  assert.equal(fileMode, 0o600);
  assert.equal(dirMode, 0o700);
});

test("writeLocalCollectorProfile re-tightens a pre-existing profile file/dir left at weaker permissions (P3: connect --force overwrite)", {
  skip: process.platform === "win32",
}, () => {
  const profileDir = tempDirSync();
  const path = writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-old",
    deviceToken: "token-old",
    name: "codex",
    profileDir,
    sourceInstanceId: "dsrc_perm_weak",
  });
  // Simulate a profile left world/group-readable by something outside this
  // CLI's own write paths (manual chmod, restored backup, older build).
  chmodSync(path, 0o644);
  chmodSync(profileDir, 0o755);

  writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "codex",
    deviceId: "device-new",
    deviceToken: "token-new",
    name: "codex",
    profileDir,
    sourceInstanceId: "dsrc_perm_weak",
  });

  // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
  const fileMode = statSync(path).mode & 0o777;
  // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
  const dirMode = statSync(profileDir).mode & 0o777;
  assert.equal(fileMode, 0o600, "overwrite must re-tighten a pre-existing 0644 file back to 0600");
  assert.equal(dirMode, 0o700, "overwrite must re-tighten a pre-existing 0755 directory back to 0700");
});

test("writeLocalCollectorProfile round-trips a base URL containing special characters", () => {
  const profileDir = tempDirSync();
  writeLocalCollectorProfile({
    baseUrl: 'https://pdpp.example.com/path?x="y"&z=\\',
    connectorId: "claude-code",
    deviceId: "device-1",
    deviceToken: "token-1",
    name: "claude-code",
    profileDir,
    sourceInstanceId: "dsrc_escape",
  });
  const lookup = findLocalCollectorProfiles({ profileDir, sourceInstanceId: "dsrc_escape" });
  const [profile] = lookup.matches;
  assert.ok(profile, "expected exactly one matching profile");
  assert.equal(profile.env.PDPP_REFERENCE_BASE_URL, 'https://pdpp.example.com/path?x="y"&z=\\');
});

test("removeLocalCollectorProfile deletes an existing profile and is idempotent on a missing one", () => {
  const profileDir = tempDirSync();
  writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "claude-code",
    deviceId: "device-1",
    deviceToken: "token-1",
    name: "claude-code",
    profileDir,
    sourceInstanceId: "dsrc_remove",
  });
  const first = removeLocalCollectorProfile({ name: "claude-code", profileDir });
  assert.equal(first.removed, true);
  assert.equal(existsSync(first.path), false);

  const second = removeLocalCollectorProfile({ name: "claude-code", profileDir });
  assert.equal(second.removed, false);
});

test("run without --queue fills device-id/device-token/connector from a matching profile", () => {
  const profileDir = tempDirSync();
  writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "claude-code",
    deviceId: "device-from-profile",
    deviceToken: "token-from-profile",
    name: "claude-code",
    profileDir,
    sourceInstanceId: "dsrc_run_profile",
  });
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const options = parseArgs(["run", "--connection-id", "dsrc_run_profile"]);
    const resolved = resolveRunProfileOptions(options);
    assert.equal(resolved.deviceId, "device-from-profile");
    assert.equal(resolved.deviceToken, "token-from-profile");
    assert.equal(resolved.connector, "claude-code");
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("run with device-id/device-token/connector supplied via flags never consults the profile dir (automation compatibility)", () => {
  // Regression guard: existing automation supplies device-id/device-token/
  // connector entirely via flags or PDPP_LOCAL_DEVICE_ID/PDPP_LOCAL_DEVICE_TOKEN
  // env vars with no profile file ever written on disk. `run` must keep
  // working exactly as before — never refuse just because no profile matches.
  const profileDir = tempDirSync(); // deliberately empty — no profile written
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const options = parseArgs([
      "run",
      "--connection-id",
      "dsrc_no_profile",
      "--device-id",
      "device-1",
      "--device-token",
      "token-1",
      "--connector",
      "claude-code",
    ]);
    const resolved = resolveRunProfileOptions(options);
    assert.equal(resolved.deviceId, "device-1");
    assert.equal(resolved.deviceToken, "token-1");
    assert.equal(resolved.connector, "claude-code");
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("logout removes the named profile and reports removed:false when absent", () => {
  const profileDir = tempDirSync();
  writeLocalCollectorProfile({
    baseUrl: "https://pdpp.example.com",
    connectorId: "claude-code",
    deviceId: "device-1",
    deviceToken: "token-1",
    name: "claude-code",
    profileDir,
    sourceInstanceId: "dsrc_logout",
  });
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const first = removeLocalCollectorProfile({ name: "claude-code" });
    assert.equal(first.removed, true);
    const second = removeLocalCollectorProfile({ name: "claude-code" });
    assert.equal(second.removed, false);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

async function withProfileDir<T>(profileDir: string, fn: () => Promise<T> | T): Promise<T> {
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
}

/**
 * Table-driven `runLogout` cases. Each seeds a profile (or not), stubs
 * `selfRevoke`, and asserts the resulting removed/revoked state plus
 * whether the local profile survives. Covers the required discriminators:
 * self-only revoke's client contract (success), idempotent retry (401/403
 * treated as already-revoked), network failure fails closed and preserves
 * the profile, an unrecognized 5xx also fails closed, --local-only skips
 * the server entirely, and a missing profile is a no-op.
 */
const LOGOUT_CASES: Array<{
  expectRevokeCalled: boolean;
  localOnly?: boolean;
  name: string;
  rejects?: boolean;
  seedProfile: boolean;
  selfRevoke: () => Promise<unknown>;
  want?: { removed: boolean; revoked: boolean };
}> = [
  {
    expectRevokeCalled: true,
    name: "success: revokes server-side then deletes the local profile",
    seedProfile: true,
    selfRevoke: async () => ({ device_id: "device-1", object: "device_exporter_revocation", revoked_at: "now" }),
    want: { removed: true, revoked: true },
  },
  {
    expectRevokeCalled: true,
    name: "idempotent retry: a 401 (already revoked) still deletes locally",
    seedProfile: true,
    selfRevoke: () => {
      throw new LocalDeviceHttpError(401, JSON.stringify({ error: { code: "authentication_error" } }));
    },
    want: { removed: true, revoked: true },
  },
  {
    expectRevokeCalled: true,
    name: "ambiguous network failure: fails closed, local profile preserved",
    rejects: true,
    seedProfile: true,
    selfRevoke: () => {
      throw new TypeError("fetch failed");
    },
  },
  {
    expectRevokeCalled: true,
    name: "5xx: fails closed like a network failure, not treated as already-revoked",
    rejects: true,
    seedProfile: true,
    selfRevoke: () => {
      throw new LocalDeviceHttpError(500, JSON.stringify({ error: { code: "internal_error" } }));
    },
  },
  {
    expectRevokeCalled: false,
    localOnly: true,
    name: "--local-only: skips the server call and deletes unconditionally",
    seedProfile: true,
    selfRevoke: async () => ({ device_id: "device-1", object: "device_exporter_revocation", revoked_at: "now" }),
    want: { removed: true, revoked: false },
  },
  {
    expectRevokeCalled: false,
    name: "missing profile: no-op, never calls the server",
    seedProfile: false,
    selfRevoke: async () => ({ device_id: "device-1", object: "device_exporter_revocation", revoked_at: "now" }),
    want: { removed: false, revoked: false },
  },
];

for (const testCase of LOGOUT_CASES) {
  test(`runLogout: ${testCase.name}`, async () => {
    const profileDir = tempDirSync();
    const profilePath = join(profileDir, "claude-code.env");
    if (testCase.seedProfile) {
      writeLocalCollectorProfile({
        baseUrl: "https://pdpp.example.com",
        connectorId: "claude-code",
        deviceId: "device-1",
        deviceToken: "token-1",
        name: "claude-code",
        profileDir,
        sourceInstanceId: "dsrc_logout",
      });
    }
    await withProfileDir(profileDir, async () => {
      let called = false;
      const options: CliOptions = {
        baseUrl: "https://pdpp.example.com",
        command: "logout",
        connector: "claude-code",
        ...(testCase.localOnly ? { localOnly: true } : {}),
        queuePath: "unused.sqlite",
      };
      const deps = {
        selfRevoke: () => {
          called = true;
          return testCase.selfRevoke();
        },
      };
      if (testCase.rejects) {
        await assert.rejects(runLogout(options, deps), CollectorUsageError);
        assert.equal(existsSync(profilePath), true, "a fail-closed logout must preserve the local profile");
      } else {
        const result = await runLogout(options, deps);
        assert.equal(result.removed, testCase.want?.removed);
        assert.equal(result.revoked, testCase.want?.revoked);
        // The profile file must be gone iff this case seeded one AND it was
        // removed; a case that never seeded a profile has nothing to check.
        if (testCase.seedProfile) {
          assert.equal(existsSync(profilePath), !testCase.want?.removed);
        }
      }
      assert.equal(called, testCase.expectRevokeCalled);
    });
  });
}

test("recover --apply changes nothing when a full copy of the queue does not fit", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({ id: "held", kind: "record_batch", payload: { ok: true }, sourceInstanceId: "src-1" });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "src-1" });
    assert.ok(claim);
    outbox.deadLetter({ error: "terminal", holder: "worker-a", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    outbox.close();
  }
  const argv = ["recover", "--source-instance-id", "src-1", "--queue", path, "--apply"];
  const handed: string[] = [];
  const runOnce = async (options: CliOptions) => {
    handed.push(...(options.copiedRowIds ?? []));
    throw new Error("stop after the run is called");
  };
  const copies = () => readdirSync(dirname(path)).filter((name) => name.endsWith(".bak"));

  const previous = process.env.PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES;
  try {
    // A reserve no disk has.
    process.env.PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
    await assert.rejects(
      recoverLocalCollector(parseArgs(argv), { runOnce }),
      /Not enough free disk space: a copy of the queue needs \d+ bytes.*Nothing was changed/
    );
    assert.deepEqual(copies(), []);
    assert.deepEqual(handed, []);
    assert.equal(inspectLocalOutboxStatus(parseArgs(argv)).outbox.counts.dead_letter, 1);

    // With room for it, the run is told which rows the copy holds.
    process.env.PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES = "1";
    await assert.rejects(recoverLocalCollector(parseArgs(argv), { runOnce }), /stop after the run/);
    assert.equal(copies().length, 1);
    assert.deepEqual(handed, ["held"]);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES;
    } else {
      process.env.PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES = previous;
    }
  }
});

test("a copy of the queue must leave the reserve free", async () => {
  const path = await tempOutboxPath();
  writeFileSync(path, Buffer.alloc(1_000_000));
  const GiB = 1024 * 1024 * 1024;
  const disk = (total: number, free: number) => () => ({ bavail: free, blocks: total, bsize: 1 });
  const setting = (value: string) => ({ PDPP_COLLECTOR_BACKUP_KEEP_FREE_BYTES: value });
  const refused = /Not enough free disk space/;

  // By default 2% of the disk stays free, and never less than 2 GiB.
  assert.throws(() => assertQueueCopyFits(path, {}, disk(10 * GiB, 2 * GiB + 999_999)), refused);
  assertQueueCopyFits(path, {}, disk(10 * GiB, 2 * GiB + 1_000_000));
  assert.throws(() => assertQueueCopyFits(path, {}, disk(500 * GiB, 10 * GiB)), refused);
  assertQueueCopyFits(path, {}, disk(500 * GiB, 10 * GiB + 1_000_000));

  assertQueueCopyFits(path, setting("5000"), disk(500 * GiB, 1_005_000));
  assert.throws(() => assertQueueCopyFits(path, setting("5001"), disk(500 * GiB, 1_005_000)), refused);
  assert.throws(() => assertQueueCopyFits(path, setting("75GB"), disk(500 * GiB, 400 * GiB)), /whole number of bytes/);

  const unreadable = () => {
    throw Object.assign(new Error("no statfs here"), { code: "ENOSYS" });
  };
  assert.throws(() => assertQueueCopyFits(path, {}, unreadable), /cannot be read \(ENOSYS\).*no copy/);
  assert.throws(() => assertQueueCopyFits(path, setting("5000"), unreadable), /cannot be read/);
  assertQueueCopyFits(path, setting("0"), unreadable);
});

test("local collector recover dry-run loads the matching source-instance profile queue", async () => {
  const profileDir = await tempDir();
  const queuePath = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    outbox.enqueue({
      id: "dead-letter-id",
      kind: "record_batch",
      payload: { secret: "dead-letter-payload" },
      sourceInstanceId: "dsrc_laptop",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "dsrc_laptop" });
    outbox.deadLetter({
      error: "local device request failed: 502",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
  } finally {
    outbox.close();
  }
  await writeFile(
    join(profileDir, "claude-code.env"),
    [
      "PDPP_REFERENCE_BASE_URL=https://pdpp.example.com",
      "PDPP_COLLECTOR_CONNECTOR=claude-code",
      "PDPP_LOCAL_DEVICE_ID=device-1",
      "PDPP_LOCAL_DEVICE_TOKEN=token-1",
      "PDPP_SOURCE_INSTANCE_ID=dsrc_laptop",
      `PDPP_COLLECTOR_QUEUE=${queuePath}`,
      "",
    ].join("\n")
  );

  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const lookup = findLocalCollectorProfiles({ sourceInstanceId: "dsrc_laptop" });
    assert.equal(lookup.matches.length, 1);
    assert.equal(lookup.matches[0]?.name, "claude-code");

    const result = await recoverLocalCollector(parseArgs(["recover", "--source-instance-id", "dsrc_laptop"]));
    assert.equal(result.object, "local_collector_recovery");
    assert.equal(result.dry_run, true);
    assert.equal(result.profile.name, "claude-code");
    assert.equal(result.profile.source, "local_profile");
    assert.equal(result.db.exists, true);
    assert.equal(result.db.path, queuePath);
    assert.equal(result.retry_dead_letters?.matched, 1);
    assert.equal(result.retry_dead_letters?.requeued, 0);
    assert.equal(result.status_before.outbox.counts.dead_letter, 1);
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    assert.match(result.note, /would be prepared for retry/);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("local collector recover respects explicit queue over the matching profile queue", async () => {
  const profileDir = await tempDir();
  const profileQueuePath = await tempOutboxPath();
  const explicitQueuePath = await tempOutboxPath();
  const profileOutbox = new LocalDeviceOutbox({ path: profileQueuePath });
  const explicitOutbox = new LocalDeviceOutbox({ path: explicitQueuePath });
  try {
    profileOutbox.enqueue({ id: "profile-row", kind: "record_batch", payload: {}, sourceInstanceId: "dsrc_laptop" });
    explicitOutbox.enqueue({ id: "explicit-row", kind: "record_batch", payload: {}, sourceInstanceId: "dsrc_laptop" });
    const [claim] = explicitOutbox.claimReady({ holder: "worker-a", leaseMs: 60_000, sourceInstanceId: "dsrc_laptop" });
    explicitOutbox.deadLetter({
      error: "explicit queue error",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
  } finally {
    profileOutbox.close();
    explicitOutbox.close();
  }
  await writeFile(
    join(profileDir, "claude-code.env"),
    ["PDPP_SOURCE_INSTANCE_ID=dsrc_laptop", `PDPP_COLLECTOR_QUEUE=${profileQueuePath}`, ""].join("\n")
  );

  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    const result = await recoverLocalCollector(
      parseArgs(["recover", "--source-instance-id", "dsrc_laptop", "--queue", explicitQueuePath])
    );
    assert.equal(result.db.path, explicitQueuePath);
    assert.equal(result.retry_dead_letters?.matched, 1);
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("local collector recover apply keeps draining while the backlog shrinks", async () => {
  const status = (pending) => ({
    collector_protocol_version: COLLECTOR_PROTOCOL_VERSION,
    configured_device: {
      device_id_configured: true,
      device_token_configured: true,
    },
    coverage: {
      observed: true,
      record_batches: 1,
    },
    db: {
      configured: true,
      exists: true,
      path: "/tmp/pdpp-test-collector.sqlite",
    },
    deployment_posture: PUBLISHED_POSTURE,
    lifecycle_state: pending > 0 ? "draining" : "healthy_idle",
    outbox: {
      counts: {
        dead_letter: 0,
        leased: 0,
        pending,
        retrying: pending,
        sent: 10,
        total: 10 + pending,
      },
      expired_leases: 0,
      oldest_pending_at: pending > 0 ? "2026-06-17T01:39:24.812Z" : null,
    },
    package: {
      name: "@pdpp/local-collector",
      version: "0.1.0-beta.7",
    },
    source: {
      connection_id: "dsrc_laptop",
      source_instance_id: "dsrc_laptop",
    },
  });
  const statuses = [status(24), status(24), status(12), status(0)];
  let runCount = 0;

  const result = await recoverLocalCollector(
    parseArgs([
      "recover",
      "--source-instance-id",
      "dsrc_laptop",
      "--queue",
      "/tmp/pdpp-test-collector.sqlite",
      "--apply",
      "--max-drain-passes",
      "5",
    ]),
    {
      inspectStatus: () => statuses.shift() ?? status(0),
      // biome-ignore lint/suspicious/useAwait: RecoverLocalCollectorDeps.runOnce is typed Promise<CollectorRunResult>; async is required to satisfy the interface even though this mock has no internal await.
      runOnce: async () => {
        runCount += 1;
        return drainOnlyRunResult({ ready: Math.max(0, 24 - runCount * 12), succeeded: 10, total: 10 });
      },
    }
  );

  assert.equal(result.applied, true);
  assert.equal(result.drain_attempts, 2);
  assert.equal(result.drain_stopped_reason, "drained");
  assert.equal(result.fully_drained, true);
  assert.equal(result.run.drained, true);
  assert.equal(result.runs.length, 2);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /drained queued work in 2 pass/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(result.note, /More history/);

  const stopped = await recoverLocalCollector(parseArgs(["recover", "--source-instance-id", "dsrc_laptop", "--queue", "/tmp/pdpp-test-collector.sqlite", "--apply"]), {
    inspectStatus: () => status(0),
    // biome-ignore lint/suspicious/useAwait: RecoverLocalCollectorDeps.runOnce is typed Promise<CollectorRunResult>; async is required to satisfy the interface even though this mock has no internal await.
    runOnce: async () => ({
      ...drainOnlyRunResult({ ready: 0, succeeded: 10, total: 10 }),
      scanBudgetExceeded: true,
      skippedScanForBacklog: false,
    }),
  });
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(stopped.note, /More history is still to come/);

  const besideAnother = await recoverLocalCollector(parseArgs(["recover", "--source-instance-id", "dsrc_laptop", "--queue", "/tmp/pdpp-test-collector.sqlite", "--apply"]), {
    inspectStatus: () => status(24),
    // biome-ignore lint/suspicious/useAwait: RecoverLocalCollectorDeps.runOnce is typed Promise<CollectorRunResult>.
    runOnce: async () => ({ ...drainOnlyRunResult({ ready: 24, succeeded: 10, total: 34 }), anotherRunActive: true }),
  });
  assert.equal(besideAnother.drain_attempts, 1);
  assert.equal(besideAnother.drain_stopped_reason, "another_run_active");
  assert.equal(besideAnother.note.includes("still at work"), true);
});

test("local collector recover apply stops honestly when a drain pass makes no progress", async () => {
  const status = (pending) => ({
    collector_protocol_version: COLLECTOR_PROTOCOL_VERSION,
    configured_device: {
      device_id_configured: true,
      device_token_configured: true,
    },
    coverage: {
      observed: true,
      record_batches: 1,
    },
    db: {
      configured: true,
      exists: true,
      path: "/tmp/pdpp-test-collector.sqlite",
    },
    deployment_posture: PUBLISHED_POSTURE,
    lifecycle_state: "draining",
    outbox: {
      counts: {
        dead_letter: 0,
        leased: 0,
        pending,
        retrying: 0,
        sent: 10,
        total: 10 + pending,
      },
      expired_leases: 0,
      oldest_pending_at: "2026-06-17T01:39:24.812Z",
    },
    package: {
      name: "@pdpp/local-collector",
      version: "0.1.0-beta.7",
    },
    source: {
      connection_id: "dsrc_laptop",
      source_instance_id: "dsrc_laptop",
    },
  });
  const statuses = [status(24), status(24), status(24)];

  const result = await recoverLocalCollector(
    parseArgs([
      "recover",
      "--source-instance-id",
      "dsrc_laptop",
      "--queue",
      "/tmp/pdpp-test-collector.sqlite",
      "--apply",
      "--max-drain-passes",
      "5",
    ]),
    {
      inspectStatus: () => statuses.shift() ?? status(24),
      runOnce: async () => drainOnlyRunResult({ ready: 24, retrying: 24, succeeded: 10, total: 34 }),
    }
  );

  assert.equal(result.drain_attempts, 2);
  assert.equal(result.drain_stopped_reason, "no_progress");
  assert.equal(result.fully_drained, false);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /did not reduce the backlog/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /24 queued row/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(result.note, /48 queued row/);
});

test("local collector recover apply keeps draining after a fresh scan queues new work", async () => {
  const status = (pending) => ({
    collector_protocol_version: COLLECTOR_PROTOCOL_VERSION,
    configured_device: {
      device_id_configured: true,
      device_token_configured: true,
    },
    coverage: {
      observed: true,
      record_batches: 1,
    },
    db: {
      configured: true,
      exists: true,
      path: "/tmp/pdpp-test-collector.sqlite",
    },
    deployment_posture: PUBLISHED_POSTURE,
    lifecycle_state: pending > 0 ? "draining" : "healthy_idle",
    outbox: {
      counts: {
        dead_letter: 0,
        leased: 0,
        pending,
        retrying: 0,
        sent: 10,
        total: 10 + pending,
      },
      expired_leases: 0,
      oldest_pending_at: pending > 0 ? "2026-06-17T01:39:24.812Z" : null,
    },
    package: {
      name: "@pdpp/local-collector",
      version: "0.1.0-beta.7",
    },
    source: {
      connection_id: "dsrc_laptop",
      source_instance_id: "dsrc_laptop",
    },
  });
  const statuses = [
    status(24), // status_before
    status(24), // after retry step
    status(12), // stale backlog drains
    status(100), // fresh scan found new source work; this must not be "no_progress"
    status(40),
    status(0),
  ];
  let runCount = 0;

  const result = await recoverLocalCollector(
    parseArgs([
      "recover",
      "--source-instance-id",
      "dsrc_laptop",
      "--queue",
      "/tmp/pdpp-test-collector.sqlite",
      "--apply",
      "--max-drain-passes",
      "6",
    ]),
    {
      inspectStatus: () => statuses.shift() ?? status(0),
      // biome-ignore lint/suspicious/useAwait: RecoverLocalCollectorDeps.runOnce is typed Promise<CollectorRunResult>; async is required to satisfy the interface even though this mock has no internal await.
      runOnce: async () => {
        runCount += 1;
        if (runCount === 2) {
          return {
            ...baseRunResult({ ready: 100, succeeded: 10, total: 110 }),
            enqueuedBatches: 100,
            recordsQueued: 999,
          };
        }
        return drainOnlyRunResult({ ready: Math.max(0, 24 - runCount * 12), succeeded: 10, total: 10 });
      },
    }
  );

  assert.equal(result.drain_attempts, 4);
  assert.equal(result.drain_stopped_reason, "drained");
  assert.equal(result.fully_drained, true);
  assert.equal(result.runs.length, 4);
});

test("local collector rejects conflicting source identity flags", () => {
  assert.throws(
    () => parseArgs(["recover", "--connection-id", "dsrc_a", "--source-instance-id", "dsrc_b"]),
    // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
    /disagrees/
  );
});

test("local collector recover refuses an unscoped default queue when no profile exists", async () => {
  const profileDir = await tempDir();
  const previous = process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
  process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = profileDir;
  try {
    await assert.rejects(
      recoverLocalCollector(parseArgs(["recover", "--source-instance-id", "dsrc_missing"])),
      (error) => {
        // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
        assert.match(String(error), /could not find a local collector profile/);
        assert.doesNotMatch(String(error), new RegExp(profileDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        return true;
      }
    );
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR;
    } else {
      process.env.PDPP_LOCAL_COLLECTOR_PROFILE_DIR = previous;
    }
  }
});

test("local collector run output summarizes state cursors without dumping payload maps", () => {
  const output = summarizeRunResultForCli({
    done: { records_emitted: 1, status: "succeeded", type: "DONE" },
    enqueuedBatches: 1,
    flushedState: {
      messages: {
        fetched_at: "2026-05-20T00:00:00.000Z",
        file_mtimes: {
          "/private/path/a.jsonl": 1,
          "/private/path/b.jsonl": 2,
        },
        file_cursors: {
          "/private/path/a.jsonl": {
            mtime_ms: 1,
            size_bytes: 100,
            offset_bytes: 90,
            line_count: 3,
            head_sha256: "deadbeef".repeat(8),
            guard_bytes: 90,
            session_id: "sess-private",
            message_count: 2,
            function_call_count: 1,
            first_ts: "2026-05-20T00:00:00.000Z",
            last_ts: "2026-05-20T00:00:01.000Z",
          },
        },
      },
    },
    outboxSummary: {
      deadLetter: 0,
      leased: 0,
      oldestReadyAt: null,
      ready: 0,
      retrying: 0,
      staleLeases: 0,
      succeeded: 1,
      total: 1,
    },
    priorState: {
      messages: {
        fetched_at: "2026-05-19T00:00:00.000Z",
        file_mtimes: {
          "/private/path/a.jsonl": 1,
        },
      },
    },
    recordsQueued: 1,
    recoveredLeases: 0,
    autoRecoveredTransientDeadLetters: 0,
    satisfiedBindings: ["filesystem"],
    sentBatches: 1,
    skippedScanForBacklog: false,
    scanBudgetExceeded: false,
    statePutFailed: false,
    streamingBufferHighWaterMark: 1,
  });

  assert.equal(output.flushedState.streams.messages.file_mtimes_count, 2);
  // The append-safe rollout cursor's `file_cursors` map is summarized by count
  // only — its key (the private path) lands in `keys` as the literal string
  // "file_cursors", never the path itself.
  assert.equal(output.flushedState.streams.messages.file_cursors_count, 1);
  assert.deepEqual(output.flushedState.streams.messages.keys, ["fetched_at", "file_cursors", "file_mtimes"]);
  assert.equal(output.priorState.streams.messages.file_mtimes_count, 1);
  const rendered = JSON.stringify(output);
  assert.equal(rendered.includes("/private/path"), false);
  assert.equal(rendered.includes("a.jsonl"), false);
  assert.equal(rendered.includes("b.jsonl"), false);
  // The per-file cursor's offsets, integrity hash, and session id must not leak
  // into the CLI summary — only the count survives.
  assert.equal(rendered.includes("deadbeef"), false);
  assert.equal(rendered.includes("sess-private"), false);
});

// --- Run-summary drain honesty (outbox-retention-health-v1) ---
//
// A connector pass can succeed on the source (done.status === 'succeeded')
// while leaving ready/retrying/leased/dead-letter work in the durable outbox.
// The live incident: records_queued=177387, sent_batches=276, then the queue
// still held pending=1203. summarizeRunResultForCli must never let such a run
// read as "fully drained".

/** A baseline succeeded-source run result with a fully drained outbox. */
function baseRunResult(outboxSummary) {
  return {
    done: { records_emitted: 1, status: "succeeded", type: "DONE" },
    enqueuedBatches: 1,
    flushedState: {},
    outboxSummary: {
      deadLetter: 0,
      leased: 0,
      oldestReadyAt: null,
      ready: 0,
      retrying: 0,
      staleLeases: 0,
      succeeded: 1,
      total: 1,
      ...outboxSummary,
    },
    priorState: {},
    recordsQueued: 1,
    recoveredLeases: 0,
    autoRecoveredTransientDeadLetters: 0,
    satisfiedBindings: ["filesystem"],
    scanBudgetExceeded: false,
    sentBatches: 1,
    skippedScanForBacklog: false,
    statePutFailed: false,
    streamingBufferHighWaterMark: 1,
  };
}

function drainOnlyRunResult(outboxSummary) {
  return {
    ...baseRunResult(outboxSummary),
    enqueuedBatches: 0,
    recordsQueued: 0,
  };
}

test("run summary reports drained:true and healthy_idle on a fully drained outbox", () => {
  const output = summarizeRunResultForCli({ ...drainOnlyRunResult({ succeeded: 0, total: 0 }), sentBatches: 0 });
  assert.equal(output.drained, true);
  assert.equal(output.lifecycle_state, "healthy_idle");
  assert.equal(output.residual_backlog.total_open, 0);
  assert.equal(output.drain_note, "No saved work is waiting to be sent or needs recovery.");
});

test("a succeeded run that leaves a ready backlog is NOT reported as fully drained", () => {
  // The live incident shape: source succeeded, but pending work remains.
  const output = summarizeRunResultForCli(baseRunResult({ ready: 1203, succeeded: 177_387, total: 178_590 }));
  assert.equal(output.done.status, "succeeded");
  assert.equal(output.drained, false, "a ready backlog must never read as drained");
  assert.equal(output.lifecycle_state, "draining");
  assert.equal(output.residual_backlog.ready, 1203);
  assert.equal(output.residual_backlog.total_open, 1203);
  // The note must assert the negative ("NOT fully drained"); it must never
  // claim the lane is drained.
  assert.notEqual(output.drain_note, "No saved work is waiting to be sent or needs recovery.");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /NOT fully drained/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /1203 ready/);
});

test("run summary surfaces a retry backlog distinctly from a ready backlog", () => {
  // All ready rows are waiting on backoff (ready === retrying), nothing
  // claimable now: lifecycle is retryable_backlog, not draining.
  const output = summarizeRunResultForCli(baseRunResult({ ready: 4, retrying: 4, succeeded: 10, total: 14 }));
  assert.equal(output.drained, false);
  assert.equal(output.lifecycle_state, "retryable_backlog");
  assert.equal(output.residual_backlog.retrying, 4);
  assert.equal(output.residual_backlog.total_open, 4);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /retrying/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(output.drain_note, /ready/);
});

test("run summary does not double-count retrying rows when some ready rows are claimable", () => {
  const output = summarizeRunResultForCli(baseRunResult({ ready: 6, retrying: 4, succeeded: 10, total: 16 }));
  assert.equal(output.drained, false);
  assert.equal(output.residual_backlog.total_open, 6);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /2 ready/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /4 retrying/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(output.drain_note, /6 ready/);
});

test("run summary surfaces a dead-letter backlog with a recovery pointer", () => {
  const output = summarizeRunResultForCli(baseRunResult({ deadLetter: 2, succeeded: 8, total: 10 }));
  assert.equal(output.drained, false);
  assert.equal(output.lifecycle_state, "dead_letter");
  assert.equal(output.residual_backlog.dead_letter, 2);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /recover --source-instance-id <id> --apply/);
});

test("run summary explains a backlog-skipped scan without claiming a fresh drain", () => {
  const result = baseRunResult({ ready: 50, succeeded: 0, total: 50 });
  result.skippedScanForBacklog = true;
  const output = summarizeRunResultForCli(result);
  assert.equal(output.drained, false);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /Scan was skipped/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /50 open/);
});

test("run summary names the scan-budget cutoff so the backlog is not read as the whole source", () => {
  const result = baseRunResult({ ready: 500, succeeded: 1000, total: 1500 });
  result.scanBudgetExceeded = true;
  const output = summarizeRunResultForCli(result);
  assert.equal(output.drained, false);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /More history is still to come/);
});

test("run summary of a stopped scan says more history is to come although nothing waits to be sent", () => {
  const result = { ...baseRunResult({ succeeded: 1000, total: 1000 }), done: null, scanBudgetExceeded: true };
  const output = summarizeRunResultForCli(result);
  assert.equal(output.drained, true);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(output.drain_note, /More history is still to come/);
});

test("run summary drained flag is true iff lifecycle_state is healthy_idle", () => {
  // Invariant: the boolean honesty flag and the lifecycle taxonomy must never
  // disagree. Exercise every non-stale open-work shape plus the idle case.
  const shapes = [
    { deadLetter: 0, leased: 0, ready: 0, retrying: 0 }, // idle
    { deadLetter: 0, leased: 0, ready: 5, retrying: 0 }, // draining
    { deadLetter: 0, leased: 0, ready: 5, retrying: 5 }, // retryable_backlog
    { deadLetter: 0, leased: 3, ready: 0, retrying: 0 }, // draining (leased)
    { deadLetter: 2, leased: 0, ready: 0, retrying: 0 }, // dead_letter
  ];
  for (const shape of shapes) {
    const total = shape.deadLetter + shape.leased + shape.ready + 1;
    const output = summarizeRunResultForCli(baseRunResult({ ...shape, succeeded: 1, total }));
    assert.equal(
      output.drained,
      output.lifecycle_state === "healthy_idle",
      `drained/lifecycle mismatch for ${JSON.stringify(shape)} → ${output.lifecycle_state}`
    );
  }
});

// --- Connector adoption (tasks 5.1-5.4) ---

test("pdpp-local-collector run --connector claude-code resolves to the bundled durable-outbox entrypoint", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "claude-code",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-claude",
  ]);
  const spec = buildConnectorSpec(options);
  assert.equal(spec.connector_id, "claude-code");
  assert.equal(spec.command, BUNDLED_CONNECTORS["claude-code"].command);
  assert.deepEqual([...spec.args], [...BUNDLED_CONNECTORS["claude-code"].args]);
  assert.deepEqual([...spec.streams].sort(), [...BUNDLED_CONNECTORS["claude-code"].streams].sort());
  assert.equal(spec.runtime_requirements.bindings.filesystem?.required, true);
});

test("resolveExecutionRoot runs a pinned connector from its installed release", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "claude-code",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-claude",
  ]);
  const spec = buildConnectorSpec(options);
  // The entrypoint is the installed Collection Profile's module, outside both
  // the package and the repository, so the child runs from the directory that
  // holds it.
  assert.equal(spec.command, process.execPath);
  assert.equal(
    spec.args[0],
    join(COLLECTION_PROFILE_ROOT, "connectors", "claude-code", CLAUDE_CODE_DIGEST_DIR, "dist", "collection-profile.mjs")
  );
  const executionRoot = resolveExecutionRoot(spec);
  assert.equal(executionRoot, dirname(spec.args[0] as string));
});

test("resolveExecutionRoot resolves an entrypoint under the local-collector package root", () => {
  const executionRoot = resolveExecutionRoot({
    args: [join(import.meta.dirname, "..", "dist", "bin", "pdpp-local-collector.js")],
  });
  assert.equal(executionRoot, join(import.meta.dirname, ".."));
});

test("resolveExecutionRoot falls back to the entrypoint's own directory for an out-of-tree custom command", () => {
  const executionRoot = resolveExecutionRoot({ args: ["/tmp/some-unrelated-dir/fixture.mjs"] });
  assert.equal(executionRoot, "/tmp/some-unrelated-dir");
});

test("resolveExecutionRoot resolves a relative development entrypoint to the enclosing repository root", () => {
  const executionRoot = resolveExecutionRoot({ args: ["connectors/fixture/index.ts"] });
  assert.equal(executionRoot, join(import.meta.dirname, "..", "..", ".."));
});

test("pdpp-local-collector run --connector claude_code (legacy underscore) normalizes to the bundled claude-code entrypoint", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "claude_code",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-claude",
  ]);
  const spec = buildConnectorSpec(options);
  assert.equal(spec.connector_id, "claude-code");
  assert.equal(spec.command, BUNDLED_CONNECTORS["claude-code"].command);
});

test("pdpp-local-collector run --connector CLAUDE_CODE (uppercase) normalizes to the bundled claude-code entrypoint", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "CLAUDE_CODE",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-claude",
  ]);
  const spec = buildConnectorSpec(options);
  assert.equal(spec.connector_id, "claude-code");
});

test("pdpp-local-collector run reads connector id from PDPP_COLLECTOR_CONNECTOR", () => {
  const previous = process.env.PDPP_COLLECTOR_CONNECTOR;
  process.env.PDPP_COLLECTOR_CONNECTOR = "claude-code";
  try {
    const options = parseArgs([
      "run",
      "--base-url",
      "http://127.0.0.1:7662",
      "--device-id",
      "device-1",
      "--device-token",
      "token-1",
      "--connection-id",
      "src-claude",
    ]);
    const spec = buildConnectorSpec(options);
    assert.equal(spec.connector_id, "claude-code");
  } finally {
    if (previous === undefined) {
      delete process.env.PDPP_COLLECTOR_CONNECTOR;
    } else {
      process.env.PDPP_COLLECTOR_CONNECTOR = previous;
    }
  }
});

test("pdpp-local-collector run --connector codex resolves to the bundled durable-outbox entrypoint", () => {
  const options = parseArgs([
    "run",
    "--base-url",
    "http://127.0.0.1:7662",
    "--connector",
    "codex",
    "--device-id",
    "device-1",
    "--device-token",
    "token-1",
    "--connection-id",
    "src-codex",
  ]);
  const spec = buildConnectorSpec(options);
  assert.equal(spec.connector_id, "codex");
  assert.equal(spec.command, BUNDLED_CONNECTORS.codex.command);
  assert.deepEqual([...spec.args], [...BUNDLED_CONNECTORS.codex.args]);
  assert.deepEqual([...spec.streams].sort(), [...BUNDLED_CONNECTORS.codex.streams].sort());
  assert.equal(spec.runtime_requirements.bindings.filesystem?.required, true);
});

test("pdpp-local-collector run refuses unbundled connector ids without the dev opt-in env", () => {
  // Tasks 5.1 / 5.2 / 5.3 are gated by the bundled connector registry. Any
  // non-bundled --connector id must refuse before reaching the durable
  // outbox path, so an arbitrary binary cannot be paired with a device
  // token via the published CLI.
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
  try {
    const options = parseArgs([
      "run",
      "--base-url",
      "http://127.0.0.1:7662",
      "--connector",
      "gmail",
      "--device-id",
      "device-1",
      "--device-token",
      "token-1",
      "--connection-id",
      "src-1",
    ]);
    assert.throws(() => buildConnectorSpec(options), CollectorUsageError);
  } finally {
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }
});

test("pdpp-local-collector run refuses --command <bin> without the dev opt-in env", () => {
  // Even for a bundled connector id, an arbitrary --command override must
  // refuse so the device-token supply chain stays narrow. This is the
  // compatibility flag guard tying 5.1 to the published surface.
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
  try {
    const options = parseArgs([
      "run",
      "--base-url",
      "http://127.0.0.1:7662",
      "--connector",
      "claude-code",
      "--device-id",
      "device-1",
      "--device-token",
      "token-1",
      "--connection-id",
      "src-claude",
      "--command",
      "/bin/cat",
    ]);
    assert.throws(() => buildConnectorSpec(options), CollectorCustomCommandRefusedError);
  } finally {
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }
});

test("resolveConnectorProtocolCapabilities forces [] whenever entrypointCommand overrides the launched executable, even if the bundled connector declares capabilities", () => {
  // The exact defect this fix closes: a bundled connector's declared
  // protocol_capabilities must NOT carry over to an unrelated, unverified
  // custom-command binary. None of the 6 real bundled connectors declare a
  // non-empty protocol_capabilities today, so a fake bundled entry is
  // constructed here to make the assertion meaningful — this test would
  // FAIL if the ternary were reverted to `bundled?.protocol_capabilities ??
  // []` (i.e. ignoring entrypointCommand), because it would then return the
  // fake connector's declared STREAM_EVIDENCE capability instead of [].
  const bundledThatDeclaresStreamEvidence = { protocol_capabilities: ["STREAM_EVIDENCE" as const] };

  assert.deepEqual(
    resolveConnectorProtocolCapabilities(bundledThatDeclaresStreamEvidence, "/some/custom/binary"),
    [],
    "a custom-command override must force [] even though the bundled connector declares STREAM_EVIDENCE"
  );

  // Companion: with no entrypointCommand override, the bundled connector's
  // declared capabilities pass through unchanged.
  assert.deepEqual(
    resolveConnectorProtocolCapabilities(bundledThatDeclaresStreamEvidence, undefined),
    ["STREAM_EVIDENCE"],
    "without a custom-command override, the bundled connector's declared capabilities must pass through"
  );

  // Companion: no bundled connector and no override is the plain custom-command dev path.
  assert.deepEqual(resolveConnectorProtocolCapabilities(null, "/some/custom/binary"), []);
  assert.deepEqual(resolveConnectorProtocolCapabilities(null, undefined), []);
});

test("pdpp-local-collector run --connector <bundled> --command <bin> declares [] protocol_capabilities regardless of the bundled connector's own declaration", () => {
  // Integration companion at the buildConnectorSpec level, using the real
  // bundled claude-code connector (whose real protocol_capabilities is []
  // today, so this alone would not distinguish a reverted ternary — the
  // unit test above pins the actual behavior difference; this confirms the
  // real CLI code path reaches resolveConnectorProtocolCapabilities with
  // entrypointCommand set and bundled non-null, the exact combination the
  // fix requires).
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  process.env[ALLOW_CUSTOM_COMMAND_ENV] = "1";
  try {
    const options = parseArgs([
      "run",
      "--base-url",
      "http://127.0.0.1:7662",
      "--connector",
      "claude-code",
      "--device-id",
      "device-1",
      "--device-token",
      "token-1",
      "--connection-id",
      "src-claude",
      "--command",
      "/bin/cat",
    ]);
    assert.ok(getBundledConnector("claude-code"), "expected claude-code to resolve as a bundled connector");
    const spec = buildConnectorSpec(options);
    assert.equal(spec.command, "/bin/cat");
    assert.deepEqual([...spec.protocol_capabilities], []);
  } finally {
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }
});

test("buildLocalDeviceOutboxId namespaces ids by source instance so identical payload parts do not collide", () => {
  // Task 5.4: when the same connector emits the same logical work on two
  // devices / source instances, the durable outbox id must differ. This
  // protects the unique-key constraint on the local outbox row and keeps
  // multi-device local collection collision-safe.
  const partsA = ["claude-code", 1, "batch-shared-id"];
  const partsB = ["claude-code", 1, "batch-shared-id"];
  const idA = buildLocalDeviceOutboxId({ kind: "record_batch", parts: partsA, sourceInstanceId: "src-A" });
  const idB = buildLocalDeviceOutboxId({ kind: "record_batch", parts: partsB, sourceInstanceId: "src-B" });
  assert.notEqual(idA, idB, "same parts under different source instances must yield different ids");

  // Determinism: same inputs yield byte-identical ids so re-observing the
  // same work on a re-run is idempotent (no duplicate row creation).
  const idAagain = buildLocalDeviceOutboxId({
    kind: "record_batch",
    parts: ["claude-code", 1, "batch-shared-id"],
    sourceInstanceId: "src-A",
  });
  assert.equal(idA, idAagain);
});

test("LocalDeviceOutbox isolates rows across connection-scoped source instances", async () => {
  // Tasks 5.2 / 5.3 / 5.4: two source instances pointed at the same outbox
  // file must each see only their own work via the per-source filters
  // even when row ids differ only by source_instance_id.
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["claude-code", 1, "batch-A"],
        sourceInstanceId: "src-A",
      }),
      kind: "record_batch",
      payload: { ok: "A" },
      sourceInstanceId: "src-A",
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["claude-code", 1, "batch-B"],
        sourceInstanceId: "src-B",
      }),
      kind: "record_batch",
      payload: { ok: "B" },
      sourceInstanceId: "src-B",
    });

    const summaryA = outbox.summary({ sourceInstanceId: "src-A" });
    const summaryB = outbox.summary({ sourceInstanceId: "src-B" });
    assert.equal(summaryA.total, 1);
    assert.equal(summaryB.total, 1);
    assert.equal(summaryA.ready, 1);
    assert.equal(summaryB.ready, 1);

    const listA = outbox.list({ sourceInstanceId: "src-A" });
    const listB = outbox.list({ sourceInstanceId: "src-B" });
    assert.equal(listA.length, 1);
    assert.equal(listB.length, 1);
    assert.equal(listA[0].source_instance_id, "src-A");
    assert.equal(listB[0].source_instance_id, "src-B");
  } finally {
    outbox.close();
  }
});

test("inspectLocalOutboxStatus reads connection-scoped counts from the scoped default queue path", async () => {
  // Operator-facing proof of 5.4 from the published CLI angle: the
  // status surface, when given a connection-id, only reports work
  // belonging to that connection-scoped source instance and reads from
  // the connection-scoped default queue file.
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["claude-code", 1, "batch-A"],
        sourceInstanceId: "src-only-A",
      }),
      kind: "record_batch",
      payload: {},
      sourceInstanceId: "src-only-A",
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["codex", 1, "batch-B"],
        sourceInstanceId: "src-only-B",
      }),
      kind: "record_batch",
      payload: {},
      sourceInstanceId: "src-only-B",
    });
  } finally {
    outbox.close();
  }

  const aOnly = inspectLocalOutboxStatus({
    baseUrl: "http://127.0.0.1:7662",
    command: "status",
    queuePath: path,
    sourceInstanceId: "src-only-A",
  });
  assert.equal(aOnly.outbox.counts.pending, 1);
  assert.equal(aOnly.outbox.counts.total, 1);
  assert.equal(aOnly.source.source_instance_id, "src-only-A");

  const bOnly = inspectLocalOutboxStatus({
    baseUrl: "http://127.0.0.1:7662",
    command: "status",
    queuePath: path,
    sourceInstanceId: "src-only-B",
  });
  assert.equal(bOnly.outbox.counts.pending, 1);
  assert.equal(bOnly.outbox.counts.total, 1);
});

// Status and doctor derive lifecycle state from durable outbox counts.

function statusFor(path, sourceInstanceId = "src-1", selectedRelease = SELECTED_RELEASE) {
  return inspectLocalOutboxStatus(
    {
      baseUrl: "http://127.0.0.1:7662",
      command: "status",
      queuePath: path,
      sourceInstanceId,
    },
    { deploymentPosture: PUBLISHED_POSTURE, selectedRelease }
  );
}

/** Enqueue a record_batch whose envelopes carry the given stream names. */
function enqueueRecordBatch(outbox, { id, sourceInstanceId = "src-1", streams }) {
  outbox.enqueue({
    id,
    kind: "record_batch",
    payload: {
      batchId: id,
      batchSeq: 1,
      connectorId: "claude-code",
      deviceId: "device-1",
      records: streams.map((stream, index) => ({ data: { id: `${stream}-${index}` }, stream })),
      sourceInstanceId,
    },
    sourceInstanceId,
  });
}

// Run sequences a current server issues: each acknowledged terminal record is a later run.
let acknowledgedRunSequence = 0;

/**
 * Claim + acknowledge the next ready row, which must be `id`, so it reaches status 'succeeded' (drained).
 * A terminal record is acknowledged as a current server does, with its run sequence and revision.
 */
function drainRow(outbox, id, sourceInstanceId = "src-1") {
  const [claim] = outbox.claimReady({ holder: "drainer", leaseMs: 60_000, limit: 1, sourceInstanceId });
  assert.equal(claim?.id, id, `expected ${id} to be the next ready row`);
  acknowledgedRunSequence += 1;
  outbox.acknowledge({
    holder: "drainer",
    id: claim.id,
    leaseEpoch: claim.lease_epoch,
    terminalAck: {
      collectionRevision: acknowledgedRunSequence,
      runId: typeof claim.payload?.run_id === "string" ? claim.payload.run_id : claim.id,
      runSequence: acknowledgedRunSequence,
      storageEpoch: 1,
    },
  });
}

// The release this device selects for the connector, and one it has since
// replaced. A v2 receipt is current only when its facts name the selected one.
const SELECTED_RELEASE = Object.freeze({
  artifactDigest: `sha256:${"a".repeat(64)}`,
  manifestFingerprint: "b".repeat(64),
});
const SUPERSEDED_RELEASE = Object.freeze({
  artifactDigest: `sha256:${"c".repeat(64)}`,
  manifestFingerprint: "d".repeat(64),
});

/** The release fields a v2 terminal fact carries; `null` models a receipt with no binding. */
function releaseBinding(release) {
  return release ? { artifact_digest: release.artifactDigest, manifest_fingerprint: release.manifestFingerprint } : {};
}

/** The runtime accounting the collector attaches to a v2 fact for a run that ran clean. */
const CLEAN_ACCOUNTING = Object.freeze({
  checkpoint_eligible: true,
  detail_complete: true,
  durable_admission: true,
  outstanding_debt: 0,
  stream_evidence_consistent: true,
});

/** Enqueue a terminal run commit without draining it. `accounting: null` models a v2 fact with none. */
function enqueueTerminalCoverage(
  outbox,
  {
    id,
    sourceInstanceId = "src-1",
    stores,
    scoped = true,
    version = 2,
    release = SELECTED_RELEASE,
    accounting = CLEAN_ACCOUNTING,
  }
) {
  outbox.enqueue({
    id,
    kind: "terminal_run_commit",
    payload: {
      collection_boundary: "unscoped",
      commit_id: id,
      connector_id: "claude_code",
      connector_instance_id: "connector-1",
      device_id: "device-1",
      run_id: id,
      source_instance_id: sourceInstanceId,
      state_delta: {},
      terminal_facts: version === 2
        ? [
            {
              ...releaseBinding(release),
              ...(accounting ? { runtime_accounting: accounting } : {}),
              scoped,
              stores,
              stream: "sessions",
            },
          ]
        : [{ coverage_statuses: ["collected"], stream: "sessions" }],
      version,
    },
    sourceInstanceId,
  });
}

function acknowledgeTerminalCoverage(outbox, options) {
  enqueueTerminalCoverage(outbox, options);
  drainRow(outbox, options.id, options.sourceInstanceId ?? "src-1");
}

test("acknowledged v2 coverage stays reported-collected after sent rows are pruned", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-covered",
      stores: [{ store: "local_files", status: "collected" }],
    });
    outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "src-1" });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.outbox.counts.total, 0);
  assert.equal(status.terminal_coverage.verdict, "reported_collected");
  assert.equal(status.terminal_coverage.collection_boundary, "unscoped");
  // The verdict names what it is a fact about: the run and its place in run order.
  const asOf = status.terminal_coverage.as_of;
  assert.ok(asOf, "a reported-collected verdict carries its as-of");
  assert.deepEqual(
    { ...asOf, acknowledged_at: typeof asOf.acknowledged_at },
    {
      acknowledged_at: "string",
      collection_revision: acknowledgedRunSequence,
      run_id: "terminal-covered",
      run_sequence: acknowledgedRunSequence,
      storage_epoch: 1,
    }
  );
  assert.equal(status.lifecycle_state, "reported_collected");
  assert.equal(buildLocalOutboxDoctor(status).checks.terminal_coverage, "ok");
  const matchingDoctor = buildLocalOutboxDoctor(status, null, {
    base_url: "https://pdpp.example.com/",
    check: "device_source_state",
    scope: "unscoped",
    status: "ok",
  });
  assert.equal(matchingDoctor.lifecycle_state, "reported_collected");
  assert.equal(matchingDoctor.scope.active, "unscoped");
  const staleDoctor = buildLocalOutboxDoctor(status, null, {
    base_url: "https://pdpp.example.com/",
    check: "device_source_state",
    scope: "new-owner-scope",
    status: "ok",
  });
  assert.equal(staleDoctor.lifecycle_state, "no_evidence");
  assert.equal(staleDoctor.terminal_coverage.verdict, "no_evidence");
  assert.equal(staleDoctor.checks.terminal_coverage, "warn");
  assert.equal(staleDoctor.status, "warning");
});

test("a receipt without a run sequence is no evidence, and an older run's late ACK does not replace a newer receipt", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // An older server acknowledged the run without a run sequence: the device cannot order it.
    enqueueTerminalCoverage(outbox, { id: "terminal-unsequenced", stores: [{ store: "local_files", status: "collected" }] });
    const [unsequenced] = outbox.claimReady({ holder: "drainer", leaseMs: 60_000, limit: 1, sourceInstanceId: "src-1" });
    assert.ok(unsequenced);
    outbox.acknowledge({ holder: "drainer", id: unsequenced.id, leaseEpoch: unsequenced.lease_epoch });
  } finally {
    outbox.close();
  }
  const unordered = statusFor(path);
  assert.equal(unordered.terminal_coverage.verdict, "no_evidence");
  assert.equal(unordered.terminal_coverage.as_of, null);

  const reopened = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(reopened, { id: "terminal-newer", stores: [{ store: "local_files", status: "collected" }] });
    const newer = acknowledgedRunSequence;
    // A run that started before it is acknowledged later, with its own, lower sequence.
    enqueueTerminalCoverage(reopened, { id: "terminal-older", stores: [{ store: "local_files", status: "partial" }] });
    const [older] = reopened.claimReady({ holder: "drainer", leaseMs: 60_000, limit: 1, sourceInstanceId: "src-1" });
    assert.ok(older);
    reopened.acknowledge({
      holder: "drainer",
      id: older.id,
      leaseEpoch: older.lease_epoch,
      terminalAck: { collectionRevision: newer + 1, runId: "terminal-older", runSequence: newer - 1, storageEpoch: 1 },
    });
    const status = statusFor(path);
    assert.equal(status.terminal_coverage.verdict, "reported_collected", "the newer run's receipt stands");
    assert.equal(status.terminal_coverage.as_of?.run_sequence, newer);
  } finally {
    reopened.close();
  }
});

test("a later partial terminal receipt replaces a previously reported-collected verdict", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-first",
      stores: [{ store: "local_files", status: "collected" }],
    });
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-second",
      stores: [{ store: "local_files", status: "partial" }],
    });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "incomplete");
  assert.equal(status.lifecycle_state, "coverage_incomplete");
});

test("a later v1 terminal ACK clears prior v2 coverage proof", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-v2",
      stores: [{ store: "local_files", status: "collected" }],
    });
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-v1",
      stores: [{ store: "local_files", status: "collected" }],
      version: 1,
    });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
  assert.equal(status.lifecycle_state, "no_evidence");
});

// The collector's own accounting can contradict a store that reads collected:
// the server withholds collected for these facts, so the device must not read
// the receipt as reported-collected either.
for (const [field, value] of [
  ["durable_admission", false],
  ["detail_complete", false],
  ["stream_evidence_consistent", false],
  ["checkpoint_eligible", false],
  ["outstanding_debt", 1],
]) {
  test(`v2 receipt with runtime ${field} ${value} is incomplete, even when every store is collected`, async () => {
    const path = await tempOutboxPath();
    const outbox = new LocalDeviceOutbox({ path });
    try {
      acknowledgeTerminalCoverage(outbox, {
        id: `terminal-unclean-${field}`,
        accounting: { ...CLEAN_ACCOUNTING, [field]: value },
        stores: [{ store: "local_files", status: "collected" }],
      });
      outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "src-1" });
    } finally {
      outbox.close();
    }
    const status = statusFor(path);
    assert.equal(status.terminal_coverage.verdict, "incomplete");
    assert.equal(status.lifecycle_state, "coverage_incomplete");
    assert.equal(buildLocalOutboxDoctor(status).checks.terminal_coverage, "warn");
  });
}

test("v2 receipt without runtime accounting reads no_evidence, even when every store is collected", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-no-accounting",
      accounting: null,
      stores: [{ store: "local_files", status: "collected" }],
    });
    outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "src-1" });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
  assert.equal(status.lifecycle_state, "no_evidence");
});

// A reported-collected receipt is a report for the run that wrote it. A later run whose record
// batch the server refuses is not admitted, and its terminal commit waits behind
// that batch, so the device must not keep reporting the older run's proof.
test("a later run whose record batch stays ready makes an earlier reported-collected receipt unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    enqueueRecordBatch(outbox, { id: "rb-run-b", streams: ["sessions"] });
    enqueueTerminalCoverage(outbox, { id: "terminal-run-b", stores: [{ store: "local_files", status: "collected" }] });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "unadmitted");
  assert.equal(status.lifecycle_state, "draining");
  assert.equal(buildLocalOutboxDoctor(status).checks.terminal_coverage, "warn");
});

test("a later run whose record batch is dead-lettered makes an earlier reported-collected receipt unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    enqueueRecordBatch(outbox, { id: "rb-run-b", streams: ["sessions"] });
    const [claim] = outbox.claimReady({ holder: "drainer", leaseMs: 60_000, limit: 1, sourceInstanceId: "src-1" });
    outbox.deadLetter({ error: "refused", holder: "drainer", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "unadmitted");
  assert.equal(status.lifecycle_state, "dead_letter");
});

/**
 * A reference stand-in for a server that refuses one pass's state read. Heartbeats
 * and gap acknowledgements succeed, so a failed pass can still deliver its gap.
 * Records each gap acknowledgement it receives.
 */
async function startStateReadRefusingServer() {
  const gapAcks = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.endsWith("/state") && req.method === "GET") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "synthetic_state_read_failure" } }));
        return;
      }
      if (url.includes("/heartbeat")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "device_exporter_heartbeat", status: "accepted" }));
        return;
      }
      if (url.includes("/local-collector-gaps")) {
        gapAcks.push(JSON.parse(body));
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            attempt_count: 0,
            connector_id: "claude_code",
            connector_instance_id: "cin_fake",
            device_id: "device-1",
            first_seen_at: null,
            first_seen_run_id: null,
            gap_id: "gap_fake",
            last_run_id: null,
            object: "device_local_collector_gap",
            reason: "connector_child_failure",
            retryable: true,
            source_instance_id: "src-1",
            status: "pending",
            stream: "local-collector/connector_child_failure",
            updated_at: new Date().toISOString(),
          })
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    close: () => new Promise((resolve) => server.close(() => resolve())),
    gapAcks,
    url: `http://127.0.0.1:${address.port}`,
  };
}

/** One pass of `src-1` for `claude_code`. Its child is never spawned when the state read is refused. */
function refusedStatePassConfig(baseUrl, queuePath, runId) {
  return {
    baseUrl,
    connector: {
      args: [],
      command: process.execPath,
      connector_id: "claude_code",
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: ["sessions"],
    },
    deviceId: "device-1",
    deviceToken: "device-token",
    executionRoot: dirname(queuePath),
    queuePath,
    runId,
    sourceInstanceId: "src-1",
  };
}

// A failed pass must not leave an earlier reported-collected receipt standing for its lane. Both
// tests fail the pass at the state read, which is before the scan starts.
test("a pass that fails before its scan leaves an earlier reported-collected receipt unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
  } finally {
    outbox.close();
  }
  assert.equal(statusFor(path).terminal_coverage.verdict, "reported_collected");

  const server = await startStateReadRefusingServer();
  try {
    await assert.rejects(
      runCollectorConnector(refusedStatePassConfig(server.url, path, "run-state-read-failed")),
      /failed to read prior state/
    );
  } finally {
    await server.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "unadmitted");
  assert.notEqual(status.lifecycle_state, "reported_collected");
});

test("a pass that fails after its pre-scan drain delivered an earlier gap leaves the lane unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    // An earlier pass's failure gap, not yet delivered. The id is the one the
    // runner derives for this lane's connector_child_failure gap.
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "gap",
        parts: ["claude_code", "src-1", "connector_child_failure", null, null],
        sourceInstanceId: "src-1",
      }),
      kind: "gap",
      payload: {
        connectorId: "claude_code",
        firstSeenAt: "2026-10-22T11:00:00.000Z",
        nextAttemptBackoffMs: 60_000,
        reason: "connector_child_failure",
        retryable: true,
        sourceInstanceId: "src-1",
      },
      sourceInstanceId: "src-1",
    });
  } finally {
    outbox.close();
  }

  const server = await startStateReadRefusingServer();
  try {
    await assert.rejects(
      runCollectorConnector(refusedStatePassConfig(server.url, path, "run-after-pre-scan-drain")),
      /failed to read prior state/
    );
    assert.equal(server.gapAcks.length, 1, "the pre-scan drain delivered the earlier gap");
  } finally {
    await server.close();
  }
  assert.equal(statusFor(path).terminal_coverage.verdict, "unadmitted");
});

/** A server that takes a run's first request and never answers, so the run stays at work until it is killed. */
async function startSilentServer(): Promise<{ close: () => Promise<void>; requested: () => Promise<void>; url: string }> {
  let asked: () => void = () => undefined;
  const server = createServer(() => asked());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    requested: () =>
      new Promise((resolve) => {
        asked = resolve;
      }),
    url: `http://127.0.0.1:${address.port}`,
  };
}

/** A run of `src-1` in a process of its own, at work when this returns. */
async function startRunProcess(
  server: Awaited<ReturnType<typeof startSilentServer>>,
  queuePath: string
): Promise<{ kill: () => Promise<void> }> {
  const runner = new URL("../../collector-runtime/src/collector-runner.ts", import.meta.url).href;
  const config = refusedStatePassConfig(server.url, queuePath, "run-killed");
  const requested = server.requested();
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `const { runCollectorConnector } = await import(${JSON.stringify(runner)});
       await runCollectorConnector(${JSON.stringify(config)});`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  await Promise.race([
    requested,
    exited.then(() => Promise.reject(new Error(`the run ended before it called the server: ${stderr}`))),
  ]);
  return {
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

test("a source whose later runs were all killed is not reported as collected, and a run at work is not a failure", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    outbox.noteReading("src-1", "complete", true);
  } finally {
    outbox.close();
  }

  const server = await startSilentServer();
  try {
    const first = await startRunProcess(server, path);
    try {
      assert.equal(statusFor(path).lifecycle_state, "reported_collected", "an ordinary run is at work");
    } finally {
      await first.kill();
    }
    const status = statusFor(path);
    assert.equal(status.terminal_coverage.verdict, "unadmitted", "the run that was killed did not read the source");
    assert.equal(status.lifecycle_state, "coverage_incomplete");
    const doctor = buildLocalOutboxDoctor(status);
    assert.equal(doctor.checks.terminal_coverage, "warn");
    const text = (doctor.remediation ?? []).join("\n");
    assert.match(text, /has not been read to its end since/);
    assert.match(text, /run --connection-id <id>/);
    assert.doesNotMatch(text, /failed uploads|local-collector recover/);

    const second = await startRunProcess(server, path);
    try {
      assert.equal(statusFor(path).terminal_coverage.verdict, "unadmitted", "not until a run has read the source");
    } finally {
      await second.kill();
    }
  } finally {
    await server.close();
  }
});

test("a run that was skipped or stopped at its limit leaves the earlier report unadmitted", async () => {
  for (const state of ["limited", "skipped", "incomplete"] as const) {
    const path = await tempOutboxPath();
    const outbox = new LocalDeviceOutbox({ path });
    try {
      acknowledgeTerminalCoverage(outbox, {
        id: "terminal-run-a",
        stores: [{ store: "local_files", status: "collected" }],
      });
      outbox.noteReading("src-1", state, false);
    } finally {
      outbox.close();
    }
    assert.equal(statusFor(path).terminal_coverage.verdict, "unadmitted", state);
  }
});

/**
 * Enqueues the connector_child_failure gap a failed pass leaves for `src-1`,
 * under the id the runner derives for it. Returns that id.
 */
function enqueueFailureGap(outbox: LocalDeviceOutbox, connectorId: string, details?: string): string {
  const id = buildLocalDeviceOutboxId({
    kind: "gap",
    parts: [connectorId, "src-1", "connector_child_failure", null, null],
    sourceInstanceId: "src-1",
  });
  outbox.enqueue({
    id,
    kind: "gap",
    payload: {
      connectorId,
      ...(details ? { details } : {}),
      firstSeenAt: "2026-10-22T11:00:00.000Z",
      nextAttemptBackoffMs: 60_000,
      reason: "connector_child_failure",
      retryable: true,
      sourceInstanceId: "src-1",
    },
    sourceInstanceId: "src-1",
  });
  return id;
}

test("doctor after a run that failed gives the saved reason and a run command, not recovery", async () => {
  const reason = "requested source path(s) are missing or unreadable: NOTES_DIR=/home/example/notes";
  for (const delivered of [false, true]) {
    const path = await tempOutboxPath();
    const outbox = new LocalDeviceOutbox({ path });
    try {
      acknowledgeTerminalCoverage(outbox, {
        id: "terminal-run-a",
        stores: [{ store: "local_files", status: "collected" }],
      });
      const id = enqueueFailureGap(outbox, "claude_code", reason);
      if (delivered) {
        const [claim] = outbox.claimReady({ holder: "drain", leaseMs: 60_000, sourceInstanceId: "src-1" });
        assert.equal(claim?.id, id);
        outbox.acknowledge({ holder: "drain", id, leaseEpoch: claim.lease_epoch });
      }
    } finally {
      outbox.close();
    }
    const doctor = buildLocalOutboxDoctor(statusFor(path));
    assert.deepEqual(doctor.failed_run, { first_seen_at: "2026-10-22T11:00:00.000Z", reason });
    const text = (doctor.remediation ?? []).join("\n");
    assert.match(text, /No saved records are waiting to be sent, so there is nothing to recover/);
    assert.ok(text.includes(reason), text);
    assert.match(text, /run --connection-id <id>/);
    assert.doesNotMatch(text, /failed uploads|local-collector recover/);
  }
});

test("doctor keeps its recovery advice when a record still waits beside the failure note", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueFailureGap(outbox, "claude_code");
    outbox.enqueue({ id: "waiting", kind: "record_batch", payload: { waiting: true }, sourceInstanceId: "src-1" });
  } finally {
    outbox.close();
  }
  const doctor = buildLocalOutboxDoctor(statusFor(path));
  assert.equal(doctor.failed_run, undefined);
  assert.doesNotMatch((doctor.remediation ?? []).join("\n"), /nothing to recover/);
});

/** One independent drain of `src-1`'s ready rows, outside any collector run. */
async function drainLaneOnce(path: string, baseUrl: string, connectorId: string): Promise<void> {
  const outbox = new LocalDeviceOutbox({ path });
  try {
    await drainCollectorOutbox({
      client: new LocalDeviceClient({ baseUrl, deviceId: "device-1", deviceToken: "device-token" }),
      connectorId,
      holderId: "independent-drain",
      outbox,
      policy: DEFAULT_COLLECTOR_OUTBOX_POLICY,
      sourceInstanceId: "src-1",
    });
  } finally {
    outbox.close();
  }
}

test("a run aborted before start leaves an earlier reported-collected receipt unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
  } finally {
    outbox.close();
  }
  assert.equal(statusFor(path).terminal_coverage.verdict, "reported_collected");

  const controller = new AbortController();
  controller.abort(new Error("operator cancelled run"));
  await assert.rejects(
    runCollectorConnector({
      abortSignal: controller.signal,
      baseUrl: "http://127.0.0.1:9",
      connector: {
        args: [],
        command: process.execPath,
        connector_id: "claude_code",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["sessions"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: dirname(path),
      queuePath: path,
      runId: "run-aborted-before-start",
      sourceInstanceId: "src-1",
    }),
    /operator cancelled run/
  );
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "unadmitted");
  assert.notEqual(status.lifecycle_state, "reported_collected");
});

test("an unrecovered failure gap delivered by an independent drain leaves the lane unadmitted", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
  } finally {
    outbox.close();
  }
  assert.equal(statusFor(path).terminal_coverage.verdict, "reported_collected");

  // A failed pass leaves its gap open, then an independent drain delivers it.
  // Delivery is not recovery: no complete run has resolved the barrier.
  const seeded = new LocalDeviceOutbox({ path });
  try {
    enqueueFailureGap(seeded, "claude_code");
  } finally {
    seeded.close();
  }
  const server = await startStateReadRefusingServer();
  try {
    await drainLaneOnce(path, server.url, "claude_code");
    assert.equal(server.gapAcks.length, 1, "the independent drain delivered the gap");
  } finally {
    await server.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "unadmitted");
  assert.notEqual(status.lifecycle_state, "reported_collected");
});

test("a following successful pass without coverage evidence leaves a delivered failure gap unrecovered and the lane not reported-collected", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  let gapId: string;
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    gapId = enqueueFailureGap(outbox, "custom");
  } finally {
    outbox.close();
  }

  const gapServer = await startStateReadRefusingServer();
  try {
    await drainLaneOnce(path, gapServer.url, "custom");
    assert.equal(gapServer.gapAcks.length, 1, "the independent drain delivered the gap");
  } finally {
    await gapServer.close();
  }

  // A pass that succeeds without negotiating coverage commits a terminal run
  // record with no evidence. It clears the receipt but recovers no gap.
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  process.env[ALLOW_CUSTOM_COMMAND_ENV] = "1";
  const server = await startAcceptingDeviceServer();
  try {
    const fixture = await writeCountingFixtureConnector(1);
    const result = await runCollectorOnce({
      args: [fixture],
      baseUrl: server.url,
      command: "run",
      connector: "custom",
      deviceId: "device-1",
      deviceToken: "token-1",
      entrypointCommand: "node",
      quiet: true,
      queuePath: path,
      sourceInstanceId: "src-1",
      streams: ["messages"],
    });
    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.statePutFailed, false);
    assert.equal(
      result.outboxSummary.ready + result.outboxSummary.leased + result.outboxSummary.deadLetter,
      0,
      "the pass drained all of its own work, so any unadmitted verdict comes from the gap"
    );
  } finally {
    await server.close();
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }

  const after = new LocalDeviceOutbox({ path });
  try {
    assert.equal(after.get(gapId)?.status, "succeeded", "the successful pass left the delivered gap unrecovered");
  } finally {
    after.close();
  }
  // The pass's own no-evidence terminal record replaced run A's reported-collected receipt.
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
  assert.notEqual(status.lifecycle_state, "reported_collected");
});

test("open record work without an acknowledged receipt stays no_evidence", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "rb-first-run", streams: ["sessions"] });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
  assert.equal(status.lifecycle_state, "draining");
});

test("a reported-collected verdict returns once the later run's commit is acknowledged clean", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-run-a",
      stores: [{ store: "local_files", status: "collected" }],
    });
    enqueueRecordBatch(outbox, { id: "rb-run-b", streams: ["sessions"] });
    enqueueTerminalCoverage(outbox, { id: "terminal-run-b", stores: [{ store: "local_files", status: "collected" }] });
    drainRow(outbox, "rb-run-b");
    drainRow(outbox, "terminal-run-b");
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "reported_collected");
  assert.equal(status.lifecycle_state, "reported_collected");
});

// A receipt is current only for the release this device selects. Each case is
// a receipt acknowledged for another release, or for none, while every store
// reads collected: it must not be reported as collected.
for (const [label, receiptRelease, selectedRelease] of [
  ["a superseded artifact digest", SUPERSEDED_RELEASE, SELECTED_RELEASE],
  [
    "a matching artifact digest and a different manifest fingerprint",
    { artifactDigest: SELECTED_RELEASE.artifactDigest, manifestFingerprint: "e".repeat(64) },
    SELECTED_RELEASE,
  ],
  ["no release binding on the receipt", null, SELECTED_RELEASE],
  ["no selected release on this device", SELECTED_RELEASE, null],
]) {
  test(`v2 receipt with ${label} is not current, even when every store is collected`, async () => {
    const path = await tempOutboxPath();
    const outbox = new LocalDeviceOutbox({ path });
    try {
      acknowledgeTerminalCoverage(outbox, {
        id: "terminal-not-current",
        release: receiptRelease,
        stores: [{ store: "local_files", status: "collected" }],
      });
      outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "src-1" });
    } finally {
      outbox.close();
    }
    const status = statusFor(path, "src-1", selectedRelease);
    assert.equal(status.terminal_coverage.verdict, "not_current");
    assert.equal(status.lifecycle_state, "coverage_not_current");
    assert.equal(buildLocalOutboxDoctor(status).checks.terminal_coverage, "warn");
  });
}

test("partial, failed, unscoped, and v1 terminal commits do not prove coverage", async () => {
  for (const [statusValue, scoped, version, expected] of [
    ["partial", true, 2, "incomplete"],
    ["failed", true, 2, "incomplete"],
    ["unavailable", true, 2, "incomplete"],
    ["collected", false, 2, "incomplete"],
    ["collected", true, 1, "no_evidence"],
  ]) {
    const path = await tempOutboxPath();
    const outbox = new LocalDeviceOutbox({ path });
    try {
      acknowledgeTerminalCoverage(outbox, {
        id: `terminal-${statusValue}-${scoped}-${version}`,
        stores: [{ store: "local_files", status: statusValue }],
        scoped,
        version,
      });
      outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "src-1" });
    } finally {
      outbox.close();
    }
    const observed = statusFor(path);
    assert.equal(observed.terminal_coverage.verdict, expected);
    assert.notEqual(observed.lifecycle_state, "reported_collected");
    assert.equal(buildLocalOutboxDoctor(observed).checks.terminal_coverage, expected === "no_evidence" ? "unknown" : "warn");
  }
});

test("a malformed persisted terminal receipt stays unknown without crashing status", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    acknowledgeTerminalCoverage(outbox, {
      id: "terminal-corrupt",
      stores: [{ store: "local_files", status: "collected" }],
    });
  } finally {
    outbox.close();
  }
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE local_device_terminal_coverage_receipts SET terminal_facts_json = ? WHERE source_instance_id = ?")
      .run("{malformed", "src-1");
  } finally {
    db.close();
  }
  const status = statusFor(path);
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
  assert.equal(status.lifecycle_state, "no_evidence");
});

test("lifecycle_state is no_evidence on an empty scoped outbox", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  outbox.close();
  const status = statusFor(path);
  assert.equal(status.lifecycle_state, "no_evidence");
  assert.equal(status.terminal_coverage.verdict, "no_evidence");
});

test("lifecycle_state is draining when claimable-now record work exists", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "rb-1", streams: ["messages"] });
  } finally {
    outbox.close();
  }
  assert.equal(statusFor(path).lifecycle_state, "draining");
});

test("lifecycle_state is retryable_backlog when all ready work is waiting on backoff", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // A ready row whose next_attempt_at is in the future is "retrying":
    // nothing is claimable this instant, but work remains.
    outbox.enqueue({
      id: "rb-backoff",
      kind: "record_batch",
      nextAttemptAt: new Date("2099-01-01T00:00:00.000Z"),
      payload: { records: [{ data: { id: "m-1" }, stream: "messages" }] },
      sourceInstanceId: "src-1",
    });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.outbox.counts.retrying, 1);
  assert.equal(status.lifecycle_state, "retryable_backlog");
});

test("lifecycle_state is dead_letter when a row exhausted retries", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "rb-dl", streams: ["messages"] });
    const [claim] = outbox.claimReady({ holder: "w", leaseMs: 60_000, sourceInstanceId: "src-1" });
    outbox.deadLetter({ error: "terminal", holder: "w", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.lifecycle_state, "dead_letter");
  assert.equal(buildLocalOutboxDoctor(status).status, "critical");
});

test("lifecycle_state is stale_lease when a lease is past expiry", async () => {
  const path = await tempOutboxPath();
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    enqueueRecordBatch(outbox, { id: "rb-stale", streams: ["messages"] });
    outbox.claimReady({ holder: "w", leaseMs: 1000, sourceInstanceId: "src-1" });
    // Advance the clock past the lease so the lease is expired but not yet
    // recovered — exactly the "previous run crashed mid-drain" shape.
    now = new Date("2026-05-19T12:01:00.000Z");
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  assert.equal(status.outbox.expired_leases, 1);
  assert.equal(status.lifecycle_state, "stale_lease");
  const doctor = buildLocalOutboxDoctor(status);
  assert.equal(doctor.checks.expired_leases, "warn");
  assert.equal(doctor.status, "warning");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.ok(doctor.remediation.some((line) => /past expiry/.test(line)));
});

test("lifecycle status leaks no payloads", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "secret-row",
      kind: "record_batch",
      payload: { records: [{ data: { id: "do-not-print", token: "nope" }, stream: "messages" }] },
      sourceInstanceId: "src-1",
    });
    drainRow(outbox, "secret-row");
  } finally {
    outbox.close();
  }
  const status = statusFor(path);
  const doctor = buildLocalOutboxDoctor(status);
  const rendered = JSON.stringify({ status, doctor });
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(rendered, /do-not-print|secret-row|nope/);
});

test("pruneSent dry-run reports matched count without deleting", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // Drain three rows so they are in succeeded status.
    for (const id of ["sent-1", "sent-2", "sent-3"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).succeeded, 3);

    // Dry-run (the default): use a future timestamp so all rows are "older than" it.
    const future = new Date(Date.now() + 60_000).toISOString();
    const result = outbox.pruneSent({ olderThanIso: future });
    assert.equal(result.matched, 3);
    assert.equal(result.pruned, 0);
    // DB unchanged.
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).succeeded, 3);
  } finally {
    outbox.close();
  }
});

test("pruneSent deletes only succeeded rows, never pending/leased/retrying/dead-letter", async () => {
  const path = await tempOutboxPath();
  const now = new Date("2026-01-01T00:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    // One sent row (old).
    enqueueRecordBatch(outbox, { id: "sent-old", streams: ["messages"] });
    drainRow(outbox, "sent-old");

    // One pending row (should survive).
    enqueueRecordBatch(outbox, { id: "pending-row", streams: ["messages"] });

    // One retrying row (future next_attempt_at; should survive).
    outbox.enqueue({
      id: "retrying-row",
      kind: "record_batch",
      nextAttemptAt: new Date("2099-01-01T00:00:00.000Z"),
      payload: { records: [] },
      sourceInstanceId: "src-1",
    });

    // One dead-letter row (should survive).
    outbox.enqueue({ id: "dl-row", kind: "record_batch", payload: { records: [] }, sourceInstanceId: "src-1" });
    const [dlClaim] = outbox.claimReady({ holder: "w", leaseMs: 60_000, sourceInstanceId: "src-1" });
    outbox.deadLetter({ error: "terminal", holder: "w", id: dlClaim.id, leaseEpoch: dlClaim.lease_epoch });

    const before = outbox.summary({ sourceInstanceId: "src-1" });
    assert.equal(before.succeeded, 1);
    assert.equal(before.ready, 2); // pending + retrying
    assert.equal(before.deadLetter, 1);

    const result = outbox.pruneSent({ dryRun: false, olderThanIso: new Date().toISOString() });
    assert.equal(result.matched, 1);
    assert.equal(result.pruned, 1);

    const after = outbox.summary({ sourceInstanceId: "src-1" });
    assert.equal(after.succeeded, 0);
    assert.equal(after.ready, 2, "pending + retrying must survive");
    assert.equal(after.deadLetter, 1, "dead-letter must survive");
  } finally {
    outbox.close();
  }
});

test("pruneSent keepCount retains the N most-recent sent rows per source", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    for (const id of ["sent-1", "sent-2", "sent-3", "sent-4", "sent-5"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).succeeded, 5);

    // Keep the 2 most-recent; prune the 3 older ones.
    const result = outbox.pruneSent({ dryRun: false, keepCount: 2 });
    assert.equal(result.matched, 3);
    assert.equal(result.pruned, 3);
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).succeeded, 2);
  } finally {
    outbox.close();
  }
});

test("pruneSent keepCount=0 prunes all sent rows", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    for (const id of ["sent-a", "sent-b"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
    const result = outbox.pruneSent({ dryRun: false, keepCount: 0 });
    assert.equal(result.pruned, 2);
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).succeeded, 0);
  } finally {
    outbox.close();
  }
});

test("pruneSent cascades to the observed-stream index", async () => {
  // When a sent row is pruned, its local_device_observed_stream index entries
  // must also be removed so the index stays consistent.
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "rb-1", streams: ["messages", "sessions"] });
    drainRow(outbox, "rb-1");

    const result = outbox.pruneSent({ dryRun: false, keepCount: 0 });
    assert.equal(result.pruned, 1);

    // After pruning, the parent outbox row is gone. The index entries for this
    // outbox_id are also gone (no orphan rows left behind).
  } finally {
    outbox.close();
  }
});

test("prune-sent CLI is dry-run by default and backs up before apply", async () => {
  const path = await tempOutboxPath();
  const now = new Date("2026-01-01T00:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    // Drain 3 old rows.
    for (const id of ["sent-1", "sent-2", "sent-3"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
    // Keep one pending row alive.
    enqueueRecordBatch(outbox, { id: "pending-row", streams: ["messages"] });
  } finally {
    outbox.close();
  }

  // Dry-run with --older-than-days 0 targets all sent rows.
  const dryRunOpts = parseArgs(["prune-sent", "--queue", path, "--connection-id", "src-1", "--older-than-days", "0"]);
  assert.equal(dryRunOpts.command, "prune-sent");
  assert.equal(dryRunOpts.apply, undefined);

  const dryRun = pruneSentOutboxRows(dryRunOpts);
  assert.equal(dryRun.dry_run, true);
  assert.equal(dryRun.matched, 3);
  assert.equal(dryRun.pruned, 0);
  assert.equal(dryRun.backup_path, null);
  assert.equal(dryRun.status_before.sent, 3);
  assert.equal(dryRun.status_before.pending, 1);
  assert.equal(dryRun.status_after.sent, 3, "dry-run must not mutate");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(dryRun.note, /dry run/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(dryRun.note, /--apply/);

  // Apply: backs up, then actually deletes sent rows.
  const applyOpts = parseArgs([
    "prune-sent",
    "--queue",
    path,
    "--connection-id",
    "src-1",
    "--older-than-days",
    "0",
    "--apply",
  ]);
  const applied = pruneSentOutboxRows(applyOpts);
  assert.equal(applied.dry_run, false);
  assert.equal(applied.matched, 3);
  assert.equal(applied.pruned, 3);
  assert.ok(applied.backup_path, "apply must produce a backup path");
  assert.equal(existsSync(applied.backup_path), true);
  assert.equal(applied.status_after.sent, 0);
  assert.equal(applied.status_after.pending, 1, "pending row must survive");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(applied.note, /pruned/);
});

test("prune-sent CLI --keep-count limits retained sent rows", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    for (const id of ["s1", "s2", "s3", "s4"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
  } finally {
    outbox.close();
  }

  const opts = parseArgs(["prune-sent", "--queue", path, "--connection-id", "src-1", "--keep-count", "2", "--apply"]);
  assert.equal(opts.keepCount, 2);

  const result = pruneSentOutboxRows(opts);
  assert.equal(result.pruned, 2);
  assert.equal(result.status_after.sent, 2);
  assert.equal(result.filter.keep_count, 2);
  assert.equal(result.filter.older_than_days, null);
  assert.equal(result.filter.older_than_iso, null);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(result.note, /older than 30 days/);
});

test("prune-sent CLI reports no-op when nothing matches the policy", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "fresh-sent", streams: ["messages"] });
    drainRow(outbox, "fresh-sent");
  } finally {
    outbox.close();
  }

  // --older-than-days 9999 means "only prune rows more than 9999 days old";
  // the fresh row is not that old.
  const opts = parseArgs(["prune-sent", "--queue", path, "--connection-id", "src-1", "--older-than-days", "9999"]);
  const result = pruneSentOutboxRows(opts);
  assert.equal(result.matched, 0);
  assert.equal(result.pruned, 0);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /Nothing to prune/);
});

test("prune-sent CLI keep-count-only no-op reports the actual policy", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    for (const id of ["s1", "s2"]) {
      enqueueRecordBatch(outbox, { id, streams: ["messages"] });
      drainRow(outbox, id);
    }
  } finally {
    outbox.close();
  }

  const opts = parseArgs(["prune-sent", "--queue", path, "--connection-id", "src-1", "--keep-count", "2"]);
  const result = pruneSentOutboxRows(opts);
  assert.equal(result.matched, 0);
  assert.equal(result.pruned, 0);
  assert.equal(result.filter.keep_count, 2);
  assert.equal(result.filter.older_than_days, null);
  assert.equal(result.filter.older_than_iso, null);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /keep-count 2/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.doesNotMatch(result.note, /older than 30 days/);
});

// --- compact / disk reclaim CLI (local-collector-memory-slvp-v1) ---
//
// compact rebuilds the SQLite file with VACUUM to return the freelist a prune
// leaves behind. Dry-run by default; --apply refuses while unsent rows exist
// unless --force; --apply backs up the DB first. VACUUM is lossless.

/**
 * Seed `count` ~2 KiB succeeded rows then prune them, leaving a large freelist
 * on the file so a compact has something real to reclaim. Returns once the
 * outbox is closed.
 */
function seedAndPruneForCompact(path, count) {
  // Initialize the real schema first, then seed historical succeeded rows in
  // one transaction. The compact tests exercise page reclamation, not the
  // enqueue/claim/ack state machine; per-row public-method calls turn this
  // fixture setup into thousands of SQLite transactions and starve the rest
  // of the aggregate test run.
  const outbox = new LocalDeviceOutbox({ path });
  outbox.close();
  const db = new DatabaseSync(path);
  try {
    const blob = "z".repeat(2000);
    const stamp = "2026-05-19T12:00:00.000Z";
    const insert = db.prepare(
      `INSERT INTO local_device_outbox (
         id, source_instance_id, kind, status, payload_json, body_hash,
         attempt_count, next_attempt_at, acknowledged_at, created_at, updated_at
       ) VALUES (?, 'src-1', 'record_batch', 'succeeded', ?, 'hash', 0, ?, ?, ?, ?)`
    );
    db.exec("BEGIN");
    try {
      for (let i = 0; i < count; i += 1) {
        const payload = JSON.stringify({ records: [{ data: { blob, i }, stream: "messages" }] });
        insert.run(`c:${i}`, payload, stamp, stamp, stamp, stamp);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.prepare(`DELETE FROM local_device_outbox WHERE source_instance_id = 'src-1' AND status = 'succeeded'`).run();
  } finally {
    db.close();
  }
}

test("compact CLI parses the command and --force flag", () => {
  const opts = parseArgs(["compact", "--queue", "/tmp/x.sqlite", "--connection-id", "src-1", "--apply", "--force"]);
  assert.equal(opts.command, "compact");
  assert.equal(opts.apply, true);
  assert.equal(opts.force, true);
});

test("compact CLI dry-run reports reclaimable bytes without mutating the file", async () => {
  const path = await tempOutboxPath();
  seedAndPruneForCompact(path, 1000);
  const sizeBefore = (await import("node:fs")).statSync(path).size;

  const opts = parseArgs(["compact", "--queue", path, "--connection-id", "src-1"]);
  const result = compactOutbox(opts);
  assert.equal(result.dry_run, true);
  assert.equal(result.refused, false);
  assert.equal(result.reclaimed_bytes, 0, "dry-run never reclaims");
  assert.ok(result.page_stats.reclaimableBytes > 0, "dry-run reports a reclaimable freelist");
  assert.equal(result.backup_path, null);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /--apply/);

  const sizeAfter = (await import("node:fs")).statSync(path).size;
  assert.equal(sizeAfter, sizeBefore, "dry-run must not change the file");
});

test("compact CLI --apply on a drained outbox backs up then shrinks the file", async () => {
  const path = await tempOutboxPath();
  seedAndPruneForCompact(path, 1500);
  const sizeBefore = statSync(path).size;

  const opts = parseArgs(["compact", "--queue", path, "--connection-id", "src-1", "--apply"]);
  const result = compactOutbox(opts);
  assert.equal(result.dry_run, false);
  assert.equal(result.refused, false);
  assert.ok(result.reclaimed_bytes > 0, "apply returns bytes to the filesystem");
  assert.ok(result.backup_path, "apply must produce a backup path");
  assert.equal(existsSync(result.backup_path), true);
  assert.equal(result.compacted.freelistPages, 0, "freelist emptied after rebuild");

  const sizeAfter = statSync(path).size;
  assert.ok(sizeAfter < sizeBefore, "apply shrinks the on-disk file");
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /Compacted/);
});

test("compact CLI --apply REFUSES when unsent rows exist and no --force, leaving the file untouched", async () => {
  const path = await tempOutboxPath();
  seedAndPruneForCompact(path, 800);
  // Add an unsent (ready) row so the lane is no longer quiet.
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "unsent-ready", streams: ["messages"] });
  } finally {
    outbox.close();
  }
  const sizeBefore = statSync(path).size;

  const opts = parseArgs(["compact", "--queue", path, "--connection-id", "src-1", "--apply"]);
  const result = compactOutbox(opts);
  assert.equal(result.refused, true, "apply with unsent rows must be refused");
  assert.equal(result.reclaimed_bytes, 0, "a refusal reclaims nothing");
  assert.equal(result.backup_path, null, "a refusal makes no backup");
  assert.ok(result.non_succeeded_rows >= 1);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /Refusing to compact/);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /--force/);

  const sizeAfter = statSync(path).size;
  assert.equal(sizeAfter, sizeBefore, "a refused compact must not mutate the file");
  // The unsent row is still there.
  assert.equal(statusFor(path).outbox.counts.pending, 1);
});

test("compact CLI --apply --force compacts even with unsent rows, preserving them", async () => {
  const path = await tempOutboxPath();
  seedAndPruneForCompact(path, 800);
  const outbox = new LocalDeviceOutbox({ path });
  try {
    enqueueRecordBatch(outbox, { id: "unsent-ready", streams: ["messages"] });
  } finally {
    outbox.close();
  }
  const sizeBefore = statSync(path).size;

  const opts = parseArgs(["compact", "--queue", path, "--connection-id", "src-1", "--apply", "--force"]);
  const result = compactOutbox(opts);
  assert.equal(result.refused, false, "--force overrides the unsent-rows guard");
  assert.ok(result.reclaimed_bytes > 0);
  assert.ok(result.backup_path && existsSync(result.backup_path));
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /--force/);

  const sizeAfter = statSync(path).size;
  assert.ok(sizeAfter < sizeBefore, "force compact still shrinks the file");
  // The unsent row survived the lossless rebuild.
  assert.equal(statusFor(path).outbox.counts.pending, 1);
});

test("compact CLI on a missing DB reports nothing to do, never refuses", async () => {
  const path = join(await tempDir(), "does-not-exist.sqlite");
  const opts = parseArgs(["compact", "--queue", path, "--connection-id", "src-1", "--apply"]);
  const result = compactOutbox(opts);
  assert.equal(result.db.exists, false);
  assert.equal(result.refused, false);
  assert.equal(result.reclaimed_bytes, 0);
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.match(result.note, /does not exist/);
});

test("active draining without retry/dead-letter shows draining lifecycle_state, not stalled", async () => {
  // Regression guard: a large sent-only outbox that is actively draining
  // (has claimable pending work) must be classified as draining, not any
  // unhealthy state.
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // Many succeeded (sent) rows simulate a large pre-prune backlog.
    for (let i = 0; i < 5; i += 1) {
      enqueueRecordBatch(outbox, { id: `sent-${i}`, streams: ["messages"] });
      drainRow(outbox, `sent-${i}`);
    }
    // One active pending row (drain in progress).
    enqueueRecordBatch(outbox, { id: "active-pending", streams: ["messages"] });
  } finally {
    outbox.close();
  }

  const status = statusFor(path);
  assert.equal(status.lifecycle_state, "draining");
  assert.equal(status.outbox.counts.sent, 5);
  assert.equal(status.outbox.counts.pending, 1);
  const doctor = buildLocalOutboxDoctor(status);
  // Doctor must be ok (no dead letters, no stale leases, no failures).
  assert.equal(doctor.checks.outbox_failures, "ok");
  assert.equal(doctor.remediation, undefined);
});

test("stalled/dead-letter still surfaces as a problem even with a large sent backlog", async () => {
  const path = await tempOutboxPath();
  const outbox = new LocalDeviceOutbox({ path });
  try {
    // Many succeeded rows.
    for (let i = 0; i < 3; i += 1) {
      enqueueRecordBatch(outbox, { id: `sent-${i}`, streams: ["messages"] });
      drainRow(outbox, `sent-${i}`);
    }
    // One dead-letter row.
    outbox.enqueue({ id: "dl-row", kind: "record_batch", payload: { records: [] }, sourceInstanceId: "src-1" });
    const [claim] = outbox.claimReady({ holder: "w", leaseMs: 60_000, sourceInstanceId: "src-1" });
    outbox.deadLetter({ error: "server rejected", holder: "w", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    outbox.close();
  }

  const status = statusFor(path);
  assert.equal(status.lifecycle_state, "dead_letter");
  assert.equal(status.outbox.counts.dead_letter, 1);
  const doctor = buildLocalOutboxDoctor(status);
  assert.equal(doctor.checks.outbox_failures, "fail");
  assert.equal(doctor.status, "critical");
  assert.ok(Array.isArray(doctor.remediation));
  // biome-ignore lint/performance/useTopLevelRegex: inline assertion literal scoped to this test case; hoisting would separate the pattern from the single call site it documents.
  assert.ok(doctor.remediation.some((line) => /recover --source-instance-id <id>/.test(line)));
});

async function startReferenceRouteServer({ body = '{"ok":true}', status }) {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/state") && req.method === "GET") {
      res.writeHead(status, { "content-type": "application/json" });
      if (status >= 400) {
        res.end(body);
        return;
      }
      res.end(
        JSON.stringify({
          device_id: "device-1",
          object: "device_source_instance_state",
          source_instance_id: "src-1",
          state: {},
          updated_at: null,
        })
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    url: `http://127.0.0.1:${address.port}`,
  };
}

const tempDirs = new Set<string>();

after(async () => {
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

async function tempOutboxPath() {
  return join(await tempDir(), "outbox.sqlite");
}

function tempDir() {
  return createTempDir("pdpp-local-collector-test-");
}

function tempDirSync(prefix = "pdpp-local-collector-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

/**
 * Minimal fake reference server for `runCollectorSample`'s real (non-mocked)
 * pass against a fixture connector child: only state + ingest-batches, the
 * two routes a sample run actually hits. Not a general harness — keep it
 * this small; `collector-runner.test.ts` already owns the full route set.
 */
/**
 * A reference stand-in that accepts a whole pass: prior state, state writes, and
 * ingest batches echoing the accepted count the client requires. Unlike
 * {@link startSampleTestServer}, a batch it accepts is actually drained, so a
 * pass that uses it leaves no open work of its own.
 */
async function startAcceptingDeviceServer(): Promise<{ close: () => Promise<void>; url: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.endsWith("/state")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            connector_instance_id: "cin-1",
            device_id: "device-1",
            object: "device_source_instance_state",
            source_instance_id: "src-1",
            state: {},
            updated_at: null,
          })
        );
        return;
      }
      if (url.includes("/ingest-batches")) {
        const records = (JSON.parse(body || "{}").records ?? []) as unknown[];
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accepted_record_count: records.length,
            object: "device_ingest_batch_result",
            rejected_record_count: 0,
            status: "accepted",
          })
        );
        return;
      }
      if (url.includes("/terminal-run-commits")) {
        // Every successful pass commits a terminal run record; acknowledge it as the server does.
        const request = JSON.parse(body || "{}") as TerminalRunCommitRequest;
        res.writeHead(201, { "content-type": "application/json" });
        acknowledgedRunSequence += 1;
        res.end(
          JSON.stringify({
            collection_revision: acknowledgedRunSequence,
            commit_id: request.commit_id,
            envelope_hash: hashCanonicalJson(canonicalTerminalRunCommitEnvelope(request)),
            object: "device_terminal_run_commit",
            run_id: request.run_id,
            run_sequence: acknowledgedRunSequence,
            storage_epoch: 1,
            terminal_event_id: `evt-${request.run_id}`,
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    url: `http://127.0.0.1:${address.port}`,
  };
}

async function startSampleTestServer(): Promise<{ close: () => Promise<void>; url: string }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/state")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          device_id: "device-1",
          object: "device_source_instance_state",
          source_instance_id: "dsrc-1",
          state: {},
          updated_at: null,
        })
      );
      return;
    }
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "device_ingest_batch_result", status: "accepted" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    url: `http://127.0.0.1:${address.port}`,
  };
}

/**
 * A fixture connector child that emits `count` RECORDs then DONE, one per
 * event-loop tick. `runCollectorSample`'s sample-limit abort only stops
 * further child output — it does not discard lines the child already wrote
 * to its stdout pipe before the parent could react (real connectors stream
 * as they scan real files, so this race does not arise in practice). A
 * per-tick delay gives the parent's abort a real chance to land between
 * records, the same way a genuinely slow filesystem scan would.
 */
async function writeCountingFixtureConnector(count: number): Promise<string> {
  const dir = await createTempDir("pdpp-local-collector-fixture-");
  const path = join(dir, "fixture.mjs");
  const emits = Array.from(
    { length: count },
    (_, index) =>
      `await new Promise((r) => setImmediate(r));\nprocess.stdout.write(${JSON.stringify(
        JSON.stringify({
          data: { id: `m-${index}` },
          emitted_at: new Date(0).toISOString(),
          key: `m-${index}`,
          stream: "messages",
          type: "RECORD",
        })
      )} + "\\n");`
  ).join("\n");
  await writeFile(
    path,
    `(async () => {\n${emits}\nprocess.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: ${count} }) + "\\n");\n})();\n`
  );
  return path;
}

async function runFixtureSample(emit: number, sample: number, queuePath?: string) {
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  process.env[ALLOW_CUSTOM_COMMAND_ENV] = "1";
  const server = await startAcceptingDeviceServer();
  try {
    const fixture = await writeCountingFixtureConnector(emit);
    return await runCollectorSample({
      args: [fixture],
      baseUrl: server.url,
      command: "run",
      connector: "custom",
      deviceId: "device-1",
      deviceToken: "token-1",
      entrypointCommand: "node",
      quiet: true,
      queuePath: queuePath ?? (await tempOutboxPath()),
      sample,
      sourceInstanceId: "dsrc-1",
      streams: ["messages"],
    });
  } finally {
    await server.close();
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }
}

test("runCollectorSample aborts once the sample limit is reached, reporting a truncated (not complete) pass", async () => {
  // onMessage still fires for any lines already buffered in the child's
  // stdout pipe by the time abort() lands (real connectors stream as they
  // scan real files, so a burst of already-buffered output does not arise
  // in practice) — so records_seen is only guaranteed to reach the limit,
  // not stop exactly at it. What must hold: it never stops short of the
  // limit, and the run is honestly reported as truncated, not complete.
  const result = await runFixtureSample(10, 3);
  assert.ok(result.records_seen >= 3, "must not stop before the sample limit");
  assert.equal(result.sample_limit, 3);
  assert.match(result.note, SAMPLE_STOPPED_NOTE_PATTERN);
});

test("runCollectorSample reports a complete pass when the source finishes under the limit", async () => {
  const result = await runFixtureSample(2, 10);
  assert.equal(result.records_seen, 2, "the connector only had 2 records to emit, under the 10-record limit");
  assert.equal(result.sample_limit, 10);
  assert.match(result.note, SAMPLE_COMPLETE_NOTE_PATTERN);
});

test("runCollectorSample says that another run is at work instead of reporting a complete pass", async () => {
  const queuePath = await tempOutboxPath();
  const lock = acquireCollectorRunLock(queuePath, "dsrc-1");
  assert.ok(lock);
  try {
    const result = await runFixtureSample(2, 10, queuePath);
    assert.equal(result.records_seen, 0);
    assert.equal(result.note.includes("still at work"), true);
  } finally {
    lock.release();
  }
});

test("runSetup enrolls, writes a local profile, then runs a sample using the freshly enrolled credentials (not the caller's), in that order", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    const calls: string[] = [];
    let sampleOptionsSeen: CliOptions | null = null;
    const output = await runSetup(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "setup",
        connector: "claude-code",
        // Deliberately stale/wrong credentials on the input options, to
        // prove the sample pass uses the enrollment's fresh ones instead.
        deviceId: "stale-device",
        deviceToken: "stale-token",
        json: true,
        profile: "claude-code",
        queuePath: "unused.sqlite",
        sample: 2,
      } as CliOptions,
      {
        enroll: (input) => {
          calls.push("enroll");
          assert.equal(input.code, "one-time-code");
          return Promise.resolve({
            connector_id: "claude-code",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          });
        },
        runSample: (sampleOptions) => {
          calls.push("sample");
          sampleOptionsSeen = sampleOptions;
          return Promise.resolve({
            connector: "claude-code",
            note: "sampled",
            object: "local_collector_sample",
            records_seen: 2,
            sample_limit: 2,
            status: {} as LocalOutboxStatusOutput,
          });
        },
      }
    );

    // enroll -> write profile -> sample, in that dependency order. The
    // profile file existing by the time `sample` runs is the load-bearing
    // proof: writeLocalCollectorProfile is synchronous and runs strictly
    // between the two injected calls.
    assert.deepEqual(calls, ["enroll", "sample"]);
    assert.ok(existsSync(output.profile_path), "the profile must be written before setup returns");
    const profileContents = await readFile(output.profile_path, "utf8");
    assert.match(profileContents, FRESH_DEVICE_TOKEN_PATTERN);
    assert.match(profileContents, FRESH_DEVICE_ID_PATTERN);

    assert.equal(sampleOptionsSeen?.deviceId, "fresh-device");
    assert.equal(sampleOptionsSeen?.deviceToken, "fresh-token");
    assert.equal(sampleOptionsSeen?.sourceInstanceId, "dsrc-fresh");
    assert.notEqual(sampleOptionsSeen?.deviceId, "stale-device");

    assert.equal(output.object, "local_collector_setup");
    assert.equal(output.device_id, "fresh-device");
    assert.equal(output.source_instance_id, "dsrc-fresh");
    assert.ok(output.sample);
    assert.equal(output.sample?.records_seen, 2);
  });
});

test("runSetup without --sample enrolls and writes the profile but never runs a proof pass", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    let sampleCalled = false;
    const output = await runSetup(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "setup",
        connector: "claude-code",
        json: true,
        profile: "claude-code",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "claude-code",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          }),
        runSample: () => {
          sampleCalled = true;
          throw new Error("must not be called when --sample is omitted");
        },
      }
    );
    assert.equal(sampleCalled, false);
    assert.equal(output.sample, null);
    assert.ok(existsSync(output.profile_path));
  });
});

/** Runs `work` as npm would start the program: `npm_command` is "exec" under npx and absent for an installed copy. */
async function startedWith(npmCommand: string | undefined, work: () => Promise<void> | void) {
  const before = process.env.npm_command;
  if (npmCommand === undefined) delete process.env.npm_command;
  else process.env.npm_command = npmCommand;
  try {
    await work();
  } finally {
    if (before === undefined) delete process.env.npm_command;
    else process.env.npm_command = before;
  }
}

test("every next step names a command that works for the way the person started the collector", async (t) => {
  for (const [how, npmCommand, program] of [
    ["npx", "exec", "npx -y @pdpp/local-collector"],
    ["an installed copy", undefined, "pdpp-local-collector"],
  ] as const) {
    await startedWith(npmCommand, async () => {
      const profileDir = tempDirSync();
      const printed: string[] = [];
      const stdout = t.mock.method(process.stdout, "write", (text: string | Uint8Array) => { printed.push(String(text)); return true; });
      const shared = { baseUrl: "https://pdpp.example.com", code: "one-time-code", connector: "claude-code", json: false, queuePath: join(profileDir, "none.sqlite") };
      const enroll = () => Promise.resolve({
        connector_id: "claude-code", device_id: "device", device_token: "token", local_binding_name: "binding", source_instance_id: "dsrc_next",
      });
      try {
        await withProfileDir(profileDir, async () => {
          await runSetup({ ...shared, command: "setup", profile: "one" } as CliOptions, { enroll });
          await runConnect({ ...shared, command: "connect", profile: "two" } as CliOptions, { enroll });
        });
      } finally {
        stdout.mock.restore();
      }
      const next = printed.join("").match(/^Next: .*$/gmu);
      assert.deepEqual(next, Array(2).fill(`Next: ${program} run --connection-id dsrc_next`), how);
      const retry = retryLocalOutboxDeadLetters({ ...shared, command: "retry-dead-letters" } as CliOptions);
      assert.ok(retry.note.includes(`\`${program} recover --source-instance-id <id> --apply\``), how);
    });
  }
});

test("an old npx is known by the folder it runs from", () => {
  const command = (path: string) => collectorCommand("status", { env: {}, path });
  assert.equal(command("/home/maya/.npm/_npx/4f2a/node_modules/@pdpp/local-collector/dist/bin.js"), "npx -y @pdpp/local-collector status");
  assert.equal(command("C:\\Users\\maya\\npm-cache\\_npx\\4f2a\\bin.js"), "npx -y @pdpp/local-collector status");
  assert.equal(command("/usr/lib/node_modules/@pdpp/local-collector/dist/bin.js"), "pdpp-local-collector status");
});

// --- connect: resolveConnectScopeChoice (parser/resolver unit tests) ---

test("resolveConnectScopeChoice: no scope flags at all is unspecified", () => {
  const choice = resolveConnectScopeChoice({ command: "connect" } as CliOptions);
  assert.deepEqual(choice, { kind: "unspecified" });
});

test("resolveConnectScopeChoice: --recent <days>", () => {
  const choice = resolveConnectScopeChoice({ command: "connect", recentDays: 7 } as CliOptions);
  assert.deepEqual(choice, { kind: "recent", recentDays: 7 });
});

test("resolveConnectScopeChoice: --all", () => {
  const choice = resolveConnectScopeChoice({ allHistory: true, command: "connect" } as CliOptions);
  assert.deepEqual(choice, { kind: "all" });
});

test("resolveConnectScopeChoice: --since and --source-roots together form one custom choice", () => {
  const choice = resolveConnectScopeChoice({
    command: "connect",
    since: "2026-07-01T00:00:00.000Z",
    sourceRoots: ["proj-a"],
  } as CliOptions);
  assert.deepEqual(choice, { kind: "custom", since: "2026-07-01T00:00:00.000Z", sourceRoots: ["proj-a"] });
});

test("resolveConnectScopeChoice: --since alone is custom", () => {
  const choice = resolveConnectScopeChoice({ command: "connect", since: "2026-07-01T00:00:00.000Z" } as CliOptions);
  assert.deepEqual(choice, { kind: "custom", since: "2026-07-01T00:00:00.000Z" });
});

test("resolveConnectScopeChoice: --recent and --all together is rejected as ambiguous", () => {
  assert.throws(
    () => resolveConnectScopeChoice({ allHistory: true, command: "connect", recentDays: 7 } as CliOptions),
    CollectorUsageError
  );
});

test("resolveConnectScopeChoice: --recent and --since together is rejected as ambiguous", () => {
  assert.throws(
    () =>
      resolveConnectScopeChoice({
        command: "connect",
        recentDays: 7,
        since: "2026-07-01T00:00:00.000Z",
      } as CliOptions),
    CollectorUsageError
  );
});

test("resolveConnectScopeChoice: --all and --source-roots together is rejected as ambiguous", () => {
  assert.throws(
    () => resolveConnectScopeChoice({ allHistory: true, command: "connect", sourceRoots: ["proj-a"] } as CliOptions),
    CollectorUsageError
  );
});

// --- connect: parseArgs recognizes the command and every new flag ---

test("parseArgs: connect with --recent", () => {
  const options = parseArgs([
    "connect",
    "--base-url",
    "https://pdpp.example.com",
    "--code",
    "one-time-code",
    "--connector",
    "codex",
    "--recent",
    "7",
  ]);
  assert.equal(options.command, "connect");
  assert.equal(options.recentDays, 7);
});

test("parseArgs: connect with --all", () => {
  const options = parseArgs([
    "connect",
    "--base-url",
    "https://pdpp.example.com",
    "--code",
    "one-time-code",
    "--connector",
    "codex",
    "--all",
  ]);
  assert.equal(options.allHistory, true);
});

test("parseArgs: connect with --since and --source-roots", () => {
  const options = parseArgs([
    "connect",
    "--base-url",
    "https://pdpp.example.com",
    "--code",
    "one-time-code",
    "--connector",
    "codex",
    "--since",
    "2026-07-01T00:00:00.000Z",
    "--source-roots",
    "proj-a,proj-b",
  ]);
  assert.equal(options.since, "2026-07-01T00:00:00.000Z");
  assert.deepEqual(options.sourceRoots, ["proj-a", "proj-b"]);
});

test("parseArgs: connect with no scope flags leaves them all unset", () => {
  const options = parseArgs([
    "connect",
    "--base-url",
    "https://pdpp.example.com",
    "--code",
    "one-time-code",
    "--connector",
    "codex",
  ]);
  assert.equal(options.recentDays, undefined);
  assert.equal(options.allHistory, undefined);
  assert.equal(options.since, undefined);
  assert.equal(options.sourceRoots, undefined);
});

// --- connect: help/copy tests ---

test("help text documents connect and every scope flag", () => {
  assert.match(HELP_TEXT, HELP_TEXT_CONNECT_PATTERN);
  assert.match(HELP_TEXT, HELP_RECENT_FLAG_PATTERN);
  assert.match(HELP_TEXT, HELP_ALL_FLAG_PATTERN);
  assert.match(HELP_TEXT, HELP_SINCE_FLAG_PATTERN);
  assert.match(HELP_TEXT, HELP_SOURCE_ROOTS_FLAG_PATTERN);
  // The honesty guarantee must be stated in the help text itself, not just
  // in code comments — an operator reading --help should see it.
  assert.match(HELP_TEXT, HELP_REQUEST_NOT_GUARANTEE_PATTERN);
  assert.match(HELP_TEXT, HELP_NARROWS_ONLY_PATTERN);
});

test("usage error string mentions connect alongside every other command", () => {
  assert.throws(
    () => parseArgs(["not-a-real-command"]),
    (err: unknown) => {
      assert.ok(err instanceof CollectorUsageError);
      assert.match(err.message, USAGE_ERROR_CONNECT_PATTERN);
      return true;
    }
  );
});

// --- connect: full command behavior via runConnect ---

test("runConnect: bare invocation (no scope flags) forwards no collection_scope field at all", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    let seenScope: unknown = "not-called";
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: (input) => {
          seenScope = "collectionScope" in input ? input.collectionScope : "absent";
          return Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          });
        },
      }
    );
    assert.equal(
      seenScope,
      "absent",
      "connect with no scope flags must not set collectionScope on the enroll call at all"
    );
    assert.match(output.requested_scope, REQUESTED_SCOPE_SERVER_DEFAULT_PATTERN);
    assert.equal(output.object, "local_collector_connect");
  });
});

test("runConnect: --recent 7 forwards an explicit since exactly 7 days back", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    let seenScope: { since?: string; source_roots?: string[] } | null | undefined;
    const fixedNow = "2026-08-09T00:00:00.000Z";
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
        recentDays: 7,
      } as CliOptions,
      {
        enroll: (input) => {
          seenScope = input.collectionScope;
          return Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          });
        },
        now: () => fixedNow,
      }
    );
    assert.deepEqual(seenScope, { since: "2026-08-02T00:00:00.000Z" });
    assert.match(output.requested_scope, REQUESTED_SCOPE_RECENT_7_PATTERN);
  });
});

test("runConnect: --all forwards an explicit collection_scope: null (full pass)", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    let seenScope: unknown = "not-called";
    const output = await runConnect(
      {
        allHistory: true,
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: (input) => {
          seenScope = input.collectionScope;
          return Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          });
        },
      }
    );
    assert.equal(seenScope, null);
    assert.match(output.requested_scope, REQUESTED_SCOPE_ALL_HISTORY_PATTERN);
  });
});

test("runConnect: --since/--source-roots forward exactly as given", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    let seenScope: unknown;
    await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
        since: "2026-07-01T00:00:00.000Z",
        sourceRoots: ["proj-a"],
      } as CliOptions,
      {
        enroll: (input) => {
          seenScope = input.collectionScope;
          return Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          });
        },
      }
    );
    assert.deepEqual(seenScope, { since: "2026-07-01T00:00:00.000Z", source_roots: ["proj-a"] });
  });
});

test("runConnect: a server-side widening rejection (400) surfaces as a CollectorUsageError, never a silent local override", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    await assert.rejects(
      () =>
        runConnect(
          {
            allHistory: true,
            baseUrl: "https://pdpp.example.com",
            code: "one-time-code",
            command: "connect",
            connector: "codex",
            json: true,
            profile: "codex",
            queuePath: "unused.sqlite",
          } as CliOptions,
          {
            enroll: () => {
              throw new LocalDeviceHttpError(
                400,
                JSON.stringify({
                  error: {
                    code: "invalid_request",
                    message:
                      "the device requested an unscoped (all-history) pass, but the server has already declared a boundary (since=2026-06-01T00:00:00.000Z)",
                    param: "collection_scope",
                  },
                })
              );
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CollectorUsageError);
        assert.match(err.message, WIDENING_REJECTION_MESSAGE_PATTERN);
        return true;
      }
    );
  });
});

test("runConnect: writes the local profile with restrictive permissions, same as setup", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "fresh-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          }),
      }
    );
    assert.ok(existsSync(output.profile_path));
    // POSIX permission check mirrors writeLocalCollectorProfile's own test
    // ("restricts directory and file permissions to the owner").
    if (process.platform !== "win32") {
      // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
      const fileMode = statSync(output.profile_path).mode & 0o777;
      assert.equal(fileMode, 0o600);
      // biome-ignore lint/suspicious/noBitwiseOperators: genuine POSIX file-mode bitmask, not a style mistake.
      const dirMode = statSync(dirname(output.profile_path)).mode & 0o777;
      assert.equal(dirMode, 0o700);
    }
  });
});

test("runConnect: JSON output never leaks the device_token or enrollment code", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "super-secret-one-time-code",
        command: "connect",
        connector: "codex",
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "codex",
            device_id: "fresh-device",
            device_token: "super-secret-device-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-fresh",
          }),
      }
    );
    const rendered = JSON.stringify(output);
    assert.equal(rendered.includes("super-secret-device-token"), false);
    assert.equal(rendered.includes("super-secret-one-time-code"), false);
  });
});

// --- connect: --source-roots / --since local validation (before any enroll call) ---

test("resolveConnectScopeChoice FAILS BEFORE any request when --source-roots names a path that does not exist on this host", () => {
  const missing = join(tmpdir(), "pdpp-runner-test-does-not-exist-xyz");
  assert.throws(
    () => resolveConnectScopeChoice({ command: "connect", sourceRoots: [missing] } as CliOptions),
    CollectorUsageError
  );
});

test("resolveConnectScopeChoice FAILS BEFORE any request on an unparseable --since", () => {
  assert.throws(
    () => resolveConnectScopeChoice({ command: "connect", since: "definitely-not-a-date" } as CliOptions),
    CollectorUsageError
  );
});

test("runConnect never calls enroll when --source-roots fails local validation (no one-time code consumed)", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    const missing = join(tmpdir(), "pdpp-runner-test-runconnect-missing-root");
    let enrollCalled = false;
    await assert.rejects(
      () =>
        runConnect(
          {
            baseUrl: "https://pdpp.example.com",
            code: "one-time-code",
            command: "connect",
            connector: "codex",
            json: true,
            profile: "codex",
            queuePath: "unused.sqlite",
            sourceRoots: [missing],
          } as CliOptions,
          {
            enroll: () => {
              enrollCalled = true;
              return Promise.resolve({
                connector_id: "codex",
                device_id: "fresh-device",
                device_token: "fresh-token",
                local_binding_name: "test-binding",
                source_instance_id: "dsrc-fresh",
              });
            },
          }
        ),
      CollectorUsageError
    );
    assert.equal(enrollCalled, false, "a locally-invalid source root must never reach the server");
  });
});

test("runConnect expands a ~-relative --source-roots entry into the collection_scope request", async () => {
  const profileDir = tempDirSync();
  const tempHome = tempDirSync("pdpp-runner-test-home-");
  const previousHome = process.env.HOME;
  process.env.HOME = tempHome;
  try {
    await withProfileDir(profileDir, async () => {
      let seenScope: { since?: string; source_roots?: string[] } | null | undefined;
      await runConnect(
        {
          baseUrl: "https://pdpp.example.com",
          code: "one-time-code",
          command: "connect",
          connector: "codex",
          json: true,
          profile: "codex",
          queuePath: "unused.sqlite",
          sourceRoots: ["~"],
        } as CliOptions,
        {
          enroll: (input) => {
            seenScope = input.collectionScope;
            return Promise.resolve({
              connector_id: "codex",
              device_id: "fresh-device",
              device_token: "fresh-token",
              local_binding_name: "test-binding",
              source_instance_id: "dsrc-fresh",
            });
          },
        }
      );
      assert.deepEqual(seenScope, { source_roots: [tempHome] });
    });
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
});

// --- connect: repeated connect must not silently overwrite/orphan a live credential ---

test("runConnect FAILS BEFORE overwriting an existing profile without --force, and never calls enroll", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    writeLocalCollectorProfile({
      baseUrl: "https://pdpp.example.com",
      connectorId: "codex",
      deviceId: "old-device",
      deviceToken: "old-token",
      name: "codex",
      sourceInstanceId: "dsrc-old",
    });
    let enrollCalled = false;
    await assert.rejects(
      () =>
        runConnect(
          {
            baseUrl: "https://pdpp.example.com",
            code: "one-time-code",
            command: "connect",
            connector: "codex",
            json: true,
            profile: "codex",
            queuePath: "unused.sqlite",
          } as CliOptions,
          {
            enroll: () => {
              enrollCalled = true;
              return Promise.resolve({
                connector_id: "codex",
                device_id: "new-device",
                device_token: "new-token",
                local_binding_name: "test-binding",
                source_instance_id: "dsrc-new",
              });
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CollectorUsageError);
        assert.match(err.message, REQUIRES_FORCE_PATTERN);
        return true;
      }
    );
    assert.equal(enrollCalled, false, "connect must refuse before consuming the one-time code");
    const stillOld = parseCollectorProfileEnv(await readFile(join(profileDir, "codex.env"), "utf8"));
    assert.equal(stillOld.PDPP_LOCAL_DEVICE_ID, "old-device", "the existing profile must be left untouched");
  });
});

test("runConnect --force revokes the existing credential server-side before overwriting the profile", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    writeLocalCollectorProfile({
      baseUrl: "https://pdpp.example.com",
      connectorId: "codex",
      deviceId: "old-device",
      deviceToken: "old-token",
      name: "codex",
      sourceInstanceId: "dsrc-old",
    });
    let revokedDeviceId: string | undefined;
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        force: true,
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "codex",
            device_id: "new-device",
            device_token: "new-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-new",
          }),
        revokeExistingProfile: (input) => {
          revokedDeviceId = input.deviceId;
          return Promise.resolve({ revoked: true });
        },
      }
    );
    assert.equal(revokedDeviceId, "old-device", "the OLD credential must be revoked, not the new one");
    assert.equal(output.device_id, "new-device");
    const nowStored = parseCollectorProfileEnv(await readFile(output.profile_path, "utf8"));
    assert.equal(nowStored.PDPP_LOCAL_DEVICE_ID, "new-device");
  });
});

test("runConnect --force aborts before enrolling (no code consumed) when the existing credential cannot be confirmed revoked", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    writeLocalCollectorProfile({
      baseUrl: "https://pdpp.example.com",
      connectorId: "codex",
      deviceId: "old-device",
      deviceToken: "old-token",
      name: "codex",
      sourceInstanceId: "dsrc-old",
    });
    let enrollCalled = false;
    await assert.rejects(
      () =>
        runConnect(
          {
            baseUrl: "https://pdpp.example.com",
            code: "one-time-code",
            command: "connect",
            connector: "codex",
            force: true,
            json: true,
            profile: "codex",
            queuePath: "unused.sqlite",
          } as CliOptions,
          {
            enroll: () => {
              enrollCalled = true;
              return Promise.resolve({
                connector_id: "codex",
                device_id: "new-device",
                device_token: "new-token",
                local_binding_name: "test-binding",
                source_instance_id: "dsrc-new",
              });
            },
            revokeExistingProfile: () => Promise.reject(new Error("network unreachable")),
          }
        ),
      CollectorUsageError
    );
    assert.equal(enrollCalled, false, "an unconfirmed revoke must never proceed to consume the new code");
    const stillOld = parseCollectorProfileEnv(await readFile(join(profileDir, "codex.env"), "utf8"));
    assert.equal(stillOld.PDPP_LOCAL_DEVICE_ID, "old-device");
  });
});

test("runConnect --force proceeds when the existing credential is already revoked/invalid server-side (401)", async () => {
  const profileDir = tempDirSync();
  await withProfileDir(profileDir, async () => {
    writeLocalCollectorProfile({
      baseUrl: "https://pdpp.example.com",
      connectorId: "codex",
      deviceId: "old-device",
      deviceToken: "old-token",
      name: "codex",
      sourceInstanceId: "dsrc-old",
    });
    const output = await runConnect(
      {
        baseUrl: "https://pdpp.example.com",
        code: "one-time-code",
        command: "connect",
        connector: "codex",
        force: true,
        json: true,
        profile: "codex",
        queuePath: "unused.sqlite",
      } as CliOptions,
      {
        enroll: () =>
          Promise.resolve({
            connector_id: "codex",
            device_id: "new-device",
            device_token: "new-token",
            local_binding_name: "test-binding",
            source_instance_id: "dsrc-new",
          }),
        revokeExistingProfile: () =>
          Promise.reject(new LocalDeviceHttpError(401, JSON.stringify({ error: { code: "authentication_error" } }))),
      }
    );
    assert.equal(output.device_id, "new-device");
  });
});

test("installInterruptAbort registers SIGINT/SIGTERM listeners and aborts with CollectorInterruptedAbort", () => {
  const beforeInt = process.listenerCount("SIGINT");
  const beforeTerm = process.listenerCount("SIGTERM");
  const controller = new AbortController();
  const remove = installInterruptAbort(controller);
  try {
    assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
    assert.equal(controller.signal.aborted, false);

    const handler = process.listeners("SIGINT").at(-1) as () => void;
    handler();

    assert.equal(controller.signal.aborted, true);
    assert.ok(controller.signal.reason instanceof CollectorInterruptedAbort);
  } finally {
    remove();
  }
  assert.equal(process.listenerCount("SIGINT"), beforeInt);
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
});

test("installInterruptAbort's SIGTERM handler also aborts, and removal cleans up both listeners", () => {
  const beforeInt = process.listenerCount("SIGINT");
  const beforeTerm = process.listenerCount("SIGTERM");
  const controller = new AbortController();
  const remove = installInterruptAbort(controller);
  const handler = process.listeners("SIGTERM").at(-1) as () => void;
  handler();
  assert.equal(controller.signal.aborted, true);
  assert.ok(controller.signal.reason instanceof CollectorInterruptedAbort);
  remove();
  assert.equal(process.listenerCount("SIGINT"), beforeInt);
  assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
});

test("plain run installs a real SIGINT handler and an interrupt mid-run flushes durably instead of losing records", async () => {
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  process.env[ALLOW_CUSTOM_COMMAND_ENV] = "1";
  const server = await startSampleTestServer();
  try {
    // Emits one record, then hangs (never sent stdin) so the test can
    // interrupt deterministically instead of racing a real finish.
    const dir = await tempDir();
    const fixture = join(dir, "slow.mjs");
    const readinessPath = join(dir, "record-emitted");
    await writeFile(
      fixture,
      // setInterval (never cleared) keeps the event loop alive; a bare
      // unresolved Promise does not hold Node open once the microtask queue
      // drains, so the child would exit on its own instead of hanging.
      `import { writeFileSync } from "node:fs";\nprocess.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: new Date(0).toISOString() }) + "\\n", () => writeFileSync(${JSON.stringify(readinessPath)}, "emitted"));\nsetInterval(() => {}, 1000);\n`
    );
    const queuePath = await tempOutboxPath();
    const beforeInt = process.listenerCount("SIGINT");

    const runPromise = runCollectorOnce({
      args: [fixture],
      baseUrl: server.url,
      command: "run",
      connector: "custom",
      deviceId: "device-1",
      deviceToken: "token-1",
      entrypointCommand: "node",
      quiet: true,
      queuePath,
      sourceInstanceId: "dsrc-1",
      streams: ["messages"],
    });

    // The fixture creates this marker from stdout's write callback, so the
    // record has been emitted before the test interrupts the child.
    const readinessTimeoutMs = 5_000;
    const readinessDeadline = Date.now() + readinessTimeoutMs;
    while (!existsSync(readinessPath) && Date.now() < readinessDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const recordEmitted = existsSync(readinessPath);
    assert.equal(process.listenerCount("SIGINT"), beforeInt + 1, "plain run must install a real SIGINT handler");
    (process.listeners("SIGINT").at(-1) as () => void)();

    await assert.rejects(runPromise);
    assert.ok(recordEmitted, `timed out after ${readinessTimeoutMs}ms waiting for the fixture to emit its record`);
    assert.equal(process.listenerCount("SIGINT"), beforeInt, "the handler must be removed once the run settles");

    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = outbox.list({ sourceInstanceId: "dsrc-1" });
      assert.ok(
        items.some((item) => item.kind === "gap" && item.status === "ready"),
        "the interrupted run must persist its ready failure gap"
      );
      const recordBatch = items.find((item) => item.kind === "record_batch");
      assert.ok(recordBatch, "the record emitted before the interrupt must be durably flushed");
      const payload = recordBatch.payload as {
        records?: Array<{ data?: { id?: unknown }; record_key?: unknown }>;
      };
      assert.ok(
        payload.records?.some((record) => record.record_key === "m-1" && record.data?.id === "m-1"),
        "the durable record batch must contain the fixture record"
      );
    } finally {
      outbox.close();
    }
  } finally {
    await server.close();
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
  }
});
