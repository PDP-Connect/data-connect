// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import { loadSyncState } from "../runtime/index.ts";
import {
  DEFAULT_TEST_OWNER_SUBJECT_ID,
  MINIMAL_MANIFEST,
  asRuntimeError,
  buildMultiStreamManifest,
  checkpointSummaryOf,
  closeHttpServer,
  closeServer,
  createTestConnector,
  cursorEventKey,
  eventCursorKey,
  fetchJson,
  fetchRecords,
  issueOwnerToken,
  requireRunId,
  runTestConnector,
  serverPort,
  setupConnector,
  startTestServer,
  closeTrackedTestServers,
  type RuntimeRunConnectorError,
  type TimelineBody,
  withTestSourceDeclaration,
} from "./collection-profile.fixture.ts";

describe("Collection Profile conformance", () => {
  after(closeTrackedTestServers);

  // ── 8. Failed DONE ingests the remaining validated records but commits no STATE ──

  test("DONE(failed) flushes remaining buffered records but commits no STATE", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    // Connector emits a record then fails. The record is validated and already
    // emitted, so it is ingested (as a mid-run batch would be); only STATE is
    // withheld on a failed run.
    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "should_not_persist", value: "fail" },
        emitted_at: new Date().toISOString(),
        key: "should_not_persist",
        stream: "items",
        type: "RECORD",
      },
      {
        error: { message: "Upstream rate limit exceeded", retryable: true },
        records_emitted: 1,
        status: "failed",
        type: "DONE",
      },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(checkpointSummaryOf(result).mode, "checkpointed_streaming");
      assert.equal(checkpointSummaryOf(result).commit_status, "not_committed");
      assert.equal(checkpointSummaryOf(result).records_flushed, 1);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);
      assert.equal(result.terminal_reason, "connector_reported_failed");
      assert.deepEqual(result.connector_error, {
        message: "Upstream rate limit exceeded",
        retryable: true,
      });

      // Check RS — the record is present
      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const found = bodyRecords.find((r) => r.data?.id === "should_not_persist");
      assert.ok(found, "Validated records from a failed run are ingested");

      const asUrl = `http://localhost:${asPort}`;
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted when the connector reports DONE(failed)");
      assert.equal(failedEvent.data.reason, "connector_reported_failed");
      assert.equal(failedEvent.data.records_flushed, 1);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      assert.equal(failedEvent.data.connector_error_message, "Upstream rate limit exceeded");
      assert.equal(failedEvent.data.connector_error_retryable, true);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "DONE.error.message keeps a lowercase error code and still redacts machine secrets and the run's credential",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      // A lowercase snake_case passphrase is the shape the word rule keeps, so
      // only identity redaction can catch it.
      const runCredential = "correct_horse_battery_staple";
      // Assembled at runtime so secret scanners do not flag the fixture.
      const machineSecret = ["sk", "live", "51HxYzAbCdEfGhIjKlMnOp"].join("_");
      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            message: `chase_unexpected: additional_browser_page_forbidden: use the owned run page; login failed for ${runCredential}; key ${machineSecret}`,
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
          staticSecretEnv: { TEST_CONNECTION_PASSWORD: runCredential },
        });
        assert.equal(result.status, "failed");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `http://localhost:${asPort}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected run.failed");
        assert.equal(
          failedEvent.data.connector_error_message,
          "chase_unexpected: additional_browser_page_forbidden: use the owned run page; login failed for [REDACTED]; key [REDACTED]"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("DONE(failed) after staging multiple stream checkpoints still commits none of them", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const manifest = buildMultiStreamManifest("test-multi-stream-done-failed");
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "stream_items_done_failed", value: "items done failed" },
        emitted_at: new Date().toISOString(),
        key: "stream_items_done_failed",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_items_done_failed" }, stream: "items", type: "STATE" },
      {
        data: { id: "stream_other_done_failed", value: "other done failed" },
        emitted_at: new Date().toISOString(),
        key: "stream_other_done_failed",
        stream: "other_items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_other_done_failed" }, stream: "other_items", type: "STATE" },
      { records_emitted: 2, status: "failed", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(checkpointSummaryOf(result).records_flushed, 2);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 2);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(
        !(state && (state.items || state.other_items)),
        "no stream checkpoint should persist after DONE(failed)"
      );

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const stagedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_staged");
      const advancedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_advanced");
      assert.equal(stagedEvents.length, 2);
      assert.equal(advancedEvents.length, 0);
      assert.deepEqual(
        new Set(stagedEvents.map((event) => eventCursorKey(event))),
        new Set([
          cursorEventKey("items", "cursor_items_done_failed"),
          cursorEventKey("other_items", "cursor_other_done_failed"),
        ])
      );

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted when the connector reports DONE(failed)");
      assert.equal(failedEvent.data.reason, "connector_reported_failed");
      assert.equal(failedEvent.data.records_flushed, 2);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 2);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "malformed DONE.error envelopes are rejected as protocol violations before terminal artifacts are recorded as connector failures",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        { error: "definitely_not_an_object", records_emitted: 0, status: "failed", type: "DONE" },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector emitted invalid DONE\.error/);
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(capturedError.connector_error, null);
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for malformed DONE.error envelopes");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
        assert.ok(
          !("connector_error_message" in failedEvent.data),
          "malformed DONE.error data must not enter durable artifacts"
        );
        assert.ok(
          !("connector_error_retryable" in failedEvent.data),
          "malformed DONE.error data must not enter durable artifacts"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  // Oracle: Section 5.8 (DONE.error shape) and the owner-visibility rule in Section
  // 5.11 (the connector's own DONE.error.message stays visible with the diagnosis).
  // The run fails as connector_protocol_violation. The bounded message is kept, the
  // unsupported field's VALUE never reaches durable artifacts, and the connector's
  // retryable claim gives no retry authority. Plausible defect caught: an invalid
  // envelope's unsupported value (or its retryable:true) leaking into the terminal
  // record or restarting the run. Backend: memory profile, child process.
  test(
    "DONE.error with unsupported fields is a protocol violation: the bounded connector message stays visible, the unsupported value and retryable claim do not",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: { hint: "upstream_rate_limit", message: "rate limited", retryable: true },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector emitted invalid DONE\.error: unsupported fields hint/);
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            // The bounded connector message stays visible with the diagnosis (Section 5.11).
            assert.equal(capturedError.connector_error?.message, "rate limited");
            // The connector's retryable:true is a claim with no retry authority.
            assert.notEqual(capturedError.connector_error?.retryable, true);
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for DONE.error envelopes with unsupported fields");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
        // The connector's bounded message is durable diagnosis (Section 5.11).
        assert.equal(failedEvent.data.connector_error_message, "rate limited");
        assert.notEqual(failedEvent.data.connector_error_retryable, true);
        // The unsupported field's value must never reach a durable artifact.
        assert.ok(
          !JSON.stringify(runTimeline).includes("upstream_rate_limit"),
          "an unsupported DONE.error field's value must not enter durable artifacts"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  // Section 5.8: successful DONE cannot carry a terminal connector error. This
  // contradiction is a protocol failure and must not be published as a valid
  // connector error. Failed-DONE message preservation is tested separately.
  test(
    "DONE(succeeded) with terminal error details is a protocol violation before success artifacts are recorded",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: { message: "contradictory terminal detail", retryable: false },
          records_emitted: 0,
          status: "succeeded",
          type: "DONE",
        },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /succeeded runs must not include terminal error details/);
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(capturedError.connector_error, null);
            return true;
          }
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for contradictory DONE(succeeded)+error envelopes");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
        assert.ok(!("connector_error_message" in failedEvent.data));
        assert.ok(!("connector_error_retryable" in failedEvent.data));
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(cancelled) after staging a checkpoint commits nothing and records a cancelled terminal run",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "cancelled_terminal_record", value: "before_cancelled_done" },
          emitted_at: new Date().toISOString(),
          key: "cancelled_terminal_record",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { cursor: "cursor_before_cancelled_done" }, stream: "items", type: "STATE" },
        {
          error: { message: "User denied follow-up verification", retryable: false },
          records_emitted: 1,
          status: "cancelled",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "incremental",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "cancelled");
        assert.equal(result.exit_code, 1);
        assert.equal(checkpointSummaryOf(result).commit_status, "not_committed");
        assert.equal(checkpointSummaryOf(result).records_flushed, 1);
        assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
        assert.equal(checkpointSummaryOf(result).state_streams_staged, 1);
        assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);
        assert.deepEqual(result.connector_error, {
          message: "User denied follow-up verification",
          retryable: false,
        });

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE status is cancelled");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "cancelled_terminal_record");
        assert.ok(
          found,
          "records flushed before DONE(cancelled) should remain durable under the checkpointed streaming model"
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted when the connector reports DONE(cancelled)");
        assert.equal(failedEvent.status, "cancelled");
        assert.equal(failedEvent.data.reason, "connector_reported_cancelled");
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
        assert.equal(failedEvent.data.exit_code, undefined);
        assert.equal(failedEvent.data.connector_error_message, "User denied follow-up verification");
        assert.equal(failedEvent.data.connector_error_retryable, false);
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(cancelled) with an exit code of 0 is treated as a protocol violation and commits no checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-cancelled-exit-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_cancelled_exit_mismatch',
    data: { id: 'done_cancelled_exit_mismatch', value: 'before_cancelled_exit_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_cancelled_exit_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'cancelled',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE(cancelled) exits with code 0");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_cancelled_exit_mismatch");
        assert.ok(found, "records flushed before the DONE(cancelled) exit mismatch should remain durable");

        assert.ok(capturedError?.run_id, "run_id should be attached to cancelled DONE/exit protocol violations");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for DONE(cancelled)/exit protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.exit_code, 0);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(cancelled) with mismatched records_emitted is treated as a protocol violation and still commits no checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-cancelled-count-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_cancelled_count_mismatch',
    data: { id: 'done_cancelled_count_mismatch', value: 'before_cancelled_count_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_cancelled_count_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'cancelled',
    records_emitted: 2,
  }) + '\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector reported records_emitted 2 but runtime observed 1/);
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE(cancelled) reports the wrong record count");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_cancelled_count_mismatch");
        assert.ok(found, "records flushed before the cancelled terminal count mismatch should remain durable");

        assert.ok(
          capturedError?.run_id,
          "run_id should be attached to cancelled DONE.records_emitted protocol violations"
        );
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for cancelled DONE.records_emitted protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_emitted, 1);
        assert.equal(failedEvent.data.reported_records_emitted, 2);
        assert.equal(failedEvent.data.exit_code, 1);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test("messages after DONE are treated as protocol violations and prevent checkpoint commit", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-after-done-violation-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'before_done_violation',
    data: { id: 'before_done_violation', value: 'before_done' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_before_done_violation' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'after_done_violation',
    data: { id: 'after_done_violation', value: 'after_done' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
      "utf-8"
    );

    try {
      let capturedError: RuntimeRunConnectorError | undefined;
      await assert.rejects(
        runTestConnector({
          collectionMode: "incremental",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        }),
        (err) => {
          capturedError = asRuntimeError(err);
          assert.equal(capturedError.failure_reason, "connector_protocol_violation");
          assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
          assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
          assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
          assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
          assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
          return true;
        }
      );

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(!state?.items, "STATE should not persist when a post-DONE protocol violation invalidates the run");

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
      const records = bodyRecords;
      const persistedIds = new Set(records.map((record) => record.data?.id));
      assert.ok(
        persistedIds.has("before_done_violation"),
        "records flushed before the terminal violation should remain durable"
      );
      assert.ok(
        !persistedIds.has("after_done_violation"),
        "records emitted after DONE should never be durably written"
      );

      assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
      );
      const runTypes = (runTimeline.data || []).map((event) => event.event_type);
      assert.ok(runTypes.includes("run.state_staged"));
      assert.ok(!runTypes.includes("run.state_advanced"));
      assert.ok(!runTypes.includes("run.completed"));
      assert.ok(runTypes.includes("run.failed"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted for post-DONE protocol violations");
      assert.equal(failedEvent.data.reason, "connector_protocol_violation");
      assert.equal(failedEvent.data.records_flushed, 1);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 1);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "PROGRESS after DONE is treated as a protocol violation and never enters durable run artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-post-done-progress-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'PROGRESS',
    stream: 'items',
    message: 'after done should be rejected',
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when a post-DONE progress violation invalidates the run");

        assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(!runTypes.includes("run.progress_reported"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for post-DONE progress violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "INTERACTION after DONE is treated as a protocol violation and never enters durable run artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-post-done-interaction-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'INTERACTION',
    request_id: 'after_done_interaction',
    kind: 'manual_action',
    message: 'after done should be rejected',
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({
              request_id: "after_done_interaction",
              status: "success",
              type: "INTERACTION_RESPONSE",
            }),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when a post-DONE interaction violation invalidates the run");

        assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(!runTypes.includes("run.interaction_required"));
        assert.ok(!runTypes.includes("run.interaction_completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for post-DONE interaction violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "SKIP_RESULT after DONE is treated as a protocol violation and never enters durable run artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-post-done-skip-result-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'SKIP_RESULT',
    stream: 'items',
    reason: 'after_done',
    message: 'after done should be rejected',
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when a post-DONE skip violation invalidates the run");

        assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(!runTypes.includes("run.stream_skipped"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for post-DONE skip violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "STATE after DONE is treated as a protocol violation and never stages checkpoint artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-post-done-state-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { after: 'after_done_state' },
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE emitted after DONE should never persist");

        assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(!runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for post-DONE state violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "invalid JSONL after DONE is treated as a protocol violation and never records completion artifacts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-post-done-invalid-jsonl-violation-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 0,
  }) + '\\n');
  process.stdout.write('this is not valid jsonl after done\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(capturedError.terminal_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector emitted invalid JSONL after DONE:/);
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 0);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when post-DONE invalid JSONL invalidates the run");

        assert.ok(capturedError?.run_id, "run_id should be attached to protocol violation errors");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for post-DONE invalid JSONL");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_flushed, 0);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(succeeded) with a non-zero exit code is treated as a protocol violation and prevents checkpoint commit",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-succeeded-exit-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_succeeded_exit_mismatch',
    data: { id: 'done_succeeded_exit_mismatch', value: 'before_exit_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_succeeded_exit_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE(succeeded) exits non-zero");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_succeeded_exit_mismatch");
        assert.ok(found, "records flushed before the terminal exit-code mismatch should remain durable");

        assert.ok(capturedError?.run_id, "run_id should be attached to DONE/exit protocol violations");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for DONE/exit protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.exit_code, 1);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(failed) with an exit code of 0 is treated as a protocol violation and commits no checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-failed-exit-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_failed_exit_mismatch',
    data: { id: 'done_failed_exit_mismatch', value: 'before_failed_exit_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_failed_exit_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'failed',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE(failed) exits with code 0");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_failed_exit_mismatch");
        assert.ok(found, "records flushed before the DONE(failed) exit mismatch should remain durable");

        assert.ok(capturedError?.run_id, "run_id should be attached to failed-DONE/exit protocol violations");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for DONE/exit protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.exit_code, 0);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(succeeded) with mismatched records_emitted is treated as a protocol violation and prevents checkpoint commit",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-succeeded-count-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_succeeded_count_mismatch',
    data: { id: 'done_succeeded_count_mismatch', value: 'before_count_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_succeeded_count_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 2,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector reported records_emitted 2 but runtime observed 1/);
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(
          !state?.items,
          "STATE should not persist when DONE.records_emitted mismatches the observed record count"
        );

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_succeeded_count_mismatch");
        assert.ok(found, "records flushed before the terminal count mismatch should remain durable");

        assert.ok(capturedError?.run_id, "run_id should be attached to DONE.records_emitted protocol violations");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for DONE.records_emitted protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_emitted, 1);
        assert.equal(failedEvent.data.reported_records_emitted, 2);
        assert.equal(failedEvent.data.exit_code, 0);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE(failed) with mismatched records_emitted is treated as a protocol violation and still commits no checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-failed-count-mismatch-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_failed_count_mismatch',
    data: { id: 'done_failed_count_mismatch', value: 'before_failed_count_mismatch' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_failed_count_mismatch' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'failed',
    records_emitted: 2,
  }) + '\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector reported records_emitted 2 but runtime observed 1/);
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE(failed) reports the wrong record count");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_failed_count_mismatch");
        assert.ok(found, "records flushed before the failed terminal count mismatch should remain durable");

        assert.ok(
          capturedError?.run_id,
          "run_id should be attached to failed DONE.records_emitted protocol violations"
        );
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for failed DONE.records_emitted protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_emitted, 1);
        assert.equal(failedEvent.data.reported_records_emitted, 2);
        assert.equal(failedEvent.data.exit_code, 1);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "DONE with an invalid status is treated as a protocol violation and commits no checkpoints",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-done-invalid-status-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'done_invalid_status',
    data: { id: 'done_invalid_status', value: 'before_invalid_done' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_done_invalid_status' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'mystery',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.equal(capturedError.failure_reason, "connector_protocol_violation");
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(capturedError.message, /Connector emitted invalid DONE status: mystery/);
            assert.equal(checkpointSummaryOf(capturedError).mode, "checkpointed_streaming");
            assert.equal(checkpointSummaryOf(capturedError).commit_status, "not_committed");
            assert.equal(checkpointSummaryOf(capturedError).records_flushed, 1);
            assert.equal(checkpointSummaryOf(capturedError).buffered_records_dropped, 0);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 1);
            assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 0);
            return true;
          }
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when DONE.status is invalid");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=10");
        const records = bodyRecords;
        const found = records.find((record) => record.data?.id === "done_invalid_status");
        assert.ok(found, "records flushed before the invalid DONE status should remain durable");

        assert.ok(capturedError?.run_id, "run_id should be attached to invalid DONE.status protocol violations");
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));
        assert.ok(runTypes.includes("run.failed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted for invalid DONE.status protocol violations");
        assert.equal(failedEvent.data.reason, "connector_protocol_violation");
        assert.equal(failedEvent.data.records_emitted, 1);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "unexpected connector exit before STATE fails the run, preserves no state, and leaves buffered records unflushed",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-crash-connector-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'crash_before_state', data: { id: 'crash_before_state', value: 'before_state' }, emitted_at: new Date().toISOString() }) + '\\n');
    process.stderr.write('connector crashed unexpectedly\\n');
    rl.close();
    process.exit(1);
  }
});
`,
        "utf-8"
      );

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.equal(result.exit_code, 1);

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when the connector exits without DONE");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
        const found = bodyRecords.find((r) => r.data?.id === "crash_before_state");
        assert.ok(!found, "Buffered records should remain unflushed when the connector exits before STATE");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test(
    "unexpected connector exit after STATE fails the run, preserves no state, and records run.failed",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-crash-after-state-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'crash_after_state', data: { id: 'crash_after_state', value: 'after_state' }, emitted_at: new Date().toISOString() }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'STATE', stream: 'items', cursor: { cursor: 'cursor_before_crash' } }) + '\\n');
    process.stderr.write('connector crashed unexpectedly\\n');
    rl.close();
    process.exit(1);
  }
});
`,
        "utf-8"
      );

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.equal(result.exit_code, 1);

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "STATE should not persist when the connector exits without DONE");

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
        const found = bodyRecords.find((r) => r.data?.id === "crash_after_state");
        assert.ok(found, "Records flushed by STATE may already be durably ingested before the connector exits");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.failed"));
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(!runTypes.includes("run.state_advanced"));
        assert.ok(!runTypes.includes("run.completed"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
        assert.equal(failedEvent.data.reason, "connector_exit_without_done");
        assert.equal(failedEvent.data.exit_code, 1);
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 0);
        assert.equal(failedEvent.data.state_streams_staged, 1);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  test("graceful connector exit without DONE still fails the run and records run.failed", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-graceful-exit-"));
    const connectorPath = join(tmpDir, "connector.mjs");
    writeFileSync(
      connectorPath,
      `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'START') {
    process.stdout.write(JSON.stringify({ type: 'RECORD', stream: 'items', key: 'graceful_exit_no_done', data: { id: 'graceful_exit_no_done', value: 'graceful_exit' }, emitted_at: new Date().toISOString() }) + '\\n');
    rl.close();
    process.exit(0);
  }
});
`,
      "utf-8"
    );

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(result.exit_code, 0);

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(!state?.items, "STATE should not persist when the connector exits without DONE");

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const found = bodyRecords.find((r) => r.data?.id === "graceful_exit_no_done");
      assert.ok(!found, "Buffered records should remain unflushed when the connector exits cleanly without DONE");

      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "run.failed should be emitted when the connector exits without DONE");
      assert.equal(failedEvent.data.reason, "connector_exit_without_done");
      assert.equal(failedEvent.data.exit_code, 0);
      assert.equal(failedEvent.data.records_flushed, 0);
      assert.equal(failedEvent.data.buffered_records_dropped, 1);
      assert.equal(failedEvent.data.state_streams_staged, 0);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "invalid ingest response at STATE fails specifically and preserves dropped-tail accounting",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort } = server;
      const asUrl = `http://localhost:${asPort}`;
      const connectorId = "invalid-ingest-response";
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: connectorId,
        streams: [
          ...MINIMAL_MANIFEST.streams,
          {
            name: "bodies",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                value: { type: "string" },
              },
              required: ["id"],
              type: "object",
            },
            semantics: "append_only",
          },
        ],
      };
      const previousBatchSize = process.env.PDPP_RUNTIME_BATCH_SIZE;
      process.env.PDPP_RUNTIME_BATCH_SIZE = "3";
      const itemBatchSizes: number[] = [];
      let bodiesFlushAttempted = false;

      const rsServer = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        const lines = Buffer.concat(chunks)
          .toString("utf8")
          .split("\n")
          .filter((line) => line.trim());

        if (req.method === "POST" && url.pathname === "/v1/ingest/items") {
          itemBatchSizes.push(lines.length);
          if (itemBatchSizes.length === 1) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                records_accepted: lines.length,
                records_attempted: lines.length,
                records_rejected: 0,
                rejections: [],
              })
            );
            return;
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("accepted but not json");
          return;
        }

        if (req.method === "POST" && url.pathname === "/v1/ingest/bodies") {
          bodiesFlushAttempted = true;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "bodies_should_remain_buffered" }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "item_1", value: "one" },
          emitted_at: new Date().toISOString(),
          key: "item_1",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "item_2", value: "two" },
          emitted_at: new Date().toISOString(),
          key: "item_2",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "item_3", value: "three" },
          emitted_at: new Date().toISOString(),
          key: "item_3",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "body_1", value: "body one" },
          emitted_at: new Date().toISOString(),
          key: "body_1",
          stream: "bodies",
          type: "RECORD",
        },
        {
          data: { id: "body_2", value: "body two" },
          emitted_at: new Date().toISOString(),
          key: "body_2",
          stream: "bodies",
          type: "RECORD",
        },
        {
          data: { id: "item_4", value: "four" },
          emitted_at: new Date().toISOString(),
          key: "item_4",
          stream: "items",
          type: "RECORD",
        },
        {
          data: { id: "item_5", value: "five" },
          emitted_at: new Date().toISOString(),
          key: "item_5",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { cursor: "after_item_5" }, stream: "items", type: "STATE" },
        { records_emitted: 7, status: "succeeded", type: "DONE" },
      ]);

      try {
        await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
        const rsPort = serverPort(rsServer);

        const registerResp = await fetchJson(`${asUrl}/connectors`, {
          body: JSON.stringify(withTestSourceDeclaration(manifest)),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
        assert.equal(registerResp.status, 201);
        const ownerToken = await issueOwnerToken(asUrl, DEFAULT_TEST_OWNER_SUBJECT_ID);

        let rejected: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          async () => {
            await runTestConnector({
              collectionMode: "incremental",
              connectorId,
              connectorPath,
              manifest,
              onInteraction: async () => ({}),
              ownerToken,
              persistState: true,
              rsUrl: `http://localhost:${rsPort}`,
              state: null,
            });
          },
          (err) => {
            rejected = asRuntimeError(err);
            assert.equal(rejected.failure_reason, "ingest_response_invalid");
            assert.equal(rejected.terminal_reason, "ingest_response_invalid");
            assert.equal(checkpointSummaryOf(rejected).records_flushed, 3);
            assert.equal(checkpointSummaryOf(rejected).buffered_records_dropped, 4);
            assert.equal(checkpointSummaryOf(rejected).state_streams_staged, 0);
            assert.equal(checkpointSummaryOf(rejected).state_streams_committed, 0);
            // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
            assert.match(rejected.message, /Ingest response for items was invalid after HTTP 200/);
            return true;
          }
        );

        assert.deepEqual(itemBatchSizes, [3, 2]);
        assert.equal(
          bodiesFlushAttempted,
          false,
          "sibling buffered streams should not be flushed after the ingest response failure"
        );

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(rejected))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent);
        assert.equal(failedEvent.data.reason, "ingest_response_invalid");
        assert.equal(failedEvent.data.records_emitted, 7);
        assert.equal(failedEvent.data.records_flushed, 3);
        assert.equal(failedEvent.data.buffered_records_dropped, 4);
        assert.deepEqual(failedEvent.data.ingest_failure, {
          batch_size: 2,
          http_status: 200,
          phase: "parse_response",
          response_body_bytes: 21,
          response_content_type: "application/json",
          stream: "items",
        });
      } finally {
        if (previousBatchSize === undefined) {
          delete process.env.PDPP_RUNTIME_BATCH_SIZE;
        } else {
          process.env.PDPP_RUNTIME_BATCH_SIZE = previousBatchSize;
        }
        cleanup();
        await closeHttpServer(rsServer);
        await closeServer(server);
      }
    }
  );

  test(
    "unexpected connector exit after a batch flush preserves flushed records but drops the remaining buffered tail",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort);
      const previousBatchSize = process.env.PDPP_RUNTIME_BATCH_SIZE;
      process.env.PDPP_RUNTIME_BATCH_SIZE = "50";

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-partial-flush-"));
      const connectorPath = join(tmpDir, "connector.mjs");
      writeFileSync(
        connectorPath,
        `
import { createInterface } from 'readline';

const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  for (let i = 1; i <= 51; i += 1) {
    process.stdout.write(JSON.stringify({
      type: 'RECORD',
      stream: 'items',
      key: 'partial_flush_' + i,
      data: { id: 'partial_flush_' + i, value: 'record_' + i },
      emitted_at: new Date().toISOString(),
    }) + '\\n');
  }

  process.stderr.write('connector crashed after crossing one ingest batch boundary\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.equal(result.exit_code, 1);

        const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken, "&limit=100");
        const records = bodyRecords;
        const persistedIds = new Set(records.map((record) => record.data?.id));

        for (let i = 1; i <= 50; i += 1) {
          assert.ok(
            persistedIds.has(`partial_flush_${i}`),
            `record ${i} should already be durable after the batch flush`
          );
        }
        assert.ok(
          !persistedIds.has("partial_flush_51"),
          "the buffered tail after the flush boundary should remain unflushed"
        );

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(!state?.items, "no checkpoint should persist when the connector exits without DONE");

        const asUrl = `http://localhost:${asPort}`;
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted when the connector exits after a batch flush");
        assert.equal(failedEvent.data.reason, "connector_exit_without_done");
        assert.equal(failedEvent.data.records_flushed, 50);
        assert.equal(failedEvent.data.buffered_records_dropped, 1);
        assert.equal(failedEvent.data.state_streams_staged, 0);
        assert.equal(failedEvent.data.state_streams_committed, 0);
        assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
      } finally {
        if (previousBatchSize === undefined) {
          delete process.env.PDPP_RUNTIME_BATCH_SIZE;
        } else {
          process.env.PDPP_RUNTIME_BATCH_SIZE = previousBatchSize;
        }
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  // ── 9. STATE remains connector-scoped across different connectors ──

  test("STATE from one connector does not affect another connectors state", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;

    // Register two different connectors
    const asUrl = `http://localhost:${asPort}`;
    const manifest1 = { ...MINIMAL_MANIFEST, connector_id: "connector-a" };
    const manifest2 = { ...MINIMAL_MANIFEST, connector_id: "connector-b" };

    const registerA = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(withTestSourceDeclaration(manifest1)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const registerB = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(withTestSourceDeclaration(manifest2)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.ok(
      [200, 201].includes(registerA.status),
      `connector-a registration failed: ${JSON.stringify(registerA.body)}`
    );
    assert.ok(
      [200, 201].includes(registerB.status),
      `connector-b registration failed: ${JSON.stringify(registerB.body)}`
    );
    const ownerToken = await issueOwnerToken(asUrl, DEFAULT_TEST_OWNER_SUBJECT_ID);

    // Run connector A — emits STATE
    const { connectorPath: pathA, cleanup: cleanupA } = createTestConnector([
      {
        data: { id: "a_1", value: "from_a" },
        emitted_at: new Date().toISOString(),
        key: "a_1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_from_a" }, stream: "items", type: "STATE" },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      await runTestConnector({
        collectionMode: "full_refresh",
        connectorId: manifest1.connector_id,
        connectorPath: pathA,
        manifest: manifest1,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      // Check connector A's state
      const stateA = await loadSyncState(manifest1.connector_id, ownerToken, { rsUrl: `http://localhost:${rsPort}` });

      // Check connector B's state — should be independent
      const stateB = await loadSyncState(manifest2.connector_id, ownerToken, { rsUrl: `http://localhost:${rsPort}` });

      assert.deepEqual(stateA?.items, { cursor: "cursor_from_a" }, "Connector A should have its state");
      assert.ok(!stateB?.items, "Connector B should not have state from Connector A");
    } finally {
      cleanupA();
      await closeServer(server);
    }
  });
});
