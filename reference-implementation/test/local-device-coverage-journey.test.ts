// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Journey J1 for local-device run coverage. It crosses real process and HTTP
// boundaries:
//
//   fixture connector (child process, collector JSONL protocol)
//     -> collector runner (runCollectorConnector)
//     -> reference server (startServer: production routes, file SQLite,
//        enrollment over HTTP, owner session login)
//     -> owner projections read over HTTP, and the device outbox read with
//        the device status command.
//
// Three substitutions, all about the release the lane runs. None changes what
// the lane does with it:
//
//   - The checked-in claude-code pin is not the proof-producing release in
//     this journey. The test registers a 0.3.0 fixture release with inventories
//     on the server through __setLocalCollectorReleaseForTest and on the device
//     through bindOptionalRunCoverageToRelease, as prepareConnectorSpec binds
//     a pinned release.
//   - Enrolment registers the eleven-stream claude-code catalog manifest. The
//     journey narrows that entry to the release's two streams.
//   - The owner routes read a summary read model that the server refreshes in
//     the background. The journey refreshes it before each owner read, as the
//     projection oracle does.
//
// Records, cursors and the terminal verdict all come from the child, through
// the runner. The test seeds none of them.

// The local-collector bin reaches the untyped installer core. This names the
// local collector's own shim for it, which the reference-implementation program
// does not otherwise include.
/// <reference path="../../packages/local-collector/src/managed/installer-core.d.ts" />

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hashCanonicalJson, LocalDeviceClient, LocalDeviceOutbox } from "@pdpp/collector-runtime";
import { DEFAULT_COLLECTOR_OUTBOX_POLICY, drainCollectorOutbox } from "@pdpp/collector-runtime/collector-runner";

import {
  bindOptionalRunCoverageToRelease,
  inspectLocalOutboxStatus,
  type LocalOutboxStatusOutput,
  parseArgs,
  resolveExecutionRoot,
  type SelectedCollectionRelease,
  selectedReleaseForPin,
} from "../../packages/local-collector/bin/pdpp-local-collector.ts";
import {
  COLLECTION_PROFILE_MANIFEST,
  type CollectionProfileInstallerCore,
  type CollectionProfilePin,
  ensureCollectionProfileInstalled,
  installedCollectionProfile,
} from "../../packages/local-collector/src/managed/collection-profiles.ts";
import { managedConnectorCommand } from "../../packages/local-collector/src/managed/index.ts";
import type { InstalledRelease } from "../../packages/local-collector/src/managed/install-store.ts";
import {
  type CollectorConnectorSpec,
  type CollectorRunResult,
  LocalDeviceHttpError,
  runCollectorConnector,
} from "../../packages/local-collector/src/runner.ts";
import { stubVerifier } from "../../packages/local-collector/test/helpers/live-registry-client.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { reconcileDirtyConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { __setLocalCollectorReleaseForTest } from "../server/local-collector-profiles.ts";
import { __setTerminalRunCommitFaultHookForTest } from "../server/stores/terminal-run-commit-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { fixtureConnectorSource } from "./helpers/install-path-fixture.ts";
import { systemScope } from "../server/person-scope.ts";
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const CONNECTOR_ID = "claude-code";
const LOCAL_BINDING_NAME = "journey-laptop";
const OWNER_PASSWORD = "local-coverage-journey-password";
const STREAMS = ["sessions", "messages"];
const PROTOCOL_HEADERS = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
const CSRF_FIELD_PATTERN = /<input type="hidden" name="_csrf" value="([^"]+)"\s*\/>/;

// The fixture release: a claude-code 0.2.0 profile that opts into the
// independent store-evidence extension and inventories both streams.
const PROFILE = {
  connector_id: CONNECTOR_ID,
  protocol_capabilities: ["RUN_COVERAGE_V1"],
  protocol_version: "0.2.0",
  streams: [
    { coverage_stores: ["projects"], name: "sessions", primary_key: ["id"] },
    { coverage_stores: ["derived_messages"], name: "messages", primary_key: ["id"] },
  ],
  version: "0.0.0-journey",
};
const ARTIFACT_DIGEST = `sha256:${createHash("sha256").update(JSON.stringify(PROFILE)).digest("hex")}`;
const SERVER_RELEASE = { artifactDigest: ARTIFACT_DIGEST, manifest: PROFILE };
const DEVICE_RELEASE = { artifactDigest: ARTIFACT_DIGEST, manifestFingerprint: hashCanonicalJson(PROFILE) };
const PUBLISHED_POSTURE = Object.freeze({
  is_placeholder_version: false,
  kind: "published_package",
  location_hint: "node_modules/@pdpp/local-collector",
  module_basename: "pdpp-local-collector.js",
  version: "0.1.0-beta.7",
});

// The offline fixture connector (see install-path-fixture.ts): it reads START,
// records what it was asked for, and answers with protocol messages chosen by its
// mode. The journey's child runs this source as a file, labelled "source".
const FIXTURE_CONNECTOR_SOURCE = fixtureConnectorSource("source");

interface JsonResponse {
  readonly body: Record<string, unknown> | null;
  readonly status: number;
}

interface Enrolled {
  readonly connector_instance_id: string;
  readonly device_id: string;
  readonly device_token: string;
  readonly source_instance_id: string;
}

/** A lane's server and device identity: what the owner reads and the device reports on. */
interface Lane {
  readonly asUrl: string;
  readonly cookie: string;
  readonly dir: string;
  readonly enrolled: Enrolled;
  readonly queuePath: string;
}

/** J1's lane, which also names the fixture child it runs. */
interface Journey extends Lane {
  readonly childPath: string;
}

/** The fields of a collection profile the lane reads. */
interface ReleaseProfile {
  readonly streams: readonly {
    readonly coverage_stores: readonly string[];
    readonly name: string;
  }[];
  readonly [key: string]: unknown;
}

interface RunOutcome {
  readonly observed: Record<string, unknown>;
  readonly result: CollectorRunResult;
}

interface ProjectedStream {
  readonly coverage_condition: string;
  readonly coverage_reported_collected?: boolean;
  readonly stream: string;
}

interface CoverageAsOf {
  readonly artifact_digest: string | null;
  readonly collection_revision: number;
  readonly committed_at: string | null;
  readonly evidence: string;
  readonly run_id: string | null;
  readonly run_sequence: number;
}

interface OwnerConnectionRow {
  readonly collection_report: readonly ProjectedStream[];
  readonly connection_health: {
    readonly axes: { readonly coverage: string; readonly outbox: string };
    readonly conditions: readonly { readonly reason?: string | null; readonly type: string }[];
  };
  readonly coverage_as_of: CoverageAsOf | null;
}

async function requestJson(url: string, init: RequestInit = {}): Promise<JsonResponse> {
  const resp = await fetch(url, { ...init, headers: { Accept: "application/json", ...init.headers } });
  const text = await resp.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A non-JSON response keeps a null body; the status assertion reports it.
  }
  return { body, status: resp.status };
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<JsonResponse> {
  return requestJson(url, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
    method: "POST",
  });
}

function setCookiePair(resp: Response, name: string): string | null {
  for (const header of resp.headers.getSetCookie()) {
    const [pair] = header.split(";");
    if (pair?.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return null;
}

async function ownerSessionCookie(asUrl: string): Promise<string> {
  const page = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const csrfCookie = setCookiePair(page, "pdpp_owner_csrf") ?? "";
  const csrfField = CSRF_FIELD_PATTERN.exec(await page.text())?.[1] ?? "";
  const login = await fetch(`${asUrl}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrfField, password: OWNER_PASSWORD, return_to: "/" }).toString(),
    headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie },
    method: "POST",
    redirect: "manual",
  });
  const session = setCookiePair(login, "pdpp_owner_session");
  assert.ok(session, `owner login should set pdpp_owner_session (status ${login.status})`);
  return session;
}

async function enrollLaptop(asUrl: string, cookie: string): Promise<Enrolled> {
  const code = await postJson(
    `${asUrl}/_ref/device-exporters/enrollment-codes`,
    { connector_id: CONNECTOR_ID, local_binding_name: LOCAL_BINDING_NAME },
    { Cookie: cookie }
  );
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const enrolled = await postJson(
    `${asUrl}/_ref/device-exporters/enroll`,
    { enrollment_code: String(code.body?.enrollment_code) },
    PROTOCOL_HEADERS
  );
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const body = enrolled.body ?? {};
  return {
    connector_instance_id: String(body.connector_instance_id),
    device_id: String(body.device_id),
    device_token: String(body.device_token),
    source_instance_id: String(body.source_instance_id),
  };
}

/**
 * Enrolment registers the checked-in claude-code catalog manifest, which
 * declares eleven streams. The journey's lane covers two. So the catalog entry
 * is narrowed to the release's streams, keeping each declared stream as the
 * catalog wrote it and taking the release's coverage stores. As a catalog
 * update does, the manifest generation advances, so no earlier binding carries
 * over.
 */
function registerFixtureManifest(connectorInstanceId: string, profile: ReleaseProfile): void {
  const row = getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(CONNECTOR_ID) as
    | { manifest: string }
    | undefined;
  assert.ok(row, "enrolment registers the claude-code catalog manifest");
  const catalog = JSON.parse(row.manifest) as Record<string, unknown> & {
    streams: Record<string, unknown>[];
  };
  const streams = profile.streams.map((release) => {
    const declared = catalog.streams.find((stream) => stream.name === release.name);
    assert.ok(declared, `the catalog declares ${release.name}`);
    return { ...declared, coverage_stores: release.coverage_stores };
  });
  getDb()
    .prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?")
    .run(JSON.stringify({ ...catalog, streams }), CONNECTOR_ID);
  getDb()
    .prepare(
      "UPDATE connector_instances SET manifest_generation = manifest_generation + 1 WHERE connector_instance_id = ?"
    )
    .run(connectorInstanceId);
}

async function withJourney(run: (journey: Journey) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-local-coverage-journey-"));
  const childPath = join(dir, "fixture-connector.mjs");
  await writeFile(childPath, FIXTURE_CONNECTOR_SOURCE);
  const server = await startServer({
    asPort: 0,
    dbPath: join(dir, "pdpp.sqlite"),
    ownerAuthPassword: OWNER_PASSWORD,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  __setLocalCollectorReleaseForTest(CONNECTOR_ID, SERVER_RELEASE);
  try {
    const cookie = await ownerSessionCookie(asUrl);
    const enrolled = await enrollLaptop(asUrl, cookie);
    registerFixtureManifest(enrolled.connector_instance_id, PROFILE);
    await run({ asUrl, childPath, cookie, dir, enrolled, queuePath: join(dir, "outbox.sqlite") });
  } finally {
    __setLocalCollectorReleaseForTest(CONNECTOR_ID, null);
    await closeTestServer(server);
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
}

async function runOnce(
  journey: Journey,
  mode: string,
  tag: string,
  options: { deviceToken?: string; negotiateCoverage?: boolean } = {}
): Promise<RunOutcome> {
  const observePath = join(journey.dir, `start-${tag}.json`);
  const unbound: CollectorConnectorSpec = {
    args: [journey.childPath, mode, observePath, tag],
    command: process.execPath,
    connector_id: CONNECTOR_ID,
    protocol_capabilities: [],
    runtime_requirements: { bindings: {} },
    streams: STREAMS,
  };
  const connector = options.negotiateCoverage === false
    ? unbound
    : bindOptionalRunCoverageToRelease(unbound, { digest: ARTIFACT_DIGEST }, PROFILE);
  const result = await runCollectorConnector({
    baseUrl: journey.asUrl,
    connector,
    deviceId: journey.enrolled.device_id,
    deviceToken: options.deviceToken ?? journey.enrolled.device_token,
    executionRoot: dirname(journey.childPath),
    outboxPolicy: { maxDrainIterations: 1, retryBackoffMs: 1 },
    queuePath: journey.queuePath,
    runId: tag,
    sourceInstanceId: journey.enrolled.source_instance_id,
  });
  return { observed: JSON.parse(await readFile(observePath, "utf8")) as Record<string, unknown>, result };
}

function deviceStatus(
  journey: Lane,
  selectedRelease: SelectedCollectionRelease = DEVICE_RELEASE
): LocalOutboxStatusOutput {
  return inspectLocalOutboxStatus(
    parseArgs([
      "status",
      "--queue",
      journey.queuePath,
      "--source-instance-id",
      journey.enrolled.source_instance_id,
      "--connector",
      CONNECTOR_ID,
    ]),
    { deploymentPosture: PUBLISHED_POSTURE, selectedRelease }
  );
}

/** The terminal facts the device acknowledged and stored as its current receipt. */
function deviceReceiptFacts(journey: Lane): Record<string, unknown>[] {
  const db = new DatabaseSync(journey.queuePath);
  try {
    const row = db
      .prepare("SELECT terminal_facts_json FROM local_device_terminal_coverage_receipts WHERE source_instance_id = ?")
      .get(journey.enrolled.source_instance_id) as { terminal_facts_json: string } | undefined;
    return row ? (JSON.parse(row.terminal_facts_json) as Record<string, unknown>[]) : [];
  } finally {
    db.close();
  }
}

/** The per-stream facts the server stored for one terminal commit, or null when none was committed. */
function serverRunStreams(runId: string): Record<string, unknown>[] | null {
  const row = getDb().prepare("SELECT facts_json FROM run_history WHERE run_id = ?").get(runId) as
    | { facts_json: string }
    | undefined;
  if (!row) {
    return null;
  }
  const facts = JSON.parse(row.facts_json) as {
    collection_facts?: { streams?: Record<string, unknown>[] };
  };
  return facts.collection_facts?.streams ?? [];
}

/** The source generation terminal commits bind to, as the server stores it for this lane. */
function sourceGeneration(journey: Lane): number {
  const row = getDb()
    .prepare("SELECT manifest_generation FROM device_source_instances WHERE source_instance_id = ?")
    .get(journey.enrolled.source_instance_id) as { manifest_generation: number | null } | undefined;
  assert.ok(row && row.manifest_generation !== null, "the source instance carries a manifest generation");
  return Number(row.manifest_generation);
}

function serverRecordCount(journey: Lane, stream: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = ?")
    .get(journey.enrolled.connector_instance_id, stream) as { n: number };
  return row.n;
}

/** Stream cursors only. The `$`-prefixed rows are the server's own collection-scope state, not connector cursors. */
function serverCursors(journey: Lane): Record<string, unknown> {
  const rows = getDb()
    .prepare("SELECT stream, state_json FROM connector_state WHERE connector_instance_id = ? ORDER BY stream")
    .all(journey.enrolled.connector_instance_id) as Array<{
    state_json: string;
    stream: string;
  }>;
  return Object.fromEntries(
    rows.filter((row) => !row.stream.startsWith("$")).map((row) => [row.stream, JSON.parse(row.state_json) as unknown])
  );
}

async function ownerConnectionRow(journey: Lane): Promise<OwnerConnectionRow> {
  // The owner routes read a summary read model that the server refreshes from
  // dirty evidence in the background. Refresh it here, as the projection oracle
  // does, so the read reflects the terminal commit just made.
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const list = await requestJson(`${journey.asUrl}/_ref/connectors?limit=100`, { headers: { Cookie: journey.cookie } });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const rows = (list.body?.data ?? []) as Record<string, unknown>[];
  const row = rows.find((candidate) => candidate.connection_id === journey.enrolled.connector_instance_id);
  assert.ok(row, "the owner list projects the enrolled connection");
  // The detail route is keyed by connector; each lane here holds one connection.
  const detail = await requestJson(`${journey.asUrl}/_ref/connectors/${CONNECTOR_ID}`, {
    headers: { Cookie: journey.cookie },
  });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual(detail.body?.collection_report, row.collection_report, "list and detail agree");
  assert.equal(
    (detail.body as unknown as OwnerConnectionRow).connection_health.axes.coverage,
    (row as unknown as OwnerConnectionRow).connection_health.axes.coverage,
    "list and detail agree on coverage"
  );
  assert.deepEqual(detail.body?.coverage_as_of, row.coverage_as_of, "list and detail carry the same as-of");
  return row as unknown as OwnerConnectionRow;
}

/** The connection's collection revision high-water mark, as the server stored it. */
function serverRevision(journey: Lane): number {
  const row = getDb()
    .prepare("SELECT collection_revision FROM connector_instances WHERE connector_instance_id = ?")
    .get(journey.enrolled.connector_instance_id) as { collection_revision: number } | undefined;
  assert.ok(row, "the connection carries a collection revision");
  return Number(row.collection_revision);
}

/** The kind of the newest collection event the server observed for the lane. */
function lastCollectionEvent(journey: Lane): string | null {
  const row = getDb()
    .prepare("SELECT collection_revision_event AS event FROM connector_instances WHERE connector_instance_id = ?")
    .get(journey.enrolled.connector_instance_id) as { event: string | null } | undefined;
  return row?.event ?? null;
}

/** The terminal commit time the server stored for one run. */
function serverRunCommittedAt(runId: string): string {
  const row = getDb().prepare("SELECT completed_at FROM run_history WHERE run_id = ?").get(runId) as
    | { completed_at: string | null }
    | undefined;
  assert.ok(row?.completed_at, `the server stored a completion time for ${runId}`);
  return row.completed_at;
}

/** The sequence the server issued to one run at its start, or null when it issued none. */
function serverRunSequence(runId: string): number | null {
  const row = getDb().prepare("SELECT run_sequence FROM collection_run_sequences WHERE run_id = ?").get(runId) as
    | { run_sequence: number }
    | undefined;
  return row ? Number(row.run_sequence) : null;
}

/** The run-order facts the server stored with one run record. */
function serverRunOrder(runId: string): { collection_revision: unknown; run_sequence: unknown } | null {
  const row = getDb().prepare("SELECT facts_json FROM run_history WHERE run_id = ?").get(runId) as
    | { facts_json: string }
    | undefined;
  if (!row) {
    return null;
  }
  const facts = JSON.parse(row.facts_json) as Record<string, unknown>;
  return { collection_revision: facts.collection_revision, run_sequence: facts.run_sequence };
}

/** Shown coverage is a fact about one run: its id, release digest, run sequence, revision and commit time. */
function assertCoverageAsOf(journey: Lane, owner: OwnerConnectionRow, runId: string): void {
  assert.equal(owner.coverage_as_of?.run_id, runId, "the shown coverage names the run it is a fact about");
  assert.deepEqual(owner.coverage_as_of, {
    artifact_digest: ARTIFACT_DIGEST,
    collection_revision: serverRevision(journey),
    committed_at: serverRunCommittedAt(runId),
    evidence: "terminal_run",
    run_id: runId,
    run_sequence: serverRunSequence(runId),
  });
}

function conditions(row: OwnerConnectionRow): Record<string, string> {
  return Object.fromEntries(row.collection_report.map((entry) => [entry.stream, entry.coverage_condition]));
}

/** Per stream, whether the unknown coverage is the connector's own current report. */
function reportedFlags(row: OwnerConnectionRow): Record<string, boolean> {
  return Object.fromEntries(
    row.collection_report.map((entry) => [entry.stream, entry.coverage_reported_collected === true])
  );
}

function coverageReason(row: OwnerConnectionRow): string | null {
  return row.connection_health.conditions.find((condition) => condition.type === "SourceCoverageComplete")?.reason ?? null;
}

/**
 * A connector's collected claim is shown as the connector's report, never as `complete`: the axis
 * and every stream are `unknown`, and the cause flag and the coverage reason name the report.
 * Only a report the server still holds a current proof for carries the flag.
 */
function assertOwnerReportedCollected(row: OwnerConnectionRow, message = "owner shows the connector report"): void {
  assert.equal(row.connection_health.axes.coverage, "unknown", `${message}: a report is never complete`);
  assert.deepEqual(conditions(row), { messages: "unknown", sessions: "unknown" }, message);
  assert.deepEqual(reportedFlags(row), { messages: true, sessions: true }, message);
  assert.equal(coverageReason(row), "coverage_reported_collected", message);
}

/** A retired, absent or never-valid proof is unknown without the report flag. */
function assertOwnerNoReport(row: OwnerConnectionRow, message = "owner shows no connector report"): void {
  assert.equal(row.connection_health.axes.coverage, "unknown", message);
  assert.deepEqual(conditions(row), { messages: "unknown", sessions: "unknown" }, message);
  assert.deepEqual(reportedFlags(row), { messages: false, sessions: false }, message);
  assert.notEqual(coverageReason(row), "coverage_reported_collected", message);
}

test("J1: a registered release's run coverage crosses child, runner, server and device intact", async () => {
  await withJourney(async (journey) => {
    // Run A: every requested store collected, and the start asks for coverage.
    const a = await runOnce(journey, "complete", "a-complete");
    assert.equal(a.observed.run_coverage_version, 1, "START asked the child for run coverage");
    assert.equal(a.result.done?.status, "succeeded");
    assert.equal(a.result.statePutFailed, false);
    assert.equal(serverRecordCount(journey, "sessions"), 2);
    assert.equal(serverRecordCount(journey, "messages"), 1);
    assert.deepEqual(serverCursors(journey), {
      messages: { cursor: "a-complete-messages" },
      sessions: { cursor: "a-complete-sessions" },
    });
    const aStreams = serverRunStreams("a-complete");
    assert.ok(aStreams, "the server committed the terminal run");
    assert.deepEqual(
      aStreams.map((stream) => stream.stream),
      ["messages", "sessions"],
      "every requested stream is in the committed facts"
    );
    for (const stream of aStreams) {
      assert.equal(stream.artifact_digest, ARTIFACT_DIGEST);
      assert.equal(stream.manifest_fingerprint, DEVICE_RELEASE.manifestFingerprint);
      assert.equal(stream.binding_generation, sourceGeneration(journey), "bound to the source generation");
    }
    const aOwner = await ownerConnectionRow(journey);
    assertOwnerReportedCollected(aOwner);
    assertCoverageAsOf(journey, aOwner, "a-complete");
    const aDevice = deviceStatus(journey);
    assert.equal(aDevice.terminal_coverage.verdict, "reported_collected");
    assert.equal(aDevice.lifecycle_state, "reported_collected");
    const aReceipt = deviceReceiptFacts(journey);
    assert.equal(aReceipt.length, 2, "the device holds a receipt for both streams");
    assertJourneyStreams(aReceipt);
    assert.ok(
      aReceipt.every(
        (fact) =>
          fact.artifact_digest === ARTIFACT_DIGEST && fact.manifest_fingerprint === DEVICE_RELEASE.manifestFingerprint
      ),
      "the device receipt names the release it selects"
    );

    // Run B: one SKIP_RESULT, and a DONE that still claims every store collected.
    const b = await runOnce(journey, "skip", "b-skip");
    assert.equal(b.result.done?.status, "succeeded");
    const bStreams = serverRunStreams("b-skip");
    assert.ok(bStreams, "the skipped run still commits its terminal evidence");
    const messages = bStreams.find((stream) => stream.stream === "messages");
    assert.ok(messages, "the server reports the messages stream");
    const bAccounting = messages.runtime_accounting as Record<string, unknown>;
    assert.equal(bAccounting.detail_complete, false);
    assert.ok(Number(bAccounting.outstanding_debt) >= 1, "the skip is outstanding debt");
    assert.deepEqual(messages.stores, [{ status: "partial", store: "derived_messages" }]);
    const bOwner = await ownerConnectionRow(journey);
    assert.notEqual(conditions(bOwner).messages, "complete", "the skipped stream is not complete on the server");
    assert.equal(
      bOwner.collection_report.find((entry) => entry.stream === "messages")?.coverage_reported_collected,
      undefined,
      "the skipped stream is not shown as a connector report"
    );
    assert.equal(conditions(bOwner).sessions, "unknown", "the stream without a skip is only the connector's report");
    assert.equal(
      bOwner.collection_report.find((entry) => entry.stream === "sessions")?.coverage_reported_collected,
      true,
      "the stream without a skip is flagged as the connector's report"
    );
    assertCoverageAsOf(journey, bOwner, "b-skip");
    const bDevice = deviceStatus(journey);
    assert.equal(bDevice.terminal_coverage.verdict, "incomplete");
    assert.equal(bDevice.lifecycle_state, "coverage_incomplete");
    const bReceipt = deviceReceiptFacts(journey).find((fact) => fact.stream === "messages");
    assert.deepEqual(bReceipt?.stores, [{ status: "partial", store: "derived_messages" }]);

    // Run A again: a clean run restores the connector's report on both sides.
    const restored = await runOnce(journey, "complete", "a-restored");
    assert.equal(restored.result.done?.status, "succeeded");
    const restoredOwner = await ownerConnectionRow(journey);
    assertOwnerReportedCollected(restoredOwner);
    assertCoverageAsOf(journey, restoredOwner, "a-restored");
    assert.equal(deviceStatus(journey).lifecycle_state, "reported_collected");

    // Run C: a negotiated success with no coverage claim and no records.
    const c = await runOnce(journey, "empty", "c-empty");
    assert.equal(c.observed.run_coverage_version, 1);
    assert.equal(c.result.done?.status, "succeeded");
    const cStreams = serverRunStreams("c-empty");
    assert.ok(cStreams, "the empty v2 report is acknowledged by the server");
    assertJourneyStreams(cStreams);
    assert.ok(
      cStreams.every((stream) => JSON.stringify(stream.coverage_statuses) === '["unknown"]'),
      "the empty report commits unknown inventory, not collected stores"
    );
    const cOwner = await ownerConnectionRow(journey);
    assertOwnerNoReport(cOwner, "the empty report retires the earlier proof");
    assert.equal(cOwner.coverage_as_of, null, "unknown coverage carries no as-of");
    const cDevice = deviceStatus(journey);
    assert.equal(cDevice.terminal_coverage.verdict, "no_evidence");
    assert.equal(cDevice.lifecycle_state, "no_evidence");
    assert.deepEqual(deviceReceiptFacts(journey), []);
  });
});

test("A: without START coverage negotiation, a successful run supplies no positive coverage", async () => {
  await withJourney(async (journey) => {
    const outcome = await runOnce(journey, "empty", "unnegotiated", { negotiateCoverage: false });
    assert.equal(outcome.observed.run_coverage_version, undefined, "START did not negotiate coverage");
    assert.equal(outcome.result.done?.status, "succeeded");
    assertOwnerNoReport(await ownerConnectionRow(journey));
    const status = deviceStatus(journey);
    assert.equal(status.terminal_coverage.verdict, "no_evidence");
    assert.equal(status.lifecycle_state, "no_evidence");
    assert.deepEqual(deviceReceiptFacts(journey), []);
  });
});

test("B2: a server-rejected record stays unadmitted, moves no cursor, and leaves the lane not reported collected", async () => {
  await withJourney(async (journey) => {
    const outcome = await runOnce(journey, "reject", "reject-1");
    const summary = outcome.result.outboxSummary;
    assert.ok(
      summary.ready + summary.retrying + summary.leased + summary.deadLetter > 0,
      "the record batch was not durably admitted"
    );
    assert.equal(serverRecordCount(journey, "sessions"), 0, "the rejected batch wrote no record");
    assert.deepEqual(serverCursors(journey), {}, "no cursor advanced");
    assert.equal(serverRunStreams("reject-1"), null, "no terminal commit was acknowledged");
    assertOwnerNoReport(await ownerConnectionRow(journey));
    const status = deviceStatus(journey);
    assert.equal(status.terminal_coverage.verdict, "no_evidence");
    assert.notEqual(status.lifecycle_state, "reported_collected");
    assert.deepEqual(deviceReceiptFacts(journey), []);
  });
});

test("J2: a batch the server receives and rejects after a reported-collected run retires the proof on server and device", async () => {
  await withJourney(async (journey) => {
    // Run A: a clean run. The device holds a reported-collected receipt and the server shows the connector's report.
    const a = await runOnce(journey, "complete", "a-complete");
    assert.equal(a.result.done?.status, "succeeded");
    assert.equal(deviceStatus(journey).terminal_coverage.verdict, "reported_collected");
    assertOwnerReportedCollected(await ownerConnectionRow(journey));

    // Run B: the server refuses its record batch (an undeclared stream), so nothing from B is admitted.
    // The batch stays ready for retry and run B's terminal commit waits behind it.
    const b = await runOnce(journey, "reject", "b-reject");
    assert.equal(b.result.done?.status, "succeeded", "the child finished; the server refused its batch");
    assert.equal(serverRunStreams("b-reject"), null, "the server acknowledged no terminal commit for run B");
    assert.equal(serverRecordCount(journey, "sessions"), 2, "the rejected batch wrote no record; run A's remain");

    // The device no longer stands behind run A's receipt for the lane: its latest run is unadmitted.
    const status = deviceStatus(journey);
    assert.equal(status.terminal_coverage.verdict, "unadmitted");
    assert.equal(status.lifecycle_state, "draining");

    // The server received run B's batch and refused it. That observed attempt is a later revision than
    // run A's proof, so run A's report is no longer current: the server projects unknown, no report.
    const owner = await ownerConnectionRow(journey);
    assertOwnerNoReport(owner);
    assert.equal(owner.coverage_as_of, null);
    assert.equal(owner.connection_health.axes.outbox, "active");
    assert.equal(lastCollectionEvent(journey), "batch_rejected", "the newest observed event is the refused batch");
  });
});

test("J3: a run that fails before its scan leaves the lane not reported collected; the server keeps run A's report until a later run recovers the gap", async () => {
  await withJourney(async (journey) => {
    // Run A: a clean run. The device holds a reported-collected receipt and the server shows the connector's report.
    const a = await runOnce(journey, "complete", "a-complete");
    assert.equal(a.result.done?.status, "succeeded");
    assert.equal(deviceStatus(journey).terminal_coverage.verdict, "reported_collected");
    assertOwnerReportedCollected(await ownerConnectionRow(journey));

    // Run B: the server refuses the run's first heartbeat, so the run fails before its state read and scan.
    // The child never starts, and the server admits nothing from the run.
    await assert.rejects(
      runOnce(journey, "complete", "b-refused", { deviceToken: "refused-device-token" }),
      (error: unknown) => error instanceof LocalDeviceHttpError && error.status === 401
    );
    await assert.rejects(readFile(join(journey.dir, "start-b-refused.json"), "utf8"), { code: "ENOENT" });
    assert.equal(serverRunStreams("b-refused"), null, "the server acknowledged no terminal commit for run B");

    // The device no longer stands behind run A's receipt: run B's failure gap is open.
    const status = deviceStatus(journey);
    assert.equal(status.terminal_coverage.verdict, "unadmitted");
    assert.equal(status.lifecycle_state, "draining");

    // The server never admitted run B, so its projection still reflects run A's admitted terminal commit.
    // Its outbox axis shows run A's last healthy heartbeat, because the refusal left the server nothing to
    // record. The owner projection and the device verdict disagree until a later run reaches the server.
    // This is the documented limit: the owner sees run A's report, labelled as a fact about run A.
    const owner = await ownerConnectionRow(journey);
    assertOwnerReportedCollected(owner);
    assert.equal(owner.connection_health.axes.outbox, "idle");
    assertCoverageAsOf(journey, owner, "a-complete");

    // Run C: a clean run. Its pre-scan drain delivers run B's gap, and its complete pass recovers it.
    const c = await runOnce(journey, "complete", "c-complete");
    assert.equal(c.result.done?.status, "succeeded");
    assert.equal(deviceStatus(journey).terminal_coverage.verdict, "reported_collected");
    const cOwner = await ownerConnectionRow(journey);
    assertOwnerReportedCollected(cOwner);
    assertCoverageAsOf(journey, cOwner, "c-complete");
  });
});

/** Deliver what a device outbox still holds, without starting a run. */
async function deliverQueued(journey: Lane): Promise<void> {
  const outbox = new LocalDeviceOutbox({ path: journey.queuePath });
  try {
    await drainCollectorOutbox({
      client: new LocalDeviceClient({
        baseUrl: journey.asUrl,
        deviceId: journey.enrolled.device_id,
        deviceToken: journey.enrolled.device_token,
      }),
      connectorId: CONNECTOR_ID,
      holderId: "journey-late-delivery",
      outbox,
      policy: { ...DEFAULT_COLLECTOR_OUTBOX_POLICY, retryBackoffMs: 1 },
      sourceInstanceId: journey.enrolled.source_instance_id,
    });
  } finally {
    outbox.close();
  }
}

test("J5: an older run's proof delivered after a newer run's terminal record stays history", async () => {
  await withJourney(async (journey) => {
    // Run A completes its scan, but its terminal record does not reach the server: the commit fails
    // and stays queued on A's outbox, as an outbox delay or retry leaves it.
    __setTerminalRunCommitFaultHookForTest((point) => {
      if (point === "after_event_insert") {
        throw new Error("terminal commit unavailable");
      }
    });
    let a: RunOutcome;
    try {
      a = await runOnce(journey, "complete", "a-delayed");
    } finally {
      __setTerminalRunCommitFaultHookForTest(null);
    }
    assert.equal(a.result.done?.status, "succeeded");
    assert.equal(a.result.statePutFailed, true, "run A's terminal record is still queued");
    assert.equal(serverRunStreams("a-delayed"), null, "the server has no terminal record for run A yet");

    // Run B starts later, from a second outbox of the device, and its terminal record reaches the server first.
    const bLane = { ...journey, queuePath: join(journey.dir, "outbox-b.sqlite") };
    const b = await runOnce(bLane, "complete", "b-newer");
    assert.equal(b.result.done?.status, "succeeded");
    const bOwner = await ownerConnectionRow(journey);
    assertOwnerReportedCollected(bOwner);
    assert.equal(bOwner.coverage_as_of?.run_id, "b-newer", "run B's proof is current");
    const bRevision = bOwner.coverage_as_of?.collection_revision;

    // Run A's queued terminal record now reaches the server, in commit order after run B's.
    await deliverQueued(journey);
    const aOrder = serverRunOrder("a-delayed");
    assert.ok(aOrder, "the server stored run A's terminal record");
    assert.ok(Number(aOrder.collection_revision) > Number(bRevision), "run A's record is the newer observation");

    // Run order decides eligibility: run A's proof is history, and run B's stays current.
    const owner = await ownerConnectionRow(journey);
    assert.equal(owner.coverage_as_of?.run_id, "b-newer", "the older run's late proof does not become current");
    assertOwnerReportedCollected(owner);
    assert.equal(owner.coverage_as_of?.collection_revision, bRevision, "the as-of still names run B's revision");
    // Run A's record keeps its own as-of: it started before run B.
    assert.ok(
      Number(aOrder.run_sequence) < Number(owner.coverage_as_of?.run_sequence),
      "run A's run sequence is below run B's"
    );
  });
});

// The collector runner in its own process. It sends its records, and when it
// reaches its terminal record it writes a marker and waits, so the test can
// kill it at exactly that point. Written with no template interpolation.
const KILLED_RUNNER_SOURCE = `
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const config = JSON.parse(process.env.PDPP_JOURNEY_RUNNER_CONFIG);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/terminal-run-commits")) {
    writeFileSync(config.markerPath, "terminal");
    return new Promise(() => undefined);
  }
  return realFetch(input, init);
};
const { runCollectorConnector } = await import(pathToFileURL(config.runnerPath).href);
await runCollectorConnector(config.run);
`;

const BATCH_OBSERVATION = /^batch_(record|accepted)$/;

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: polling checks one file, one attempt after another.
      await readFile(path, "utf8");
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${path}`, { cause: error });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

test("J6: a runner killed after its records are admitted, before its terminal record, leaves the earlier report unknown", async () => {
  await withJourney(async (journey) => {
    const a = await runOnce(journey, "complete", "a-complete");
    assert.equal(a.result.done?.status, "succeeded");
    assertCoverageAsOf(journey, await ownerConnectionRow(journey), "a-complete");
    const recordsBefore = serverRecordCount(journey, "sessions");

    // Run B runs in a separate process against a fresh outbox and is killed when it reaches its terminal
    // record. Its "state" pass sends a batch the server has not seen. (A batch byte-identical to one the
    // server already accepted is an idempotent replay, not an observation.)
    const scriptPath = join(journey.dir, "killed-runner.mjs");
    const markerPath = join(journey.dir, "b-terminal-reached");
    await writeFile(scriptPath, KILLED_RUNNER_SOURCE);
    const connector: CollectorConnectorSpec = {
      args: [journey.childPath, "state", join(journey.dir, "start-b-killed.json"), "b-killed"],
      command: process.execPath,
      connector_id: CONNECTOR_ID,
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: STREAMS,
    };
    const child = spawn(process.execPath, ["--import", "tsx", scriptPath], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      env: {
        ...process.env,
        PDPP_JOURNEY_RUNNER_CONFIG: JSON.stringify({
          markerPath,
          run: {
            baseUrl: journey.asUrl,
            connector,
            deviceId: journey.enrolled.device_id,
            deviceToken: journey.enrolled.device_token,
            executionRoot: dirname(journey.childPath),
            outboxPolicy: { maxDrainIterations: 1, retryBackoffMs: 1 },
            queuePath: join(journey.dir, "outbox-killed.sqlite"),
            runId: "b-killed",
            sourceInstanceId: journey.enrolled.source_instance_id,
          },
          runnerPath: fileURLToPath(new URL("../../packages/local-collector/src/runner.ts", import.meta.url)),
        }),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("exit", (_code, signal) => resolve(signal))
    );
    try {
      await Promise.race([
        waitForFile(markerPath, 60_000),
        exited.then(() => {
          throw new Error(`the runner exited before its terminal record: ${stderr}`);
        }),
      ]);
    } finally {
      child.kill("SIGKILL");
    }
    assert.equal(await exited, "SIGKILL", "the runner process was killed");

    // The server admitted run B's records but never received its terminal record.
    assert.equal(serverRunStreams("b-killed"), null, "no terminal record for run B");
    assert.ok(serverRunSequence("b-killed") !== null, "run B registered its start");
    assert.ok(serverRecordCount(journey, "sessions") >= recordsBefore, "run B's records were admitted");
    assert.match(String(lastCollectionEvent(journey)), BATCH_OBSERVATION, "the newest observation is run B's ingest");

    // Run B's admitted records are an observed attempt of a later run, so run A's positive is unknown.
    const owner = await ownerConnectionRow(journey);
    assertOwnerNoReport(owner);
    assert.equal(owner.coverage_as_of, null);
  });
});

test("J4: a failure report the server receives after a reported-collected run retires the proof", async () => {
  await withJourney(async (journey) => {
    const a = await runOnce(journey, "complete", "a-complete");
    assert.equal(a.result.done?.status, "succeeded");
    assertOwnerReportedCollected(await ownerConnectionRow(journey));

    // Run B: refused before its scan. The server hears nothing, and the device holds B's failure gap.
    await assert.rejects(
      runOnce(journey, "complete", "b-refused", {
        deviceToken: "refused-device-token",
      }),
      (error: unknown) => error instanceof LocalDeviceHttpError && error.status === 401
    );
    assertOwnerReportedCollected(await ownerConnectionRow(journey));

    // Run C: its pre-scan drain delivers run B's failure gap to the server, then its child crashes.
    // Nothing later than the failure report reaches the server.
    await assert.rejects(runOnce(journey, "crash", "c-crash"));
    const gaps = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM connector_detail_gaps WHERE connector_instance_id = ? AND stream LIKE 'local-collector/connector_child_failure%'"
      )
      .get(journey.enrolled.connector_instance_id) as { n: number };
    assert.ok(gaps.n >= 1, "the server received the failure report");

    // Run A's proof is retired: every stream reads unknown and no as-of backs the row. The delivered
    // report is also a known retryable gap, which the connection axis ranks worse than unknown.
    const owner = await ownerConnectionRow(journey);
    assert.deepEqual(conditions(owner), {
      messages: "unknown",
      sessions: "unknown",
    });
    assert.equal(owner.coverage_as_of, null, "run A's proof no longer backs the shown coverage");
    assert.equal(owner.connection_health.axes.coverage, "retryable_gap");
    assert.notEqual(deviceStatus(journey).terminal_coverage.verdict, "reported_collected");
    assert.equal(lastCollectionEvent(journey), "failure_report", "the newest observed event is the failure report");
  });
});

for (const mode of ["empty", "state"] as const) {
  test(`U: after a reported-collected run, an unnegotiated success ${mode === "state" ? "with" : "without"} STATE retires the proof on server and device`, async () => {
    await withJourney(async (journey) => {
      const a = await runOnce(journey, "complete", "a-complete");
      assert.equal(a.result.done?.status, "succeeded");
      assert.equal(deviceStatus(journey).terminal_coverage.verdict, "reported_collected");
      assertOwnerReportedCollected(await ownerConnectionRow(journey));

      // Run B: coverage is not negotiated. The runtime still commits B's terminal run record.
      const b = await runOnce(journey, mode, `b-${mode}`, {
        negotiateCoverage: false,
      });
      assert.equal(b.observed.run_coverage_version, undefined, "START did not negotiate coverage");
      assert.equal(b.result.done?.status, "succeeded");
      const bStreams = serverRunStreams(`b-${mode}`);
      assert.ok(bStreams, "the server committed run B's terminal run record");
      assertJourneyStreams(bStreams);
      assert.ok(
        bStreams.every((stream) => JSON.stringify(stream.coverage_statuses) === '["unknown"]'),
        "run B's record carries no coverage evidence"
      );
      if (mode === "state") {
        assert.deepEqual(serverCursors(journey).sessions, { cursor: "b-state-sessions" }, "run B's STATE committed");
      }

      const owner = await ownerConnectionRow(journey);
      assertOwnerNoReport(owner);
      assert.equal(owner.coverage_as_of, null);
      const status = deviceStatus(journey);
      assert.equal(status.terminal_coverage.verdict, "no_evidence");
      assert.deepEqual(deviceReceiptFacts(journey), []);
    });
  });
}

// ---- J2-install: the same lane, with its child installed through the shipped path ---------------
//
// The lane is J1's, but the child is the installed entrypoint of a release pulled from a real OCI
// registry and installed by the shipped collector's own function, ensureCollectionProfileInstalled.
// Release A and release B share a repository, a version and a byte-identical manifest. Only their
// code layers differ, so only their artifact digests differ. Nothing but the digest can tell them
// apart, and the second half of the journey tests exactly that.
//
// Real: the registry (registry:3.1.1 over plain HTTP); the installer core's OCI fetch, digest and
// blob checks, its config, profile, key and version checks, and its referrer lookup; the pin check
// ensureCollectionProfileInstalled makes on the installed files; the device's selection
// (selectedReleaseForPin); the run's binding (bindOptionalRunCoverageToRelease); the runner; the
// server; the device outbox and status.
//
// Stubbed, and only these: (1) the signature check, see stubSignatureCheck. (2) The signature
// object. The installer refuses an artifact that has none before it reaches the check, so the
// builder pushes a fabricated bundle per release. (3) The transport. The signed lock names ghcr.io,
// and the job's registry answers for it over plain HTTP; any other host is refused. (4) The pins.
// test/helpers/build-install-path-releases.ts computes them from the built bytes, not from the signed
// catalog. (5) The server's release, which each phase sets with __setLocalCollectorReleaseForTest,
// as J1 does. (6) The CLI's main() and its checked-in pin map: the journey passes the fixture pins
// to the same functions that map feeds.
//
// The registry is the one the managed-connector OCI job starts. To run it locally, push the two
// releases with test/helpers/build-install-path-releases.ts and export the two variables below.

const INSTALL_REGISTRY = process.env.PDPP_TEST_OCI_REGISTRY;
const INSTALL_PINS = process.env.PDPP_TEST_INSTALL_PATH_PINS;
const INSTALL_SKIP =
  INSTALL_REGISTRY === undefined || INSTALL_PINS === undefined
    ? "set PDPP_TEST_OCI_REGISTRY and PDPP_TEST_INSTALL_PATH_PINS (test/helpers/build-install-path-releases.ts writes the pins)"
    : false;

/** Owner-visible coverage for one connection, as the list and the detail both report it. */
interface CoverageView {
  readonly axis: string;
  readonly conditions: Record<string, string>;
  readonly reason: string | null;
}

/** A release the shipped path installed: its pin, its entrypoint, and the profile it carries. */
interface ShippedRelease {
  readonly entrypoint: string;
  readonly pin: CollectionProfilePin;
  readonly profile: ReleaseProfile;
}

/**
 * The SourceCoverageComplete reason a lane carries when the connector reported every store
 * collected and nothing contradicts it. The coverage axis stays `unknown`: the report is not
 * `complete`. A release mismatch has its own reason.
 */
const REPORTED_COLLECTED_REASON = "coverage_reported_collected";

/**
 * The installer core the shipped loader uses. ensureCollectionProfileInstalled resolves it from
 * packages/local-collector, so this resolves it from the same place, not from whichever copy this
 * test file happens to reach.
 */
async function loadShippedInstallerCore(): Promise<CollectionProfileInstallerCore> {
  const fromCollector = createRequire(
    new URL("../../packages/local-collector/package.json", import.meta.url),
  );
  const entry = fromCollector.resolve(
    "@opendatalabs/data-connectors-tools/installer-core",
  );
  return (await import(
    pathToFileURL(entry).href
  )) as CollectionProfileInstallerCore;
}

/**
 * Answers the installer's requests for ghcr.io, the registry the signed lock names, from the job's
 * registry over plain HTTP. Any other host is refused, so the journey cannot reach the network.
 */
function localRegistryFetch(
  registry: string,
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.hostname !== "ghcr.io") {
      throw new Error(
        `the install-path journey refuses to contact ${url.host}`,
      );
    }
    return fetch(`http://${registry}${url.pathname}${url.search}`, init);
  };
}

/**
 * The signature check, stubbed as the live-registry test stubs its verifier: it reports the identity
 * and issuer that stubVerifier reports, the publish workflow's, and it refuses any identity the
 * installer did not ask for. It does not check the bundle's signature, its certificate chain or its
 * transparency-log entry. That is the one step this journey does not prove, and the same step the
 * live-registry test does not prove either. `reported` collects each identity the check accepted.
 */
function stubSignatureCheck(
  reported: string[],
): (
  bundle: unknown,
  expected: { certificateIdentityURI: string; certificateIssuer: string },
) => Promise<void> {
  return async (_bundle, expected) => {
    // The stub ignores its input, as it does in the live-registry test.
    const verdict = await stubVerifier.verify({ digest: "", reference: "" });
    if (
      !new RegExp(expected.certificateIdentityURI).test(
        verdict.certificateIdentity,
      ) ||
      verdict.certificateIssuer !== expected.certificateIssuer
    ) {
      throw new Error(
        `the stub reports ${verdict.certificateIdentity} (${verdict.certificateIssuer}), which the installer does not accept`,
      );
    }
    reported.push(verdict.certificateIdentity);
  };
}

/**
 * Install one pinned release through the shipped path, calling ensureCollectionProfileInstalled as
 * the collector does. Only the installer core it loads is wrapped: its fetch goes to the job's
 * registry, its scheme is plain HTTP, and its signature check is the stub above.
 */
function installShipped(input: {
  readonly durableRoot: string;
  readonly installRoot: string;
  readonly pin: CollectionProfilePin;
  readonly reported: string[];
}): Promise<InstalledRelease> {
  const registry = INSTALL_REGISTRY as string;
  return ensureCollectionProfileInstalled({
    durableRoot: input.durableRoot,
    installRoot: input.installRoot,
    loadCore: async () => {
      const core = await loadShippedInstallerCore();
      return {
        ...core,
        installFromLock: (options) =>
          core.installFromLock({
            ...options,
            fetchImpl: localRegistryFetch(registry),
            ociScheme: "http",
            sigstoreVerifier: stubSignatureCheck(input.reported),
          }),
      };
    },
    pin: input.pin,
  });
}

/** The release the device selects for `pin`, read through the function the shipped collector reads it with. */
function selectedShipped(
  installRoot: string,
  pin: CollectionProfilePin,
): SelectedCollectionRelease {
  const selected = selectedReleaseForPin(pin, installRoot);
  assert.ok(
    selected,
    `the installed release ${pin.digest} passes its own pin check`,
  );
  return selected;
}

async function readShippedRelease(
  installed: InstalledRelease,
  pin: CollectionProfilePin,
): Promise<ShippedRelease> {
  const profile = JSON.parse(
    await readFile(
      join(installed.directory, COLLECTION_PROFILE_MANIFEST),
      "utf8",
    ),
  ) as ReleaseProfile;
  return { entrypoint: installed.entrypoint, pin, profile };
}

/**
 * The lane J1 builds (a server, an owner session, an enrolled device, and the catalog entry
 * narrowed to the release's streams), with the server pinned to `release`.
 */
async function withInstallLane(
  dir: string,
  release: ShippedRelease,
  run: (lane: Lane) => Promise<void>,
): Promise<void> {
  const server = await startServer({
    asPort: 0,
    dbPath: join(dir, "pdpp.sqlite"),
    ownerAuthPassword: OWNER_PASSWORD,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  __setLocalCollectorReleaseForTest(CONNECTOR_ID, {
    artifactDigest: release.pin.digest,
    manifest: release.profile,
  });
  try {
    const cookie = await ownerSessionCookie(asUrl);
    const enrolled = await enrollLaptop(asUrl, cookie);
    registerFixtureManifest(enrolled.connector_instance_id, release.profile);
    await run({
      asUrl,
      cookie,
      dir,
      enrolled,
      queuePath: join(dir, "outbox.sqlite"),
    });
  } finally {
    __setLocalCollectorReleaseForTest(CONNECTOR_ID, null);
    await closeTestServer(server);
    closeDb();
  }
}

/**
 * Run an installed entrypoint through the runner. The spec binds the release the way J1 does, and
 * carries the server's connector key as connector_id. The runner does not send connector_id to the
 * server, so the shipped collector's own id ("claude_code") would not change what the server sees.
 */
async function runInstalled(
  lane: Lane,
  release: ShippedRelease,
  mode: string,
  tag: string,
): Promise<RunOutcome> {
  const observePath = join(lane.dir, `start-${tag}.json`);
  const connector = bindOptionalRunCoverageToRelease(
    {
      args: [release.entrypoint, mode, observePath, tag],
      command: managedConnectorCommand(release.entrypoint),
      connector_id: CONNECTOR_ID,
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: STREAMS,
    },
    release.pin,
    release.profile,
  );
  const result = await runCollectorConnector({
    baseUrl: lane.asUrl,
    connector,
    deviceId: lane.enrolled.device_id,
    deviceToken: lane.enrolled.device_token,
    executionRoot: resolveExecutionRoot({ args: [release.entrypoint] }),
    outboxPolicy: { maxDrainIterations: 1, retryBackoffMs: 1 },
    queuePath: lane.queuePath,
    runId: tag,
    sourceInstanceId: lane.enrolled.source_instance_id,
  });
  return {
    observed: JSON.parse(await readFile(observePath, "utf8")) as Record<
      string,
      unknown
    >,
    result,
  };
}

function coverageView(body: Record<string, unknown>): CoverageView {
  const health = body.connection_health as {
    axes: { coverage: string };
    conditions: { reason?: string | null; type: string }[];
  };
  const report = body.collection_report as ProjectedStream[];
  return {
    axis: health.axes.coverage,
    conditions: Object.fromEntries(
      report.map((entry) => [entry.stream, entry.coverage_condition]),
    ),
    reason:
      health.conditions.find(
        (condition) => condition.type === "SourceCoverageComplete",
      )?.reason ?? null,
  };
}

/** The owner's view of the connection, read from the list and the detail. The two must agree. */
async function ownerCoverage(lane: Lane): Promise<CoverageView> {
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  const list = await requestJson(`${lane.asUrl}/_ref/connectors?limit=100`, {
    headers: { Cookie: lane.cookie },
  });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const row = ((list.body?.data ?? []) as Record<string, unknown>[]).find(
    (candidate) =>
      candidate.connection_id === lane.enrolled.connector_instance_id,
  );
  assert.ok(row, "the owner list projects the enrolled connection");
  const detail = await requestJson(
    `${lane.asUrl}/_ref/connectors/${CONNECTOR_ID}`,
    {
      headers: { Cookie: lane.cookie },
    },
  );
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  const fromList = coverageView(row);
  assert.deepEqual(
    coverageView(detail.body ?? {}),
    fromList,
    "list and detail agree on coverage and its reason",
  );
  return fromList;
}

/** Every journey fact set contains exactly one fact for each requested stream. */
function assertJourneyStreams(streams: readonly Record<string, unknown>[]): void {
  assert.equal(streams.length, 2, "facts exist for exactly two streams");
  assert.deepEqual(
    streams.map((stream) => stream.stream).sort(),
    ["messages", "sessions"],
    "facts name each requested stream exactly once"
  );
}

/** The stream facts the server stored for one terminal commit. The commit must exist. */
function requireRunStreams(runId: string): Record<string, unknown>[] {
  const streams = serverRunStreams(runId);
  assert.ok(streams, `the server committed run ${runId}`);
  assertJourneyStreams(streams);
  return streams;
}

test("J2-install: a release installed through the shipped collection-profile path reports collected; a replaced digest stops counting until its own run proves it", {
  skip: INSTALL_SKIP,
}, async () => {
  const base = await mkdtemp(join(tmpdir(), "pdpp-install-path-journey-"));
  const installRoot = join(base, "collection-profiles");
  const durableRoot = join(base, "collector-state");
  const reported: string[] = [];
  try {
    const pins = JSON.parse(await readFile(INSTALL_PINS as string, "utf8")) as {
      a: CollectionProfilePin;
      b: CollectionProfilePin;
    };
    const { a: pinA, b: pinB } = pins;
    const publishIdentity = (await loadShippedInstallerCore())
      .DEFAULT_OCI_SIGSTORE_CERTIFICATE_IDENTITY;

    // Install release A through the shipped path, and check what the device selects for its pin.
    const installedA = await installShipped({
      durableRoot,
      installRoot,
      pin: pinA,
      reported,
    });
    assert.equal(
      installedA.entrypoint,
      installedCollectionProfile(installRoot, pinA).entrypoint,
    );
    assert.ok(
      installedA.entrypoint.startsWith(installRoot),
      "the entrypoint lies inside the install store",
    );
    // The image and its source declaration referrer are each verified, so each install checks two signatures.
    assert.deepEqual(
      reported,
      [publishIdentity, publishIdentity],
      "the signature check ran for A's image and for its declaration referrer, both for the publish identity",
    );
    const releaseA = await readShippedRelease(installedA, pinA);
    const selectedA = selectedShipped(installRoot, pinA);
    assert.deepEqual(
      selectedA,
      {
        artifactDigest: pinA.digest,
        manifestFingerprint: hashCanonicalJson(releaseA.profile),
      },
      "the device selects A by its pin, from the installed profile",
    );

    await withInstallLane(base, releaseA, async (lane) => {
      // Phase 1: release A runs through its installed entrypoint, and the server and the device accept it.
      const a = await runInstalled(lane, releaseA, "complete", "a-install");
      assert.equal(
        a.observed.build,
        "release-a",
        "the installed release A's bytes ran",
      );
      assert.equal(
        a.observed.run_coverage_version,
        1,
        "START asked the installed connector for run coverage",
      );
      assert.equal(a.result.done?.status, "succeeded");
      assert.equal(serverRecordCount(lane, "sessions"), 2);
      assert.equal(serverRecordCount(lane, "messages"), 1);
      for (const stream of requireRunStreams("a-install")) {
        assert.equal(
          stream.artifact_digest,
          pinA.digest,
          "the server stores run A under digest A",
        );
        assert.equal(
          stream.manifest_fingerprint,
          selectedA.manifestFingerprint,
        );
        assert.equal(
          stream.binding_generation,
          sourceGeneration(lane),
          "bound to the source generation",
        );
      }
      assert.deepEqual(await ownerCoverage(lane), {
        axis: "unknown",
        conditions: { messages: "unknown", sessions: "unknown" },
        reason: REPORTED_COLLECTED_REASON,
      });
      const aDevice = deviceStatus(lane, selectedA);
      assert.equal(aDevice.terminal_coverage.verdict, "reported_collected");
      assert.equal(aDevice.lifecycle_state, "reported_collected");
      const aReceipts = deviceReceiptFacts(lane);
      assertJourneyStreams(aReceipts);
      assert.equal(
        aReceipts.length,
        2,
        "the device holds a receipt for both streams",
      );
      assert.ok(
        aReceipts.every(
          (fact) =>
            fact.artifact_digest === pinA.digest &&
            fact.manifest_fingerprint === selectedA.manifestFingerprint,
        ),
        "the device receipt names release A",
      );

      // Phase 2: install release B for the same source and select it. B does not run yet.
      const installedB = await installShipped({
        durableRoot,
        installRoot,
        pin: pinB,
        reported,
      });
      const releaseB = await readShippedRelease(installedB, pinB);
      assert.notEqual(
        installedB.directory,
        installedA.directory,
        "B installs beside A",
      );
      assert.equal(
        pinB.profileSha256,
        pinA.profileSha256,
        "the pins name one manifest, so the digest is the only difference",
      );
      assert.deepEqual(
        await readFile(join(installedB.directory, COLLECTION_PROFILE_MANIFEST)),
        await readFile(join(installedA.directory, COLLECTION_PROFILE_MANIFEST)),
        "the installed manifests are byte-identical",
      );
      assert.ok(
        existsSync(installedA.entrypoint),
        "installing B left release A in place",
      );
      assert.deepEqual(
        reported,
        [publishIdentity, publishIdentity, publishIdentity, publishIdentity],
        "B's image and its declaration referrer were checked too",
      );
      const selectedB = selectedShipped(installRoot, pinB);
      assert.equal(
        selectedB.artifactDigest,
        pinB.digest,
        "the device now selects B by its pin",
      );
      __setLocalCollectorReleaseForTest(CONNECTOR_ID, {
        artifactDigest: pinB.digest,
        manifest: releaseB.profile,
      });

      // Before any B run, neither side counts A's proof for B.
      assert.deepEqual(await ownerCoverage(lane), {
        axis: "unknown",
        conditions: { messages: "unknown", sessions: "unknown" },
        reason: "coverage_unknown_artifact_mismatch",
      });
      const bBefore = deviceStatus(lane, selectedB);
      assert.equal(bBefore.terminal_coverage.verdict, "not_current");
      assert.equal(bBefore.lifecycle_state, "coverage_not_current");
      // No A proof is relabelled as B: the device still holds only A's receipt, and the server still
      // records run A as A.
      const unchangedReceipts = deviceReceiptFacts(lane);
      assertJourneyStreams(unchangedReceipts);
      assert.ok(
        unchangedReceipts.every(
          (fact) => fact.artifact_digest === pinA.digest,
        ),
        "the device receipt still names release A",
      );
      assert.ok(
        requireRunStreams("a-install").every(
          (stream) => stream.artifact_digest === pinA.digest,
        ),
        "the server still records run A as release A",
      );

      // Phase 3: release B runs through its installed entrypoint, and proves itself.
      const b = await runInstalled(lane, releaseB, "complete", "b-install");
      assert.equal(
        b.observed.build,
        "release-b",
        "the installed release B's bytes ran",
      );
      assert.equal(b.result.done?.status, "succeeded");
      assert.ok(
        requireRunStreams("b-install").every(
          (stream) => stream.artifact_digest === pinB.digest,
        ),
        "the server stores run B under digest B",
      );
      assert.deepEqual(await ownerCoverage(lane), {
        axis: "unknown",
        conditions: { messages: "unknown", sessions: "unknown" },
        reason: REPORTED_COLLECTED_REASON,
      });
      const bDevice = deviceStatus(lane, selectedB);
      assert.equal(bDevice.terminal_coverage.verdict, "reported_collected");
      assert.equal(bDevice.lifecycle_state, "reported_collected");
      const bReceipts = deviceReceiptFacts(lane);
      assertJourneyStreams(bReceipts);
      assert.equal(
        bReceipts.length,
        2,
        "the device holds a receipt for both streams",
      );
      assert.ok(
        bReceipts.every(
          (fact) =>
            fact.artifact_digest === pinB.digest &&
            fact.manifest_fingerprint === selectedB.manifestFingerprint,
        ),
        "the device receipt names release B",
      );
      assert.ok(
        requireRunStreams("a-install").every(
          (stream) => stream.artifact_digest === pinA.digest,
        ),
        "run A is still recorded as release A after B reports collected",
      );
    });
  } finally {
    await rm(base, { force: true, recursive: true });
  }
});
