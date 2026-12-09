// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runtime-level tests for the owner-cancel cooperative-termination path added by
// openspec/changes/add-owner-run-cancellation-control.
//
// Unlike controller-cancel-run.test.js (which injects a fake runConnectorImpl
// and never spawns a child), these tests run the REAL `runConnector` against a
// REAL stub connector child process and a mock resource server, so they prove
// the runtime's process-signal behavior end to end:
//
//   - a connector that exits on SIGTERM after abort terminals as
//     `run.cancelled` with reason `owner_cancelled` (graceful);
//   - a connector that IGNORES SIGTERM is force-terminated via the existing
//     graceful-then-SIGKILL escalation and terminals as `run.cancelled` with
//     reason `owner_cancel_forced`;
//   - in both cases records already flushed to the RS before cancel are
//     preserved (the mock RS received the ingest POST), and no staged cursor
//     state is committed (the mock RS received NO `PUT /v1/state/...`), because
//     the run exits without `DONE status="succeeded"`;
//   - a non-terminal `run.cancel_requested` spine event and a terminal
//     `run.cancelled` spine event are recorded for the run.
//
// The stub emits one RECORD then one STATE (which flushes that stream's records
// to the RS and stages — but does not commit — the cursor), signals readiness on
// stderr, then idles. The test aborts the cancel signal as soon as the mock RS
// has received the ingest POST, guaranteeing the run is past START and actively
// collecting when cancellation lands.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import type { RuntimeRunConnectorResult } from "../runtime/index.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";

const STREAM = "items";

const MANIFEST = {
  connector_id: "runtime-cancel-stub",
  runtime_requirements: {},
  streams: [
    {
      name: STREAM,
      primary_key: "id",
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "0.1.0",
};

// A mock resource server that records every request by `${method} ${pathname}`.
// `ingested` resolves as soon as the first record-ingest POST lands, so the test
// can abort precisely when the run is actively collecting.
interface MockRsRequest {
  body: string;
  method: string | undefined;
  pathname: string;
}

function startMockRs() {
  const requests: MockRsRequest[] = [];
  let resolveIngested: () => void;
  const ingested = new Promise<void>((resolve) => {
    resolveIngested = resolve;
  });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      requests.push({ body, method: req.method, pathname });
      if (req.method === "POST" && pathname.startsWith("/v1/ingest/")) {
        const records_accepted = body.split("\n").filter(Boolean).length;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            records_accepted,
            records_attempted: records_accepted,
            records_rejected: 0,
            rejections: [],
          })
        );
        resolveIngested();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  return { ingested, requests, server };
}

// Writes a stub connector that reads START, emits one RECORD and one STATE,
// announces readiness on stderr, then idles forever. `ignoreSigterm` installs a
// no-op SIGTERM handler so the runtime must escalate to SIGKILL (the forced
// path). Records and state are emitted at module top level after START so the
// runtime flushes the record and stages the cursor before the test aborts.
function writeStub({ doneOnSigterm, ignoreSigterm }: { doneOnSigterm?: boolean; ignoreSigterm: boolean }): {
  stubPath: string;
  tmpDir: string;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-runtime-cancel-"));
  const stubPath = join(tmpDir, "stub.mjs");
  let sigtermLine = "// default SIGTERM disposition: terminate the process";
  if (ignoreSigterm) {
    sigtermLine = "process.on('SIGTERM', () => { /* deliberately ignore: force SIGKILL escalation */ });";
  }
  if (doneOnSigterm) {
    sigtermLine =
      "process.on('SIGTERM', () => { emit({ type: 'DONE', status: 'succeeded', records_emitted: 1 }); setTimeout(() => process.exit(0), 10); });";
  }
  writeFileSync(
    stubPath,
    `
import { createInterface } from 'node:readline';

${sigtermLine}

function emit(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

async function main() {
  // Read START.
  await new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.once('line', () => { rl.close(); resolve(); });
  });

  // One record, then a STATE checkpoint. Emitting STATE flushes this stream's
  // records to the RS (proving already-collected records survive cancel) and
  // stages — but does NOT commit — the cursor (no DONE will follow).
  emit({ type: 'RECORD', stream: '${STREAM}', key: 'r1', data: { id: 'r1' }, emitted_at: new Date().toISOString() });
  emit({ type: 'STATE', stream: '${STREAM}', cursor: { offset: 1 } });

  // Announce readiness; then idle until the runtime terminates us.
  process.stderr.write('STUB_READY\\n');
  setInterval(() => {}, 1000);
}

main();
`,
    "utf8"
  );
  chmodSync(stubPath, 0o755);
  return { stubPath, tmpDir };
}

interface FreshDb {
  dir: string;
  handle: ReturnType<typeof getDb>;
}

// Opens the DB without registering its teardown, for a test that must close it
// only after something else has finished using it. Returns what it opened.
function openFreshDb(): FreshDb {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-runtime-cancel-db-"));
  try {
    initDb(join(dir, "pdpp.sqlite"));
  } catch (error) {
    // No caller holds `dir` yet, so no teardown can remove it.
    rmSync(dir, { force: true, recursive: true });
    throw error;
  }
  return { dir, handle: getDb() };
}

// Closes only the handle openFreshDb opened, and only while it is still the
// current one: a teardown that runs late must not close a later test's DB.
function closeFreshDb({ dir, handle }: FreshDb): void {
  if (getDb() === handle) {
    closeDb();
  }
  rmSync(dir, { force: true, recursive: true });
}

function freshDb(t: TestContext): void {
  const fresh = openFreshDb();
  t.after(() => closeFreshDb(fresh));
}

interface SpineEventRow {
  connector_instance_id: string | null;
  event_type: string;
  status: string | null;
}

interface StructuredCancelOutcome {
  status: unknown;
  terminal_reason: unknown;
}

function asStructuredOutcome(value: unknown): StructuredCancelOutcome {
  assert.ok(value && typeof value === "object", "structured outcome");
  assert.ok("status" in value, "expected a status field");
  assert.ok("terminal_reason" in value, "expected a terminal_reason field");
  return value as StructuredCancelOutcome;
}

function spineEventsForRun(runId: string): SpineEventRow[] {
  const db = getDb();
  return db
    .prepare(
      "SELECT connector_instance_id, event_type, status FROM spine_events WHERE run_id = ? ORDER BY event_seq ASC"
    )
    .all(runId) as SpineEventRow[];
}

function assertRunEventsUseDefaultAccountBinding(runId: string): SpineEventRow[] {
  const events = spineEventsForRun(runId);
  const expectedConnectorInstanceId = makeDefaultAccountConnectorInstanceId(
    OWNER_AUTH_DEFAULT_SUBJECT_ID,
    MANIFEST.connector_id
  );
  assert.ok(events.length > 0, "runtime run persisted spine events");
  for (const event of events) {
    assert.equal(
      event.connector_instance_id,
      expectedConnectorInstanceId,
      `${event.event_type} keeps the direct runtime's exact default-account binding`
    );
  }
  return events;
}

async function runCancelScenario(
  t: TestContext,
  { doneOnSigterm, ignoreSigterm, runId }: { doneOnSigterm?: boolean; ignoreSigterm: boolean; runId: string }
) {
  freshDb(t);
  if (!ignoreSigterm) {
    // The runtime escalates to SIGKILL on its own 250 ms timer if the child has
    // not exited. A graceful scenario is about the child exiting on SIGTERM, not
    // about how fast the host lets it: freeze the timer, never tick it, so
    // the run ends on the child's own exit (the event this scenario asserts) and
    // a loaded host cannot turn `owner_cancelled` into `owner_cancel_forced`.
    // Nothing else in this scenario waits on setTimeout.
    t.mock.timers.enable({ apis: ["setTimeout"] });
  }
  const { server, requests, ingested } = startMockRs();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object", "expected an AddressInfo from an ephemeral listen(0)");
  const rsUrl = `http://127.0.0.1:${address.port}`;
  const { stubPath, tmpDir } = writeStub({ ...(doneOnSigterm === undefined ? {} : { doneOnSigterm }), ignoreSigterm });

  const controller = new AbortController();
  // Abort as soon as the RS has received the flushed record: the run is past
  // START and actively collecting, exactly the motivating mid-run case.
  ingested.then(() => controller.abort("owner_cancelled"));

  let outcome: RuntimeRunConnectorResult | null = null;
  let outcomeError: unknown = null;
  try {
    outcome = await runConnector({
      admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId }) => {
        await Promise.resolve();
        const exactId = makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
        assert.ok(connectorInstanceId === null || connectorInstanceId === exactId);
        assert.equal(ownerSubjectId, OWNER_AUTH_DEFAULT_SUBJECT_ID);
        return { connectorId, connectorInstanceId: exactId, ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID };
      },
      cancelSignal: controller.signal,
      collectionMode: "full_refresh",
      connectorId: MANIFEST.connector_id,
      connectorPath: stubPath,
      detailGapStore: {
        // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
        async listPendingGaps() {
          return [];
        },
        // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
        async markGapStatus() {
          return null;
        },
        // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
        async upsertPendingGap() {
          return null;
        },
      },
      manifest: MANIFEST,
      onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
      // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
      onProgress: () => {},
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      ownerToken: "test-owner-token",
      persistState: true,
      rsUrl,
      runId,
      state: null,
    });
  } catch (err) {
    outcomeError = err;
  } finally {
    server.close();
    rmSync(tmpDir, { force: true, recursive: true });
  }

  return { outcome, outcomeError, requests };
}

test("runtime owner-cancel: connector that exits on SIGTERM terminals as owner_cancelled", async (t) => {
  const runId = "run_cancel_graceful";
  const { outcome, outcomeError, requests } = await runCancelScenario(t, {
    ignoreSigterm: false,
    runId,
  });

  const result = asStructuredOutcome(outcome ?? outcomeError);
  assert.equal(result.status, "cancelled", "owner-cancelled run resolves status=cancelled");
  assert.equal(result.terminal_reason, "owner_cancelled", "graceful exit → owner_cancelled");

  // Records already flushed to the RS are preserved.
  const ingests = requests.filter((r) => r.method === "POST" && r.pathname.startsWith("/v1/ingest/"));
  assert.ok(ingests.length >= 1, "the flushed record reached the resource server");

  // No staged cursor state is committed: the run never sent DONE succeeded, so
  // the runtime never issued a PUT /v1/state/... commit.
  const stateCommits = requests.filter((r) => r.method === "PUT" && r.pathname.startsWith("/v1/state/"));
  assert.equal(stateCommits.length, 0, "staged cursor state is NOT committed on cancel");

  // Spine timeline records the request and a terminal run.cancelled.
  const events = assertRunEventsUseDefaultAccountBinding(runId).map((e) => e.event_type);
  assert.ok(events.includes("run.cancel_requested"), "a non-terminal run.cancel_requested is recorded");
  assert.ok(events.includes("run.cancelled"), "a terminal run.cancelled is recorded");
  assert.ok(!events.includes("run.failed"), "an owner-cancelled run does NOT terminal as run.failed");
});

test("runtime owner-cancel: connector that ignores SIGTERM is force-terminated → owner_cancel_forced", async (t) => {
  const runId = "run_cancel_forced";
  const { outcome, outcomeError, requests } = await runCancelScenario(t, {
    ignoreSigterm: true,
    runId,
  });

  if (outcomeError) {
    throw outcomeError;
  }
  const result = asStructuredOutcome(outcome ?? outcomeError);
  assert.equal(result.status, "cancelled", "force-cancelled run resolves status=cancelled");
  assert.equal(
    result.terminal_reason,
    "owner_cancel_forced",
    "a connector that ignores SIGTERM is escalated to SIGKILL → owner_cancel_forced"
  );

  // Same preservation guarantees as the graceful path.
  const ingests = requests.filter((r) => r.method === "POST" && r.pathname.startsWith("/v1/ingest/"));
  assert.ok(ingests.length >= 1, "the flushed record reached the resource server");
  const stateCommits = requests.filter((r) => r.method === "PUT" && r.pathname.startsWith("/v1/state/"));
  assert.equal(stateCommits.length, 0, "staged cursor state is NOT committed on forced cancel");

  const events = assertRunEventsUseDefaultAccountBinding(runId).map((e) => e.event_type);
  assert.ok(events.includes("run.cancel_requested"), "a non-terminal run.cancel_requested is recorded");
  assert.ok(events.includes("run.cancelled"), "a terminal run.cancelled is recorded");
  assert.ok(!events.includes("run.failed"), "a force-cancelled run does NOT terminal as run.failed");
});

test("runtime owner-cancel: a raced successful DONE still returns the cancelled result", async (t) => {
  const runId = "run_cancel_raced_done";
  const { outcome, outcomeError, requests } = await runCancelScenario(t, {
    doneOnSigterm: true,
    ignoreSigterm: false,
    runId,
  });

  if (outcomeError) {
    throw outcomeError;
  }
  const result = asStructuredOutcome(outcome ?? outcomeError);
  assert.equal(result.status, "cancelled");
  assert.equal(result.terminal_reason, "owner_cancelled");
  assert.equal(
    requests.some((request) => request.method === "PUT" && request.pathname.startsWith("/v1/state/")),
    false,
    "a raced successful DONE cannot commit staged state after cancellation"
  );
  const events = assertRunEventsUseDefaultAccountBinding(runId).map((event) => event.event_type);
  assert.ok(events.includes("run.cancelled"));
  assert.ok(!events.includes("run.completed"));
});

// A connector blocked on an INTERACTION stays blocked until the runtime sends
// INTERACTION_RESPONSE. Cancellation and the scheduler timeout must settle that
// wait instead of holding the run for the interaction's own timeout.
for (const { abortReason, expectedStatus, expectedTerminalEvent } of [
  { abortReason: "owner_cancelled", expectedStatus: "cancelled", expectedTerminalEvent: "run.cancelled" },
  { abortReason: "run_timed_out", expectedStatus: "failed", expectedTerminalEvent: "run.failed" },
]) {
  test(`runtime ${abortReason === "owner_cancelled" ? "owner-cancel" : abortReason}: a run blocked on an INTERACTION ends without an answer`, { timeout: 10_000 }, async (t) => {
    const controller = new AbortController();
    let releaseHandler: () => void = () => undefined;
    const teardown: { outcome?: Promise<unknown>; fresh?: FreshDb; tmpDir?: string } = {};
    // One ordered teardown, registered before anything can fail, so it
    // tolerates what was never opened. Node runs after hooks in registration
    // order, so separate hooks for the DB, the directory and the release would
    // close the DB and delete the stub before the run had ended. Whether the
    // test passes, fails or times out: release the pending handler, re-request
    // cancellation, wait for the run to settle (its terminal write and child
    // cleanup), then close this test's DB and remove its directories. Node
    // does not cancel this continuation when the hook's timeout fires, so it
    // closes the DB only while it is still the current one. The hook timeout
    // bounds a run that never settles; it is Node's own, not a timer in this
    // file.
    t.after(
      async () => {
        releaseHandler();
        controller.abort(abortReason);
        await teardown.outcome;
        if (teardown.fresh) {
          closeFreshDb(teardown.fresh);
        }
        if (teardown.tmpDir) {
          rmSync(teardown.tmpDir, { force: true, recursive: true });
        }
      },
      { timeout: 10_000 }
    );
    teardown.fresh = openFreshDb();
    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-runtime-cancel-interaction-"));
    teardown.tmpDir = tmpDir;
    const stubPath = join(tmpDir, "stub.mjs");
    writeFileSync(
      stubPath,
      `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.once('line', () => {
  process.stdout.write(JSON.stringify({
    type: 'INTERACTION', request_id: 'int_otp', kind: 'otp', message: 'Enter the code', timeout_seconds: 600,
  }) + '\\n');
});
setInterval(() => {}, 1000);
`,
      "utf8"
    );
    const runId = `run_cancel_blocked_interaction_${abortReason === "owner_cancelled" ? "owner" : abortReason}`;
    // The cancellation budget is measured from the observed interaction, not
    // from server setup: freshDb, the stub write and the child spawn cannot
    // eat into it. No timer (the real-wait ratchet counts one): the elapsed
    // check after the run ends catches a late settle, and the test timeout
    // above stays as the ceiling for a run that never ends.
    let interactionObservedAt: number | undefined;
    teardown.outcome = runConnector({
      admitRunConnection: async ({ connectorId }) => {
        await Promise.resolve();
        const exactId = makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
        return { connectorId, connectorInstanceId: exactId, ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID };
      },
      cancelSignal: controller.signal,
      collectionMode: "full_refresh",
      connectorId: MANIFEST.connector_id,
      connectorPath: stubPath,
      manifest: { ...MANIFEST, capabilities: { human_interaction: ["otp"] } },
      // An owner who never answers: the handler settles only when the test
      // releases it after the assertions.
      onInteraction: (interaction) => {
        interactionObservedAt ??= performance.now();
        setImmediate(() => controller.abort(abortReason));
        return new Promise((resolve) => {
          releaseHandler = () =>
            resolve({ request_id: interaction.request_id, status: "cancelled", type: "INTERACTION_RESPONSE" });
        });
      },
      onProgress: () => undefined,
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      ownerToken: "test-owner-token",
      rsUrl: "http://127.0.0.1:9",
      runId,
      state: null,
    }).then(
      (value) => value,
      (err: unknown) => err
    );
    const settled = await teardown.outcome;
    releaseHandler();
    // The guard first, so the elapsed check cannot pass vacuously on a run
    // that ended without ever reaching its interaction.
    assert.notEqual(
      interactionObservedAt,
      undefined,
      "the run must observe its pending INTERACTION before it can end"
    );
    assert.ok(
      interactionObservedAt !== undefined &&
        performance.now() - interactionObservedAt < 5_000,
      "the run must end within the kill grace, not the 600 s interaction timeout"
    );

    assert.equal((settled as { status?: unknown }).status, expectedStatus);
    const events = spineEventsForRun(runId);
    const types = events.map((event) => event.event_type);
    assert.deepEqual(
      types.filter((type) => type === "run.cancelled" || type === "run.failed" || type === "run.completed"),
      [expectedTerminalEvent],
      "exactly one terminal event"
    );
    assert.deepEqual(
      events.filter((event) => event.event_type === "run.interaction_completed").map((event) => event.status),
      ["cancelled"],
      "the pending interaction settles once, as cancelled"
    );
  });
}
