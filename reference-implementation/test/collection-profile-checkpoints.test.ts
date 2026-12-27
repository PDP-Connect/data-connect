// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, describe } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { loadSyncState } from "../runtime/index.ts";
import { systemScope } from "../server/person-scope.ts";
import { applyApprovedDeletions } from "../server/requested-deletions.ts";
import { readCollectionFactsFromTerminalData } from "../server/runtime-collection-facts.ts";
import {
  DEFAULT_TEST_OWNER_SUBJECT_ID,
  MINIMAL_MANIFEST,
  asRuntimeError,
  buildMultiStreamManifest,
  checkpointSummaryOf,
  closeHttpServer,
  closeServer,
  createStartCaptureConnector,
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

const TEST_SCOPE = systemScope("test");

/**
 * A handful of bare-runtime tests in this file call `runTestConnector` with
 * a `connectorId` that is never registered against any real server/store
 * (no `startServer()`, an unreachable `rsUrl`, e.g. binding-validation and
 * START-shape unit tests) — the real-store `fakeAdmitRunConnection` above
 * throws `Connector '<id>' is not registered` for these, masking the actual
 * behavior under test (which runs entirely before/independent of ingest).
 * This naive echo — same shape as the reference fixture pattern used across
 * the other files in this migration — satisfies `admitRuntimeRunConnection`'s
 * exact-match checks without touching any store, for tests that only need
 * `runConnector` to get past the admission gate.
 */
function fakeEchoAdmitRunConnection(): (input: {
  connectorId: string;
  connectorInstanceId: string | null;
  ownerSubjectId: string | null;
}) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }> {
  return ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
    const ownerSubjectId = requestedOwnerSubjectId || DEFAULT_TEST_OWNER_SUBJECT_ID;
    const exactId = connectorInstanceId ?? `cin_${ownerSubjectId}_${connectorId.replace(/[^a-z0-9]+/gi, "_")}`;
    return Promise.resolve({ connectorId, connectorInstanceId: exactId, ownerSubjectId });
  };
}

function createEnvCaptureStateConnector(capturePath: string) {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-env-state-capture-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';
import { writeFileSync } from 'node:fs';

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    connectorId: process.env.PDPP_CONNECTOR_ID || null,
    connectorInstanceId: process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
  }, null, 2));
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'instance_item',
    data: { id: 'instance_item', value: 'instance value' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'instance_cursor' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 1 }) + '\\n');
  rl.close();
  process.exit(0);
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function startGrantRequest(asUrl: string, params: { sourceId: string }) {
  return fetchJson(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Collection Profile conformance test grant",
          source: { id: params.sourceId },
          streams: [{ fields: ["*"], name: "items" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_id: "longview",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

async function approveGrantRequest(asUrl: string, requestUri: string, subjectId: string) {
  const review = await fetchJson(`${asUrl}/consent/review`, {
    body: JSON.stringify({ request_uri: requestUri, subject_id: subjectId }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(
    typeof review.body.approval_review_revision,
    "string",
    "consent review must return approval_review_revision"
  );
  return fetchJson(`${asUrl}/consent/approve`, {
    body: JSON.stringify({
      approval_review_revision: review.body.approval_review_revision,
      confirm_reviewed_decision: "1", request_uri: requestUri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
}

async function createGrant(asUrl: string, sourceId: string, subjectId: string): Promise<string> {
  const { status: requestStatus, body: requestBody } = await startGrantRequest(asUrl, { sourceId });
  assert.ok(
    [200, 201].includes(requestStatus),
    `expected successful PAR status, got ${requestStatus}: ${JSON.stringify(requestBody)}`
  );
  assert.ok(requestBody.request_uri, "expected request_uri from PAR");

  const { status: approvalStatus, body: approvalBody } = await approveGrantRequest(
    asUrl,
    requestBody.request_uri,
    subjectId
  );
  assert.ok([200, 201].includes(approvalStatus), `expected successful approval status, got ${approvalStatus}`);
  assert.ok(approvalBody.grant_id, "expected issued grant_id");

  return approvalBody.grant_id;
}

// Retain the original parent label in Node's full names for these subtests.
describe("Collection Profile conformance", () => {
  after(closeTrackedTestServers);

  test("loadSyncState includes connector_instance_id when provided", async () => {
    const connectorId = "instance_state_connector";
    const connectorInstanceId = "cin_instance_state_work";
    const ownerToken = "owner_state_token";
    interface CapturedRequest {
      readonly authorization?: string | undefined;
      readonly connectorInstanceId: string | null;
      readonly grantId: string | null;
      readonly method?: string | undefined;
      readonly pathname: string;
    }
    const requests: CapturedRequest[] = [];
    // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
    const rsServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push({
        authorization: req.headers.authorization,
        connectorInstanceId: url.searchParams.get("connector_instance_id"),
        grantId: url.searchParams.get("grant_id"),
        method: req.method,
        pathname: url.pathname,
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: { items: { cursor: "loaded_instance_cursor" } } }));
    });

    await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
    try {
      const state = await loadSyncState(connectorId, ownerToken, {
        connectorInstanceId,
        grantId: "grant_instance_state",
        rsUrl: `http://localhost:${serverPort(rsServer)}`,
      });

      assert.deepEqual(state, { items: { cursor: "loaded_instance_cursor" } });
      assert.equal(requests.length, 1);
      const [firstRequest] = requests;
      assert.ok(firstRequest, "expected a captured request");
      assert.equal(firstRequest.method, "GET");
      assert.equal(firstRequest.pathname, `/v1/state/${encodeURIComponent(connectorId)}`);
      assert.equal(firstRequest.connectorInstanceId, connectorInstanceId);
      assert.equal(firstRequest.grantId, "grant_instance_state");
      assert.equal(firstRequest.authorization, `Bearer ${ownerToken}`);
    } finally {
      await closeHttpServer(rsServer);
    }
  });

  test("runConnector scopes ingest and checkpoint PUTs by connector_instance_id", async (t) => {
    // The runtime reads its local config store even when the RS is a mock.
    initDb(":memory:");
    t.after(() => closeDb());
    const connectorId = "instance_runtime_connector";
    const connectorInstanceId = "cin_instance_runtime_work";
    const ownerToken = "owner_runtime_token";
    const envCapturePath = join(mkdtempSync(join(tmpdir(), "pdpp-env-capture-")), "env.json");
    const { connectorPath, cleanup } = createEnvCaptureStateConnector(envCapturePath);
    interface CapturedIngestRequest {
      readonly connectorId: string | null;
      readonly connectorInstanceId: string | null;
      readonly method?: string | undefined;
      readonly pathname: string;
    }
    const requests: CapturedIngestRequest[] = [];

    // biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
    const rsServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push({
        connectorId: url.searchParams.get("connector_id"),
        connectorInstanceId: url.searchParams.get("connector_instance_id"),
        method: req.method,
        pathname: url.pathname,
      });

      if (req.method === "POST" && url.pathname === "/v1/ingest/items") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ records_accepted: 1, records_attempted: 1, records_rejected: 0, rejections: [] }));
        return;
      }

      if (req.method === "PUT" && url.pathname === `/v1/state/${encodeURIComponent(connectorId)}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
    try {
      const result = await runTestConnector({
        // This test's `rsServer` is a hand-rolled mock (asserting on the raw
        // ingest/state HTTP requests), never a real connector-instance store,
        // so admission must be a pure echo of the explicit claim rather than
        // a real-store lookup that would 404 on this never-registered id.
        admitRunConnection: fakeEchoAdmitRunConnection(),
        collectionMode: "incremental",
        connectorId,
        connectorInstanceId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${serverPort(rsServer)}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const envCapture = JSON.parse(readFileSync(envCapturePath, "utf-8"));
      assert.equal(envCapture.connectorId, connectorId);
      assert.equal(envCapture.connectorInstanceId, connectorInstanceId);

      const ingestRequest = requests.find((request) => request.method === "POST");
      assert.ok(ingestRequest);
      assert.equal(ingestRequest.pathname, "/v1/ingest/items");
      assert.equal(ingestRequest.connectorId, connectorId);
      assert.equal(ingestRequest.connectorInstanceId, connectorInstanceId);

      const stateRequest = requests.find((request) => request.method === "PUT");
      assert.ok(stateRequest);
      assert.equal(stateRequest.pathname, `/v1/state/${encodeURIComponent(connectorId)}`);
      assert.equal(stateRequest.connectorId, null);
      assert.equal(stateRequest.connectorInstanceId, connectorInstanceId);
    } finally {
      cleanup();
      rmSync(dirname(envCapturePath), { force: true, recursive: true });
      await closeHttpServer(rsServer);
    }
  });

  test("runtime rejects scalar STATE.cursor values as protocol violations", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      { cursor: "scalar_cursor", stream: "items", type: "STATE" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      await assert.rejects(async () => {
        await runTestConnector({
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
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
      }, /Connector emitted invalid STATE\.cursor: expected object or null/);

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(!state?.items, "invalid STATE.cursor values must not stage or persist checkpoints");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("the last STATE for a stream wins when a run stages multiple checkpoints", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_1", value: "first" },
        emitted_at: new Date().toISOString(),
        key: "item_1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_1" }, stream: "items", type: "STATE" },
      {
        data: { id: "item_2", value: "second" },
        emitted_at: new Date().toISOString(),
        key: "item_2",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_2" }, stream: "items", type: "STATE" },
      { records_emitted: 2, status: "succeeded", type: "DONE" },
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

      assert.equal(result.status, "succeeded");
      assert.equal(checkpointSummaryOf(result).records_flushed, 2);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 1);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 1);

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(state, "expected persisted state after a committed checkpoint");
      assert.deepEqual(
        state.items,
        { cursor: "cursor_2" },
        "the latest staged cursor should be the committed checkpoint"
      );

      const asUrl = `http://localhost:${asPort}`;
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const stagedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_staged");
      assert.equal(stagedEvents.length, 2);
      const [firstStaged, secondStaged] = stagedEvents;
      assert.ok(firstStaged && secondStaged, "expected two staged events");
      assert.equal(eventCursorKey(firstStaged), cursorEventKey(String(firstStaged.stream_id), "cursor_1"));
      assert.equal(eventCursorKey(secondStaged), cursorEventKey(String(secondStaged.stream_id), "cursor_2"));

      const advancedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.state_advanced");
      assert.ok(advancedEvent);
      assert.equal(eventCursorKey(advancedEvent), cursorEventKey(String(advancedEvent.stream_id), "cursor_2"));
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test(
    "STATE flushes the named stream but leaves unrelated buffered streams alone",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const manifest = buildMultiStreamManifest("test-multi-stream-state-boundary");
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-cross-stream-state-boundary-"));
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
    key: 'stream_items_1',
    data: { id: 'stream_items_1', value: 'items value' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'other_items',
    key: 'stream_other_1',
    data: { id: 'stream_other_1', value: 'other value' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_items_1' },
  }) + '\\n');
  process.stderr.write('connector crashed after staging one stream checkpoint\\n');
  rl.close();
  process.exit(1);
});
`,
        "utf-8"
      );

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
        assert.equal(result.exit_code, 1);
        assert.equal(checkpointSummaryOf(result).records_flushed, 1);
        assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 1);
        assert.equal(checkpointSummaryOf(result).state_streams_staged, 1);
        assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(
          !(state && (state.items || state.other_items)),
          "no checkpoint should persist when the connector exits without DONE"
        );

        const itemsPage = await fetchRecords(rsPort, connectorId, ownerToken, "", "items");
        const itemsFound = itemsPage.find((record) => record.data?.id === "stream_items_1");
        assert.ok(itemsFound, "the named stream should have been flushed when STATE was emitted");

        const otherPage = await fetchRecords(rsPort, connectorId, ownerToken, "", "other_items");
        const otherFound = otherPage.find((record) => record.data?.id === "stream_other_1");
        assert.ok(!otherFound, "an unrelated stream stays buffered until its own STATE or terminal flush");

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const stagedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_staged");
        assert.equal(stagedEvents.length, 1);
        const [firstStaged] = stagedEvents;
        assert.ok(firstStaged, "expected one staged event");
        assert.equal(firstStaged.stream_id, "items");
        assert.equal(eventCursorKey(firstStaged), cursorEventKey("items", "cursor_items_1"));

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent);
        assert.equal(failedEvent.data.reason, "connector_exit_without_done");
        assert.equal(failedEvent.data.records_flushed, 1);
        assert.equal(failedEvent.data.buffered_records_dropped, 1);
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
    "multiple staged stream checkpoints commit successfully without requiring a cross-stream ordering guarantee",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const manifest = buildMultiStreamManifest("test-multi-stream-checkpoint-success");
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const asUrl = `http://localhost:${asPort}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "stream_items_success", value: "items success" },
          emitted_at: new Date().toISOString(),
          key: "stream_items_success",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { cursor: "cursor_items_success" }, stream: "items", type: "STATE" },
        {
          data: { id: "stream_other_success", value: "other success" },
          emitted_at: new Date().toISOString(),
          key: "stream_other_success",
          stream: "other_items",
          type: "RECORD",
        },
        { cursor: { cursor: "cursor_other_success" }, stream: "other_items", type: "STATE" },
        { records_emitted: 2, status: "succeeded", type: "DONE" },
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

        assert.equal(result.status, "succeeded");
        assert.equal(checkpointSummaryOf(result).records_flushed, 2);
        assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
        assert.equal(checkpointSummaryOf(result).state_streams_staged, 2);
        assert.equal(checkpointSummaryOf(result).state_streams_committed, 2);

        const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
        assert.ok(state, "expected persisted state after committed checkpoints");
        assert.deepEqual(state.items, { cursor: "cursor_items_success" });
        assert.deepEqual(state.other_items, { cursor: "cursor_other_success" });

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const stagedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_staged");
        const advancedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_advanced");

        assert.equal(stagedEvents.length, 2);
        assert.equal(advancedEvents.length, 2);
        assert.deepEqual(
          new Set(stagedEvents.map((event) => eventCursorKey(event))),
          new Set([
            cursorEventKey("items", "cursor_items_success"),
            cursorEventKey("other_items", "cursor_other_success"),
          ])
        );
        assert.deepEqual(
          new Set(advancedEvents.map((event) => eventCursorKey(event))),
          new Set([
            cursorEventKey("items", "cursor_items_success"),
            cursorEventKey("other_items", "cursor_other_success"),
          ])
        );
        assert.deepEqual(
          advancedEvents.map((event) => event.data.state_streams_committed as number).sort((a, b) => a - b),
          [1, 2]
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("multiple staged stream checkpoints still commit nothing when the run fails after staging", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const manifest = buildMultiStreamManifest("test-multi-stream-checkpoint-failure");
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const asUrl = `http://localhost:${asPort}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-test-multi-stream-checkpoint-failure-"));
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
    key: 'stream_items_failed_checkpoint',
    data: { id: 'stream_items_failed_checkpoint', value: 'items failed checkpoint' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'items',
    cursor: { cursor: 'cursor_items_failed' },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'other_items',
    key: 'stream_other_failed_checkpoint',
    data: { id: 'stream_other_failed_checkpoint', value: 'other failed checkpoint' },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'STATE',
    stream: 'other_items',
    cursor: { cursor: 'cursor_other_failed' },
  }) + '\\n');
  process.stderr.write('connector crashed after staging two stream checkpoints\\n');
  rl.close();
  process.exit(1);
});
`,
      "utf-8"
    );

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
      assert.equal(result.exit_code, 1);
      assert.equal(checkpointSummaryOf(result).records_flushed, 2);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 2);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(
        !(state && (state.items || state.other_items)),
        "no stream checkpoint should persist when the run exits without DONE"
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
        new Set([cursorEventKey("items", "cursor_items_failed"), cursorEventKey("other_items", "cursor_other_failed")])
      );

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent);
      assert.equal(failedEvent.data.reason, "connector_exit_without_done");
      assert.equal(failedEvent.data.records_flushed, 2);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 2);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  test(
    "checkpoint persistence failures after DONE(succeeded) stay inspectable and expose partial commit counts",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const asUrl = `http://localhost:${server.asPort}`;
      const connectorId = "partial-checkpoint-commit";
      const manifest = {
        connector_id: connectorId,
        streams: [
          {
            name: "items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                value: { type: "string" },
              },
              required: ["id"],
              type: "object",
            },
            selection: { fields: true, resources: true },
            semantics: "mutable_state",
          },
          {
            name: "other_items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                value: { type: "string" },
              },
              required: ["id"],
              type: "object",
            },
            selection: { fields: true, resources: true },
            semantics: "mutable_state",
          },
        ],
        version: "0.1.0",
      };

      const registerResp = await fetchJson(`${asUrl}/connectors`, {
        body: JSON.stringify(
          withTestSourceDeclaration({
            ...manifest,
            display_name: connectorId,
            protocol_version: "0.1.0",
          })
        ),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registerResp.status, 201);
      const ownerToken = await issueOwnerToken(asUrl, DEFAULT_TEST_OWNER_SUBJECT_ID);

      let stateWriteCount = 0;
      const committedStates: Record<string, unknown>[] = [];
      const rsServer = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");

        if (req.method === "POST" && url.pathname.startsWith("/v1/ingest/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ records_accepted: 1, records_attempted: 1, records_rejected: 0, rejections: [] }));
          return;
        }

        if (req.method === "PUT" && url.pathname === `/v1/state/${encodeURIComponent(connectorId)}`) {
          // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
          const chunks = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));

          stateWriteCount += 1;
          if (stateWriteCount === 1) {
            committedStates.push(body.state);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "simulated_state_write_failure" }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });

      await new Promise<void>((resolve) => rsServer.listen(0, () => resolve()));
      const rsUrl = `http://localhost:${serverPort(rsServer)}`;

      const { connectorPath, cleanup } = createTestConnector([
        {
          data: { id: "partial_commit_item", value: "items value" },
          emitted_at: new Date().toISOString(),
          key: "partial_commit_item",
          stream: "items",
          type: "RECORD",
        },
        { cursor: { cursor: "items_cursor_partial_commit" }, stream: "items", type: "STATE" },
        {
          data: { id: "partial_commit_other_item", value: "other value" },
          emitted_at: new Date().toISOString(),
          key: "partial_commit_other_item",
          stream: "other_items",
          type: "RECORD",
        },
        { cursor: { cursor: "other_items_cursor_partial_commit" }, stream: "other_items", type: "STATE" },
        { records_emitted: 2, status: "succeeded", type: "DONE" },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        try {
          await runTestConnector({
            collectionMode: "incremental",
            connectorId,
            connectorPath,
            manifest,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl,
            state: null,
          });
          assert.fail("expected checkpoint persistence to fail on the second state commit");
        } catch (err) {
          capturedError = asRuntimeError(err);
        }

        assert.ok(capturedError, "expected checkpoint persistence failure");
        assert.equal(capturedError.failure_reason, "runtime_error");
        assert.equal(capturedError.terminal_reason, "runtime_error");
        assert.equal(checkpointSummaryOf(capturedError).state_streams_staged, 2);
        assert.equal(checkpointSummaryOf(capturedError).state_streams_committed, 1);
        assert.equal(checkpointSummaryOf(capturedError).commit_status, "partially_committed");
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        assert.match(capturedError.message, /State persistence failed for other_items: 500/);
        assert.deepEqual(committedStates, [{ items: { cursor: "items_cursor_partial_commit" } }]);

        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(capturedError))}/timeline`
        );
        const runTypes = (runTimeline.data || []).map((event) => event.event_type);
        assert.ok(runTypes.includes("run.state_staged"));
        assert.ok(runTypes.includes("run.state_advanced"));
        assert.ok(runTypes.includes("run.state_commit_failed"));
        assert.ok(runTypes.includes("run.failed"));
        assert.ok(!runTypes.includes("run.completed"));

        const advancedEvents = (runTimeline.data || []).filter((event) => event.event_type === "run.state_advanced");
        assert.equal(advancedEvents.length, 1);
        const [firstAdvanced] = advancedEvents;
        assert.ok(firstAdvanced, "expected one advanced event");
        assert.equal(firstAdvanced.stream_id, "items");
        assert.equal(firstAdvanced.data.state_streams_committed, 1);

        const commitFailedEvents = (runTimeline.data || []).filter(
          (event) => event.event_type === "run.state_commit_failed"
        );
        assert.equal(commitFailedEvents.length, 1);
        const [firstCommitFailed] = commitFailedEvents;
        assert.ok(firstCommitFailed, "expected one commit-failed event");
        assert.equal(firstCommitFailed.stream_id, "other_items");
        assert.equal(
          eventCursorKey(firstCommitFailed),
          cursorEventKey("other_items", "other_items_cursor_partial_commit")
        );
        assert.equal(firstCommitFailed.data.state_streams_staged, 2);
        assert.equal(firstCommitFailed.data.state_streams_committed, 1);
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        assert.match(String(firstCommitFailed.data.error_message), /State persistence failed for other_items: 500/);

        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "run.failed should be emitted when checkpoint persistence fails after DONE");
        assert.equal(failedEvent.data.reason, "runtime_error");
        assert.equal(failedEvent.data.state_streams_staged, 2);
        assert.equal(failedEvent.data.state_streams_committed, 1);
        assert.equal(failedEvent.data.checkpoint_commit_status, "partially_committed");
        // This throw has no connector-reported DONE.error (DONE said
        // "succeeded") and no structured ingest/protocol detail — without a
        // runtime-authored failure_message, the terminal event's only
        // explanation is the bare "runtime_error" code. Regression for the
        // observability gap this triage found on a live-DB whatsapp run:
        // real state-commit failures classified as runtime_error carried no
        // explanation at all in known_gaps or failure_message.
        assert.equal(failedEvent.data.failure_origin, "runtime");
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        assert.match(String(failedEvent.data.failure_message), /State persistence failed for other_items: 500/);
      } finally {
        cleanup();
        await closeHttpServer(rsServer);
        await closeServer(server);
      }
    }
  );

  // ── 3. single_use: null START.state and no STATE persistence ──

  test("single_use runs do not persist STATE even on success", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_1", value: "single" },
        emitted_at: new Date().toISOString(),
        key: "item_1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "should_not_persist" }, stream: "items", type: "STATE" },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: false, // single_use
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(checkpointSummaryOf(result).mode, "checkpointed_streaming");
      assert.equal(checkpointSummaryOf(result).commit_status, "disabled");
      assert.equal(checkpointSummaryOf(result).records_flushed, 1);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 1);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

      // STATE should not be persisted
      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(!state?.items, "single_use runs should not persist STATE");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("grant-scoped STATE stays isolated from global state and other grants", async (t) => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    t.after(() => closeServer(server));
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId, sourceId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;
    const grantAId = await createGrant(asUrl, sourceId, "test_user");
    const grantBId = await createGrant(asUrl, sourceId, "test_user");

    const { connectorPath: grantPath, cleanup: cleanupGrant } = createTestConnector([
      { cursor: { cursor: "cursor_from_grant_a" }, stream: "items", type: "STATE" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    const { connectorPath: globalPath, cleanup: cleanupGlobal } = createTestConnector([
      { cursor: { cursor: "cursor_from_global" }, stream: "items", type: "STATE" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath: grantPath,
        grantId: grantAId,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      const grantAState = await loadSyncState(connectorId, ownerToken, {
        grantId: grantAId,
        rsUrl: `http://localhost:${rsPort}`,
      });
      const grantBState = await loadSyncState(connectorId, ownerToken, {
        grantId: grantBId,
        rsUrl: `http://localhost:${rsPort}`,
      });
      const globalBefore = await loadSyncState(connectorId, ownerToken, {
        rsUrl: `http://localhost:${rsPort}`,
      });

      assert.ok(grantAState, "expected persisted state for grant A");
      assert.deepEqual(grantAState.items, { cursor: "cursor_from_grant_a" }, "grant A should see its own checkpoint");
      assert.ok(!grantBState?.items, "grant B should not see grant A state");
      assert.ok(!globalBefore?.items, "global state should stay empty after a grant-scoped run");

      await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath: globalPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      const grantAAfterGlobal = await loadSyncState(connectorId, ownerToken, {
        grantId: grantAId,
        rsUrl: `http://localhost:${rsPort}`,
      });
      const globalAfter = await loadSyncState(connectorId, ownerToken, {
        rsUrl: `http://localhost:${rsPort}`,
      });

      assert.ok(globalAfter, "expected persisted global state");
      assert.ok(grantAAfterGlobal, "expected persisted grant-scoped state to survive");
      assert.deepEqual(
        globalAfter.items,
        { cursor: "cursor_from_global" },
        "global state should persist in the connector namespace"
      );
      assert.deepEqual(
        grantAAfterGlobal.items,
        { cursor: "cursor_from_grant_a" },
        "grant-scoped state should survive an unrelated global run"
      );
    } finally {
      cleanupGrant();
      cleanupGlobal();
    }
  });

  test("single_use with grant-scoped STATE still persists nothing", async (t) => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    t.after(() => closeServer(server));
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId, sourceId } = await setupConnector(server, asPort);
    const asUrl = `http://localhost:${asPort}`;
    const grantId = await createGrant(asUrl, sourceId, "test_user");

    const { connectorPath, cleanup } = createTestConnector([
      { cursor: { cursor: "should_not_persist_grant_state" }, stream: "items", type: "STATE" },
      { records_emitted: 0, status: "succeeded", type: "DONE" },
    ]);

    try {
      await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        grantId,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: false,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      const grantState = await loadSyncState(connectorId, ownerToken, {
        grantId,
        rsUrl: `http://localhost:${rsPort}`,
      });
      const globalState = await loadSyncState(connectorId, ownerToken, {
        rsUrl: `http://localhost:${rsPort}`,
      });

      assert.ok(!grantState?.items, "grant-scoped state should not persist for single_use runs");
      assert.ok(!globalState?.items, "single_use grant runs should not leak into global state");
    } finally {
      cleanup();
    }
  });

  test("runtime rejects RECORD messages outside declared START.scope", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "bad_1", value: "oops" },
        emitted_at: new Date().toISOString(),
        key: "bad_1",
        stream: "outside_scope",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            scope: { streams: [{ name: "items" }] },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /undeclared stream/i
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects RECORD messages outside declared START.scope resources", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_2", value: "oops" },
        emitted_at: new Date().toISOString(),
        key: "item_2",
        stream: "items",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            scope: { streams: [{ name: "items", resources: ["item_1"] }] },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /outside declared resources/i
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime accepts RECORD messages within manifest-declared resource field", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const manifest = {
      ...MINIMAL_MANIFEST,
      connector_id: "test-resource-field",
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              partition_id: { type: "string" },
              value: { type: "string" },
            },
            required: ["id", "partition_id"],
            type: "object",
          },
          selection: { resource_field: "partition_id", resources: true },
          semantics: "append_only",
        },
      ],
    };
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_2", partition_id: "partition_1", value: "ok" },
        emitted_at: new Date().toISOString(),
        key: "item_2",
        stream: "items",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items", resources: ["partition_1"] }] },
        state: null,
      });
      assert.equal(result.records_emitted, 1);
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  test("runtime rejects RECORD messages with fields outside START.scope", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_1", value: "extra-field" },
        emitted_at: new Date().toISOString(),
        key: "item_1",
        stream: "items",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            scope: { streams: [{ fields: ["id"], name: "items" }] },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /fields outside START\.scope/i
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  // Behavior: with a start date, a delete is never refused for its date, and a record dated before the start is
  // dropped and counted. The run goes on and its position moves.
  // Defect: one delete, or one old record, ended the run on every sync, so the source never finished again.
  // Oracle: the owner's records, the saved position and the run's own result, through the real server.
  describe("a sync with a start date", () => {
    const since = "2026-01-01T00:00:00Z";
    const items = {
      consent_time_field: "source_updated_at",
      name: "items",
      primary_key: ["id"],
      schema: {
        properties: {
          id: { type: "string" },
          source_updated_at: { format: "date-time", type: "string" },
          title: { type: "string" },
        },
        required: ["id"],
        type: "object",
      },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    };
    const manifest = {
      ...MINIMAL_MANIFEST,
      connector_id: "test-time-range",
      streams: [items, { ...items, coverage_strategy: "checkpoint_window", name: "details", state_stream: "items" }],
    };
    const envelope = (id: string, data: Record<string, unknown>) => ({
      data: { id, ...data },
      emitted_at: new Date().toISOString(),
      key: id,
      stream: "items",
      type: "RECORD",
    });
    const record = (id: string, date?: string) => envelope(id, date ? { source_updated_at: date } : {});
    const deletion = (id: string, data: Record<string, unknown> = {}) => ({ ...envelope(id, data), op: "delete" });
    const position = (after: string) => ({ cursor: { after }, stream: "items", type: "STATE" });
    const done = (count: number) => ({ records_emitted: count, status: "succeeded", type: "DONE" });

    async function startSource(
      t: { after: (fn: () => Promise<void>) => void },
      capabilities: Record<string, unknown> = {}
    ) {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      t.after(() => closeServer(server));
      const declared = { ...manifest, capabilities };
      const { connectorId, ownerToken } = await setupConnector(server, server.asPort, declared);
      const rsUrl = `http://localhost:${server.rsPort}`;
      // An account the owner added: the start-date route takes no default account.
      const connectorInstanceId = "cin_start_date";
      const at = new Date().toISOString();
      await createSqliteConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId,
        createdAt: at,
        displayName: "Start date",
        ownerSubjectId: DEFAULT_TEST_OWNER_SUBJECT_ID,
        sourceBinding: { account_hint: "start-date" },
        sourceBindingKey: "start-date",
        sourceKind: "account",
        status: "active",
        updatedAt: at,
      });
      const account = `connector_instance_id=${connectorInstanceId}`;
      return {
        ids: async () =>
          (await fetchRecords(server.rsPort, connectorId, ownerToken, `&${account}`))
            .map((row) => (row as unknown as { id: string }).id)
            .sort(),
        position: async () => {
          const response = await fetch(`${rsUrl}/v1/state/${encodeURIComponent(connectorId)}?${account}`, {
            headers: { Authorization: `Bearer ${ownerToken}` },
          });
          assert.equal(response.status, 200);
          return ((await response.json()) as { state: Record<string, unknown> }).state.items;
        },
        terminalData: async (runId: string | null | undefined): Promise<Record<string, unknown>> => {
          assert.ok(runId);
          const { body } = await fetchJson<TimelineBody>(
            `http://localhost:${server.asPort}/_ref/runs/${encodeURIComponent(runId)}/timeline`
          );
          const event = body.data?.find((row) => row.data.collection_facts);
          assert.ok(event, "the run's last event says what it collected");
          return event.data;
        },
        /** Save the owner's start date, or remove it with null, as the owner's client does. */
        setStartDate: async (value: string | null) => {
          const response = await fetch(`${rsUrl}/v1/owner/connections/${connectorInstanceId}/collection-scope`, {
            headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
            ...(value === null ? { method: "DELETE" } : { body: JSON.stringify({ since: value }), method: "PUT" }),
          });
          assert.equal(response.ok, true, `start date saved: ${response.status}`);
        },
        sync: async (messages: Record<string, unknown>[], scope: Record<string, unknown> = {}) => {
          const { cleanup, connectorPath } = createTestConnector(messages);
          try {
            return await runTestConnector({
              collectionMode: "full_refresh",
              connectorId,
              connectorInstanceId,
              connectorPath,
              manifest,
              onInteraction: async () => ({}),
              ownerToken,
              persistState: true,
              rsUrl,
              scope: {
                streams: [
                  { name: "items", time_range: { since }, ...scope },
                  { name: "details", time_range: { since } },
                ],
              },
              state: null,
            });
          } finally {
            cleanup();
          }
        },
      };
    }

    test("takes a delete after each record on the first sync, and a delete of a stored record later", async (t) => {
      const source = await startSource(t);
      const first = await source.sync([
        record("me/a", "2026-06-01T09:00:00Z"),
        deletion("a"),
        record("me/b", "2026-06-02T09:00:00Z"),
        deletion("b", { source_updated_at: "2020-06-01T09:00:00Z" }),
        position("first"),
        done(4),
      ]);
      assert.equal(first.status, "succeeded");
      assert.equal(first.checkpoint_summary?.records_before_start_date, undefined, "a delete is not an old record");
      assert.deepEqual(await source.ids(), ["me/a", "me/b"]);
      assert.deepEqual(await source.position(), { after: "first" });

      const later = await source.sync([deletion("me/a"), position("later"), done(1)]);
      assert.equal(later.status, "succeeded");
      await applyApprovedDeletions(TEST_SCOPE);
      assert.deepEqual(await source.ids(), ["me/b"]);
      assert.deepEqual(await source.position(), { after: "later" });
    });

    test("drops and counts an old record between two new ones", async (t) => {
      const source = await startSource(t);
      const result = await source.sync([
        record("new_1", since),
        record("old", "2025-12-31T23:59:59Z"),
        record("new_2", "2026-06-01T09:00:00Z"),
        position("new_2"),
        // The same old detail twice: two records sent, one key answered for.
        { ...record("old", "2025-12-31T23:59:59Z"), stream: "details" },
        { ...record("old", "2025-12-31T23:59:59Z"), stream: "details" },
        { ...record("new_1", since), stream: "details" },
        {
          considered: 2,
          outcomes: { emitted: 2, gapped: 0, unaccounted: 0, unchanged: 0 },
          reference_only: true,
          stream: "details",
          type: "STREAM_EVIDENCE",
        },
        done(6),
      ]);
      assert.equal(result.status, "succeeded");
      assert.equal(result.checkpoint_summary?.records_before_start_date, 3);
      assert.equal(result.checkpoint_summary?.records_accepted, 3);
      assert.deepEqual(await source.ids(), ["new_1", "new_2"]);
      assert.deepEqual(await source.position(), { after: "new_2" });
    });

    test("says per stream how many of the records it was sent were not saved", async (t) => {
      const source = await startSource(t);
      const old = "2025-12-31T23:59:59Z";
      const result = await source.sync([record("a", old), record("b", old), record("c", since), done(3)]);
      const facts = (await source.terminalData(result.run_id)).collection_facts;
      const streams = readCollectionFactsFromTerminalData({ collection_facts: facts })?.streams;
      const items = streams?.find((row) => row.stream === "items");
      assert.equal(items?.collected, 3, "completeness is judged on everything the connector sent");
      assert.equal(items?.records_before_start_date, 2);
      const details = streams?.find((row) => row.stream === "details");
      assert.equal(details && Object.hasOwn(details, "records_before_start_date"), false, "absent, not 0");
    });

    // Behavior: moving the date back makes the next sync read from the start, once, and deletes nothing. Moving it
    // forward changes neither the position nor the records.
    // Defect: the position stayed past the dropped records, so an earlier date never brought them.
    test("starts its positions again when the start date moves back, and only then", async (t) => {
      const source = await startSource(t);
      const old = record("old", "2025-06-01T09:00:00Z");
      const recent = record("recent", "2026-06-01T09:00:00Z");
      await source.setStartDate(since);
      await source.sync([old, recent, position("first"), done(2)]);
      assert.deepEqual(await source.ids(), ["recent"]);

      for (const later of ["2026-09-01T00:00:00Z", "2026-09-01T02:00:00+02:00"]) {
        await source.setStartDate(later);
        assert.deepEqual(await source.position(), { after: "first" });
        assert.deepEqual(await source.ids(), ["recent"]);
      }

      const earlier = "2025-01-01T00:00:00Z";
      await source.setStartDate(earlier);
      assert.equal(await source.position(), undefined, "the next sync reads from the start");
      assert.deepEqual(await source.ids(), ["recent"], "the reset deletes no record");

      await source.sync([old, recent, position("full"), done(2)], { time_range: { since: earlier } });
      assert.deepEqual(await source.ids(), ["old", "recent"]);
      await source.setStartDate(earlier);
      assert.deepEqual(await source.position(), { after: "full" }, "the same date again does not read twice");

      await source.setStartDate(null);
      assert.equal(await source.position(), undefined, "no date asks for everything");
      assert.deepEqual(await source.ids(), ["old", "recent"]);
    });

    // Behavior: a connector that says it handles a moved start date keeps its position, so it can still delete what
    // was deleted at the service meanwhile.
    // Defect: with the position gone, the connector's full read could not name the deleted item, and it stayed.
    test("leaves the position to a connector that says it handles a moved start date", async (t) => {
      const source = await startSource(t, { handles_moved_start_date: true });
      await source.setStartDate(since);
      await source.sync([record("recent", "2026-06-01T09:00:00Z"), position("first"), done(1)]);
      await source.setStartDate("2025-01-01T00:00:00Z");
      assert.deepEqual(await source.position(), { after: "first" });
      await source.setStartDate(null);
      assert.deepEqual(await source.position(), { after: "first" });
    });

    test("does not take a word for the promise to handle a moved start date", async (t) => {
      await assert.rejects(startSource(t, { handles_moved_start_date: "true" }), /handles_moved_start_date|400/);
    });

    test("still fails, and keeps its position, for any other breach of the scope", async (t) => {
      const source = await startSource(t);
      await source.sync([record("kept", since), position("kept"), done(1)]);
      const until = "2026-02-01T00:00:00Z";
      const range = { time_range: { since, until } };
      const breaches: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
        [record("undated"), range, /outside declared time_range/],
        [record("unreadable", "yesterday"), range, /outside declared time_range/],
        [record("at_the_end", until), range, /outside declared time_range/],
        [deletion("other"), { resources: ["kept"] }, /outside declared resources/],
        [deletion("kept", { title: "x" }), { fields: ["id"] }, /fields outside START\.scope/],
      ];
      for (const [message, scope, reason] of breaches) {
        await assert.rejects(source.sync([message, position("moved"), done(1)], scope), reason);
      }
      assert.deepEqual(await source.ids(), ["kept"]);
      assert.deepEqual(await source.position(), { after: "kept" });
    });
  });

  // ── 4. Binding matching ──

  test("runtime rejects connectors with unsatisfied required bindings", async () => {
    const manifestWithBinding = {
      ...MINIMAL_MANIFEST,
      runtime_requirements: {
        bindings: {
          browser_automation: { required: true },
        },
      },
    };

    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            // Bare runtime unit test: no server, no registered connector, an
            // unreachable rsUrl. A pure-echo admission just needs to clear the
            // gate so the binding-validation rejection under test is reached.
            admitRunConnection: fakeEchoAdmitRunConnection(),
            collectionMode: "full_refresh",
            connectorId: "test",
            connectorPath,
            manifest: manifestWithBinding,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /binding/i,
        "Should reject when required binding is not available"
      );
    } finally {
      cleanup();
    }
  });

  test(
    "START.bindings never advertises interactive, even when the manifest declares human_interaction",
    async () => {
      const manifestWithInteractiveBinding = {
        ...MINIMAL_MANIFEST,
        capabilities: { human_interaction: ["credentials"] },
      };

      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-interactive-binding-capture-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);

      try {
        const result = await runTestConnector({
          // Bare runtime unit test: no server, no registered connector, an
          // unreachable rsUrl. A pure-echo admission just needs to clear the
          // gate so the START.bindings capture under test is reached.
          admitRunConnection: fakeEchoAdmitRunConnection(),
          collectionMode: "full_refresh",
          connectorId: "test",
          connectorPath,
          manifest: manifestWithInteractiveBinding,
          onInteraction: async () => ({
            data: {},
            request_id: "unused",
            status: "success",
            type: "INTERACTION_RESPONSE",
          }),
          ownerToken: "test",
          persistState: true,
          rsUrl: "http://localhost:9999",
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.bindings, {
          browser: {},
          filesystem: {},
          network: {},
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
      }
    }
  );

  test(
    "runtime omits interactive from START.bindings when interaction handling is explicitly disabled",
    async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-no-interactive-binding-capture-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);

      try {
        const result = await runTestConnector({
          // Bare runtime unit test: no server, no registered connector, an
          // unreachable rsUrl. A pure-echo admission just needs to clear the
          // gate so the START.bindings capture under test is reached.
          admitRunConnection: fakeEchoAdmitRunConnection(),
          collectionMode: "full_refresh",
          connectorId: "test",
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: null,
          ownerToken: "test",
          persistState: true,
          rsUrl: "http://localhost:9999",
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.bindings, {
          browser: {},
          filesystem: {},
          network: {},
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
      }
    }
  );
});
