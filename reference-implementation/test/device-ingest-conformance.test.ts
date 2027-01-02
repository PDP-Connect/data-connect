// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { withReauthoredFixtureDeclaration } from "./helpers/fixture-source-declaration.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { setImmediate as yieldImmediate } from "node:timers/promises";

import { __setRegisterConnectorPhaseHookForTest, registerConnector } from "../server/auth.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import {
  __setConnectorInstanceWritePhaseHookForTest,
  connectorInstanceWriteCoordinatorStatsForTests,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { startServer as startServerBase } from "../server/index.ts";
import { __setPostgresRecordSortBackfillPhaseHookForTest } from "../server/postgres-records.ts";
import {
  closePostgresStorage,
  getPostgresPool,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import {
  createPostgresDeviceExporterStore,
  createSqliteDeviceExporterStore,
} from "../server/stores/device-exporter-store.ts";
import { createRecordRejectionStore } from "../server/stores/record-rejection-store.ts";
import { fingerprintDeviceAttemptManifest } from "../server/device-ingest-attempt-context.ts";
import { getDefaultClientEventSubscriptionStore } from "../server/stores/client-event-subscription-store.ts";
import {
  __setIndexPublishPhaseHookForTest,
  __setRecordIndexFaultHookForTest,
  __setSqliteRecordSortBackfillPhaseHookForTest,
  deleteAllRecords,
  deleteRecord,
  drainConnectorInstanceIndexWork,
  ingestRecord,
  ingestRecords,
  setClientEventEnqueueHook,
} from "../server/records.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { __setDeviceIngestPhaseFaultHookForTest } from "../server/routes/ref-device-exporters.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { currentStorageGeneration } from "../server/storage-generation.ts";
import { systemScope } from "../server/person-scope.ts";
import { catchUpConnectionSearchWords, runSearchIndexDirtyReconcileRound } from "../server/search-index-reconcile.ts";
import { POSTGRES_WORDS_SUFFIX, postgresSearchDocument } from "../server/search-words.ts";
import { __setLexicalWordsUpgradePhaseHookForTest, upgradeLexicalWords } from "../server/search-words-upgrade.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { countDirtySearchIndexScopes, isSearchIndexScopeDirty } from "../server/stores/search-index-dirty-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { createPostgresSchedulerStore } from "../server/stores/scheduler-store.ts";
import {
  DEFAULT_COLLECTOR_OUTBOX_POLICY,
  drainCollectorOutbox,
  runCollectorConnector,
  transformRecordsToCollectorEnvelopes,
} from "../../packages/collector-runtime/src/collector-runner.ts";
import { LocalDeviceClient } from "../../packages/collector-runtime/src/local-device-client.ts";
import { buildLocalDeviceOutboxId, LocalDeviceOutbox } from "../../packages/collector-runtime/src/local-device-outbox.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { serveMutableCodexMessages } from "./helpers/mutable-codex-messages.ts";

// Index writes wait until a source was not saved to for a while. No test here is about that wait.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

serveMutableCodexMessages();

const DEDICATED_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const RUN_CHECKPOINT_RESTORE_DRILL = process.env.PDPP_RUN_CHECKPOINT_RESTORE_DRILL === "1";
const PROTOCOL_HEADERS = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
const execFileAsync = promisify(execFile);
let unique = 0;

function startServer(
  options: Parameters<typeof startServerBase>[0] & { databaseUrl?: string; storageBackend?: "postgres" }
) {
  return startServerBase(options);
}

// Row shapes here are genuinely heterogeneous: the same driver method serves
// both SQLite and Postgres queries (different column sets) and callers project
// arbitrary subsets. A permissive record keeps the conformance oracle's
// dynamic field access honest without inventing a rigid shape the two
// backends don't actually share.
type Row = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;

function nextId(prefix: string): string {
  unique += 1;
  return `${prefix}-${process.pid}-${Date.now()}-${unique}`;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runSerial<T>(items: readonly T[], action: (item: T) => Promise<void>, index = 0): Promise<void> {
  if (index >= items.length) {
    return;
  }
  const item = items[index];
  if (item === undefined) {
    return;
  }
  await action(item);
  await runSerial(items, action, index + 1);
}

async function within<T>(promise: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Durable record commit does not block on derived lexical/semantic index
// maintenance (records.ts's scheduleRecordIndexMaintenance runs it on a
// fire-and-forget per-connector-instance lane). A writer's own promise
// resolving therefore proves the durable row landed, not that its derived
// index converged -- drainConnectorInstanceIndexWork is the scheduler's own
// settlement barrier (awaits the real per-instance tail chain to
// quiescence), the deterministic way to observe that convergence before
// asserting on lexical/semantic content.
function waitForDeferredIndexWorkToDrain(timeoutMs = 10_000): Promise<void> {
  return drainConnectorInstanceIndexWork(timeoutMs);
}

type CanonicalValue = null | string | number | boolean | CanonicalValue[] | { [key: string]: CanonicalValue };

function canonical(value: unknown): CanonicalValue {
  if (value === null || typeof value !== "object") {
    return value as CanonicalValue;
  }
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, canonical(record[key])])
  );
}

function bodyHash(records: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(records)))
    .digest("hex");
}

function vectorForText(text: string): Float32Array {
  const digest = createHash("sha256").update(String(text)).digest();
  return new Float32Array([
    digest.readUInt16BE(0) / 65_535,
    digest.readUInt16BE(2) / 65_535,
    digest.readUInt16BE(4) / 65_535,
  ]);
}

function normalizedVector(vector: Float32Array): number[] {
  return Array.from(vector, (value) => Number(Number(value).toFixed(5)));
}

function normalizedBlobVector(value: Buffer | Uint8Array): number[] {
  const bytes = Buffer.from(value);
  return normalizedVector(
    new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT)
  );
}

function parseResponseJson(value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return JSON.parse(value);
  }
  return value;
}

interface DeviceRecordOptions {
  fields?: Record<string, unknown>;
  nested?: unknown;
  op?: string;
  timestamp?: string;
}

interface DeviceRecord {
  data: Record<string, unknown>;
  emitted_at: string;
  op: string;
  record_key: string;
  stream: string;
}

function deviceRecord(
  key: string,
  content: unknown,
  { op = "upsert", nested = null, timestamp = "2026-07-16T12:00:00.000Z", fields = {} }: DeviceRecordOptions = {}
): DeviceRecord {
  return {
    data:
      op === "delete"
        ? { id: key }
        : {
            content,
            id: key,
            role: "user",
            session_id: `session-${key}`,
            timestamp,
            type: "text",
            ...(nested ? { nested } : {}),
            ...fields,
          },
    emitted_at: timestamp,
    op,
    record_key: key,
    stream: "messages",
  };
}

/** A deletion that names a stored record as its new form applies at once; any other waits for the end of the sync. */
const replacedBy = (key: string, record: DeviceRecord) => ({ ...record, replaced_by: [key] });

interface DirectRecord {
  data: Record<string, unknown>;
  emitted_at: string;
  key: string;
  op: "delete" | "upsert";
  stream: string;
}

function directRecord(key: string, content: unknown, options: DeviceRecordOptions = {}): DirectRecord {
  const record = deviceRecord(key, content, options);
  return {
    data: record.data,
    emitted_at: record.emitted_at,
    key: record.record_key,
    op: record.op === "delete" ? "delete" : "upsert",
    stream: record.stream,
  };
}

interface EnrolledDevice {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly device_id: string;
  readonly device_token: string;
  readonly source_instance_id: string;
}

interface DeviceBatch {
  batch_id: string;
  batch_seq: number;
  body_hash: string;
  connector_id: string;
  device_id: string;
  records: unknown[];
  source_instance_id: string;
}

function batch(device: EnrolledDevice, batchId: string, records: unknown[], batchSeq = 1): DeviceBatch {
  return {
    batch_id: batchId,
    batch_seq: batchSeq,
    body_hash: bodyHash(records),
    connector_id: device.connector_id,
    device_id: device.device_id,
    records,
    source_instance_id: device.source_instance_id,
  };
}

interface DeterministicBackendOptions {
  onEmbed?: ((text: string) => Promise<void>) | null;
}

interface DeterministicBackend {
  available: () => boolean;
  calls: () => number;
  dimensions: () => number;
  distanceMetric: () => "cosine";
  embedDocument: (text: string) => Promise<Float32Array>;
  embedQuery: (text: string) => Promise<Float32Array>;
  identity: () => string;
  languageBias: () => unknown;
  model: () => string;
  profileId: () => string;
  setEmbedHook: (hook: ((text: string) => Promise<void>) | null) => void;
  supportsDeviceAttemptDeadline: () => boolean;
  [key: string]: unknown;
}

function deterministicBackend({ onEmbed = null }: DeterministicBackendOptions = {}): DeterministicBackend {
  let embedHook = onEmbed;
  let documentCalls = 0;
  return {
    available: () => true,
    calls: () => documentCalls,
    dimensions: () => 3,
    distanceMetric: () => "cosine",
    embedDocument: async (text) => {
      documentCalls += 1;
      await embedHook?.(text);
      return vectorForText(text);
    },
    embedQuery: async (text) => vectorForText(text),
    identity: () => "device-ingest-conformance-stub",
    languageBias: () => null,
    model: () => "device-ingest-conformance-stub",
    profileId: () => "device-ingest-conformance",
    setEmbedHook: (hook) => {
      embedHook = hook;
    },
    supportsDeviceAttemptDeadline: () => true,
  };
}

type CloseableTestServer = Awaited<ReturnType<typeof startServer>>;

async function closeServer(server: CloseableTestServer): Promise<void> {
  server.abortStartupBackfill("test shutdown");
  server.schedulerManager?.stop?.();
  server.stopBrowserSurfaceLeaseSweep();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
    server.controller.drainActiveRuns(5000),
    server.startupBackfillDone,
    server.startupSummaryEvidenceSweepDone,
    server.stopClientEventDeliveryWorker(),
  ]);
}

interface JsonResponse {
  readonly body: Record<string, unknown> | null;
  readonly status: number;
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<JsonResponse> {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    method: "POST",
  });
  const text = await response.text();
  return { body: (text ? JSON.parse(text) : null) as Record<string, unknown> | null, status: response.status };
}

function authHeaders(deviceToken: string): Record<string, string> {
  return { Authorization: `Bearer ${deviceToken}`, ...PROTOCOL_HEADERS };
}

function mustExist<T>(value: T | null | undefined, description: string): T {
  assert.ok(value, description);
  return value;
}

function bodyOf(response: JsonResponse): Record<string, unknown> {
  assert.ok(response.body, "response has a JSON body");
  return response.body;
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  assert.equal(typeof value, "string", `${field} must be a string`);
  return value as string;
}

function errorCode(response: JsonResponse): string {
  const { error } = bodyOf(response);
  assert.ok(error && typeof error === "object", "response body must carry an error object");
  return stringField(error as Record<string, unknown>, "code");
}

async function enrollDevice(asUrl: string, localBindingName: string): Promise<EnrolledDevice> {
  const code = await postJson(`${asUrl}/_ref/device-exporters/enrollment-codes`, {
    connector_id: "codex",
    local_binding_name: localBindingName,
  });
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const enrolled = await postJson(
    `${asUrl}/_ref/device-exporters/enroll`,
    { enrollment_code: stringField(bodyOf(code), "enrollment_code") },
    PROTOCOL_HEADERS
  );
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  const body = bodyOf(enrolled);
  return {
    connector_id: stringField(body, "connector_id"),
    connector_instance_id: stringField(body, "connector_instance_id"),
    device_id: stringField(body, "device_id"),
    device_token: stringField(body, "device_token"),
    source_instance_id: stringField(body, "source_instance_id"),
  };
}

function deviceIngestUrl(asUrl: string, device: EnrolledDevice): string {
  return `${asUrl}/_ref/device-exporters/${encodeURIComponent(device.device_id)}/ingest-batches`;
}

async function withTemporaryPostgres(fn: (url: string) => Promise<void>): Promise<void> {
  const connectionString = mustExist(DEDICATED_POSTGRES_URL, "a dedicated Postgres URL must be selected");
  const database = `pdpp_ingest_oracle_${process.pid}_${Date.now()}_${unique}`;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString,
      databaseName: database,
    },
    fn
  );
}

test(
  "Postgres restore to S followed by a pending local checkpoint must not skip the accepted record lost by restore",
  {
    skip: !RUN_CHECKPOINT_RESTORE_DRILL
      ? "set PDPP_RUN_CHECKPOINT_RESTORE_DRILL=1 to run the Docker-backed PostgreSQL dump/restore drill"
      : DEDICATED_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
  },
  async (t) => {
    const workDir = await mkdtemp(join(tmpdir(), "pdpp-checkpoint-restore-"));
    const dumpPath = join(workDir, "server-state.dump");
    await withTemporaryPostgres(async (databaseUrl) => {
      const parsedUrl = new URL(databaseUrl);
      const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1));
      const postgresContainer = process.env.PDPP_TEST_POSTGRES_RESTORE_CONTAINER;
      assert.ok(postgresContainer, "PDPP_TEST_POSTGRES_RESTORE_CONTAINER must name the disposable test container");
      const containerDumpPath = `/tmp/pdpp-checkpoint-restore-${process.pid}-${unique}.dump`;
      let server: CloseableTestServer | null = null;
      let outbox: LocalDeviceOutbox | null = null;
      let unsafeOutbox: LocalDeviceOutbox | null = null;
      try {
        const startPostgresServer = async () => {
          initDb(":memory:");
          return startServer({
            asPort: 0,
            databaseUrl,
            dbPath: ":memory:",
            quiet: true,
            rsPort: 0,
            storageBackend: "postgres",
          });
        };
        server = await startPostgresServer();
        const asUrl = `http://localhost:${server.asPort}`;
        const device = await enrollDevice(asUrl, `checkpoint-restore-${process.pid}-${Date.now()}`);
        const client = new LocalDeviceClient({
          baseUrl: asUrl,
          deviceId: device.device_id,
          deviceToken: device.device_token,
        });
        const queuePath = join(workDir, "local-outbox.sqlite");
        outbox = new LocalDeviceOutbox({ path: queuePath });

        const enqueueRecords = (batchId: string, batchSeq: number, recordIds: readonly string[]) => {
          const records = transformRecordsToCollectorEnvelopes({
            batchId,
            batchSeq,
            connectorId: device.connector_id,
            deviceId: device.device_id,
            messages: recordIds.map((recordId) => ({
                data: { id: recordId },
                emitted_at: "2026-10-15T12:00:00.000Z",
                key: recordId,
                stream: "messages",
                type: "RECORD",
              })),
            sourceInstanceId: device.source_instance_id,
          });
          outbox?.enqueue({
            id: buildLocalDeviceOutboxId({ kind: "record_batch", parts: [batchId], sourceInstanceId: device.source_instance_id }),
            kind: "record_batch",
            payload: {
              batchId,
              batchSeq,
              connectorId: device.connector_id,
              deviceId: device.device_id,
              records,
              sourceInstanceId: device.source_instance_id,
            },
            sourceInstanceId: device.source_instance_id,
          });
        };
        const drainOne = () =>
          drainCollectorOutbox({
            client,
            connectorId: device.connector_id,
            holderId: "restore-checkpoint-drill",
            outbox: mustExist(outbox, "local SQLite outbox is open"),
            policy: { ...DEFAULT_COLLECTOR_OUTBOX_POLICY, maxDrainIterations: 1 },
            sourceInstanceId: device.source_instance_id,
          });

        await client.putSourceInstanceState({
          sourceInstanceId: device.source_instance_id,
          state: { messages: { cursor: "cursor-S" } },
        });
        assert.equal((await postgresQuery("SELECT count(*)::integer AS count FROM records")).rows[0]?.count, 0);

        // A custom-format dump captures restore point S with collectors stopped. The test
        // restores this database after it accepts the later batch at T.
        await execFileAsync("docker", [
          "exec",
          "--user",
          "postgres",
          postgresContainer,
          "pg_dump",
          "--format=custom",
          `--file=${containerDumpPath}`,
          `--dbname=${databaseName}`,
        ]);
        await execFileAsync("docker", ["cp", `${postgresContainer}:${containerDumpPath}`, dumpPath]);
        const recoveredRecordIds = ["record-after-S-1", "record-after-S-2"];
        enqueueRecords("batch-after-S", 2, recoveredRecordIds);
        assert.equal((await drainOne()).sentByKind.record_batch, 1, "later batch is durably accepted before restore");
        assert.equal(
          (await postgresQuery(
            "SELECT status FROM device_ingest_batch_outcomes WHERE device_id = $1 AND batch_id = $2",
            [device.device_id, "batch-after-S"]
          )).rows[0]?.status,
          "accepted",
          "later batch has a durable accepted receipt before the restore"
        );
        assert.deepEqual((await postgresQuery(
          "SELECT record_key FROM records WHERE connector_instance_id = $1 ORDER BY record_key",
          [device.connector_instance_id]
        )).rows.map((row) => String(row.record_key)), recoveredRecordIds, "both records exist before restore");
        const stateBeforeRestore = await client.getSourceInstanceState({ sourceInstanceId: device.source_instance_id });
        assert.equal((stateBeforeRestore.state.messages as { cursor?: string }).cursor, "cursor-S");
        assert.ok(stateBeforeRestore.state.$collection_scope, "collection boundary remains present at restore point S");
        outbox.enqueue({
          id: buildLocalDeviceOutboxId({
            kind: "checkpoint",
            parts: [device.connector_id, { messages: { cursor: "cursor-T" } }],
            sourceInstanceId: device.source_instance_id,
          }),
          kind: "checkpoint",
          payload: {
            connectorId: device.connector_id,
            sourceInstanceId: device.source_instance_id,
            state: { messages: { cursor: "cursor-T" } },
          },
          sourceInstanceId: device.source_instance_id,
        });

        outbox.close();
        outbox = null;
        const quarantinePath = join(workDir, "quarantined-pending-outbox.sqlite");
        await rename(queuePath, quarantinePath);
        assert.equal(await stat(queuePath).then(() => true, () => false), false, "old outbox was moved aside");
        assert.ok((await stat(quarantinePath)).size > 0, "pending checkpoint outbox is preserved in quarantine");

        await closeServer(server);
        server = null;
        await closePostgresStorage();
        closeDb();
        await execFileAsync("docker", ["cp", dumpPath, `${postgresContainer}:${containerDumpPath}`]);
        await execFileAsync("docker", [
          "exec",
          "--user",
          "postgres",
          postgresContainer,
          "pg_restore",
          "--clean",
          "--if-exists",
          "--no-owner",
          "--no-privileges",
          "--exit-on-error",
          `--dbname=${databaseName}`,
          containerDumpPath,
        ]);

        server = await startPostgresServer();
        const restoredClient = new LocalDeviceClient({
          baseUrl: `http://localhost:${server.asPort}`,
          deviceId: device.device_id,
          deviceToken: device.device_token,
        });
        const lostRecordRows = await postgresQuery(
          "SELECT record_key FROM records WHERE connector_instance_id = $1 AND record_key = ANY($2)",
          [device.connector_instance_id, recoveredRecordIds]
        );
        const lostReceiptRows = await postgresQuery(
          "SELECT status FROM device_ingest_batch_outcomes WHERE device_id = $1 AND batch_id = $2",
          [device.device_id, "batch-after-S"]
        );
        assert.equal(lostRecordRows.rowCount, 0, "restore to S removes the later accepted record");
        assert.equal(lostReceiptRows.rowCount, 0, "restore to S removes the later accepted receipt");

        const resetStore = createPostgresSchedulerStore();
        const resetRun = (runId: string) => resetStore.resetStateAndUpsertActiveRun?.({
          connector_id: device.connector_id,
          connector_instance_id: device.connector_instance_id,
          run_generation: unique++,
          run_id: runId,
          scenario_id: "restore-checkpoint-drill",
          started_at: new Date().toISOString(),
          trace_id: runId,
        });
        const unsafeOutboxPath = join(workDir, "unsafe-replay-outbox.sqlite");
        await copyFile(quarantinePath, unsafeOutboxPath);
        const unsafeHandle = new LocalDeviceOutbox({ path: unsafeOutboxPath });
        unsafeOutbox = unsafeHandle;
        let observed: { cursor: string | undefined; recordKeys: string[] };
        try {
          assert.equal(await resetRun("restore-reset-pending-checkpoint"), true);
          const resetBeforePendingDrain = await restoredClient.getSourceInstanceState({ sourceInstanceId: device.source_instance_id });
          assert.deepEqual(resetBeforePendingDrain.state, { $collection_scope: stateBeforeRestore.state.$collection_scope });
          const drain = await drainCollectorOutbox({
            client: restoredClient,
            connectorId: device.connector_id,
            holderId: "restore-checkpoint-drain",
            outbox: unsafeHandle,
            policy: DEFAULT_COLLECTOR_OUTBOX_POLICY,
            sourceInstanceId: device.source_instance_id,
          });
          assert.equal(drain.sentByKind.checkpoint, 1);
          const restoredState = await restoredClient.getSourceInstanceState({ sourceInstanceId: device.source_instance_id });
          const recordRows = await postgresQuery(
            `SELECT record_key FROM records
              WHERE connector_instance_id = $1 AND stream = 'messages'
              ORDER BY record_key`,
            [device.connector_instance_id]
          );
          observed = {
            cursor: (restoredState.state.messages as { cursor?: string } | undefined)?.cursor,
            recordKeys: recordRows.rows.map((row) => String(row.record_key)),
          };
        } finally {
          unsafeOutbox = null;
          unsafeHandle.close();
        }

        assert.equal(observed.cursor, "cursor-T", "pending checkpoint advances the restored cursor to T");
        assert.deepEqual(observed.recordKeys, [], "no lost record was replayed by draining the checkpoint");
        console.log("unsafe-reset-with-pending-checkpoint", JSON.stringify({
          cursor: observed.cursor,
          lostRecordRows: lostRecordRows.rowCount,
          lostReceiptRows: lostReceiptRows.rowCount,
          recordKeys: observed.recordKeys,
        }));

        const unsafeFixturePath = join(workDir, "unsafe-resume-fixture.mjs");
        await writeFile(unsafeFixturePath, `
          let input = "";
          await new Promise((resolve) => process.stdin.on("data", (chunk) => {
            input += chunk;
            if (input.includes("\\n")) resolve();
          }));
          const start = JSON.parse(input.split("\\n")[0]);
          const ids = start.state?.messages?.cursor === "cursor-T" ? [] : ["record-after-S-1", "record-after-S-2"];
          for (const id of ids) process.stdout.write(JSON.stringify({
            type: "RECORD", stream: "messages", key: id, data: { id }, emitted_at: "2026-10-15T12:00:00.000Z",
          }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: ids.length }) + "\\n");
        `);
        const unsafeResume = await runCollectorConnector({
          baseUrl: `http://localhost:${server.asPort}`,
          connector: {
            args: [unsafeFixturePath], command: "node", connector_id: device.connector_id,
            protocol_capabilities: [], runtime_requirements: { bindings: {} }, streams: ["messages"],
          },
          deviceId: device.device_id, deviceToken: device.device_token,
          executionRoot: await realpath(workDir), queuePath: unsafeOutboxPath,
          sourceInstanceId: device.source_instance_id,
        });
        assert.equal((unsafeResume.priorState?.messages as { cursor?: string })?.cursor, "cursor-T");
        assert.equal(unsafeResume.done?.status, "succeeded");
        assert.equal(unsafeResume.recordsQueued, 0, "resuming at T skips the two available source records");
        assert.equal((await postgresQuery(
          "SELECT count(*)::integer AS count FROM records WHERE connector_instance_id = $1",
          [device.connector_instance_id]
        )).rows[0]?.count, 0, "the unsafe collector run leaves both restored-away records missing");

        await t.test("quarantining the pending outbox and collecting from reset state restores the exact record set", async () => {
          await closeServer(server!);
          server = null;
          await closePostgresStorage();
          closeDb();
          await execFileAsync("docker", ["cp", dumpPath, `${postgresContainer}:${containerDumpPath}`]);
          await execFileAsync("docker", [
            "exec", "--user", "postgres", postgresContainer, "pg_restore", "--clean", "--if-exists",
            "--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${databaseName}`, containerDumpPath,
          ]);
          server = await startPostgresServer();
          const mitigationClient = new LocalDeviceClient({
            baseUrl: `http://localhost:${server.asPort}`,
            deviceId: device.device_id,
            deviceToken: device.device_token,
          });
          assert.equal(await resetRun("restore-reset-quarantined-outbox"), true);
          assert.deepEqual(
            (await mitigationClient.getSourceInstanceState({ sourceInstanceId: device.source_instance_id })).state,
            { $collection_scope: stateBeforeRestore.state.$collection_scope },
            "reset clears stream cursors and preserves the collection boundary before recollection"
          );

          const fixturePath = join(workDir, "restore-recollect-fixture.mjs");
          await writeFile(fixturePath, `
            let input = "";
            await new Promise((resolve) => process.stdin.on("data", (chunk) => {
              input += chunk;
              if (input.includes("\\n")) resolve();
            }));
            const start = JSON.parse(input.split("\\n")[0]);
            const mode = process.argv[2];
            const cursor = start.state?.messages?.cursor;
            const stateMatchesMode = mode === "expect-reset" ? cursor === undefined : cursor === "cursor-T";
            if (stateMatchesMode) {
              for (const id of ["record-after-S-1", "record-after-S-2"]) {
                process.stdout.write(JSON.stringify({
                  type: "RECORD", stream: "messages", key: id, data: { id }, emitted_at: "2026-10-15T12:00:00.000Z",
                }) + "\\n");
              }
              process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: { cursor: "cursor-T" } }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 2 }) + "\\n");
            } else {
              process.stdout.write(JSON.stringify({ type: "DONE", status: "failed", records_emitted: 0 }) + "\\n");
            }
          `);
          const recollect = await runCollectorConnector({
            baseUrl: `http://localhost:${server!.asPort}`,
            connector: {
              args: [fixturePath, "expect-reset"],
              command: "node",
              connector_id: device.connector_id,
              protocol_capabilities: [],
              runtime_requirements: { bindings: {} },
              streams: ["messages"],
            },
            deviceId: device.device_id,
            deviceToken: device.device_token,
            executionRoot: await realpath(workDir),
            queuePath: join(workDir, "fresh-outbox-first.sqlite"),
            sourceInstanceId: device.source_instance_id,
          });
          assert.deepEqual(recollect.priorState, { $collection_scope: stateBeforeRestore.state.$collection_scope });
          assert.equal(recollect.recordsQueued, 2, "fixture recollects both lost records from reset START.state");
          assert.equal(recollect.done?.status, "succeeded");
          console.log("recollect-run-result", JSON.stringify({
            flushedState: recollect.flushedState,
            sentBatches: recollect.sentBatches,
            statePutFailed: recollect.statePutFailed,
          }));

          const recoveredRows = await postgresQuery(
            `SELECT record_key FROM records
              WHERE connector_instance_id = $1 AND stream = 'messages'
              ORDER BY record_key`,
            [device.connector_instance_id]
          );
          const recoveredReceipt = await postgresQuery(
            `SELECT status FROM device_ingest_batch_outcomes
              WHERE device_id = $1 AND source_instance_id = $2 AND status = 'accepted'`,
            [device.device_id, device.source_instance_id]
          );
          const recoveredState = await mitigationClient.getSourceInstanceState({ sourceInstanceId: device.source_instance_id });
          const mitigationObserved = {
            cursor: (recoveredState.state.messages as { cursor?: string } | undefined)?.cursor,
            recordKeys: recoveredRows.rows.map((row) => String(row.record_key)),
            receipt: recoveredReceipt.rows[0]?.status,
          };
          assert.deepEqual(mitigationObserved, {
            cursor: "cursor-T",
            recordKeys: recoveredRecordIds,
            receipt: "accepted",
          });
          assert.equal(mitigationObserved.recordKeys.length - observed.recordKeys.length, 2, "recollection recovers both records absent after restore");
          const replay = await runCollectorConnector({
            baseUrl: `http://localhost:${server!.asPort}`,
            connector: {
              args: [fixturePath, "replay"],
              command: "node",
              connector_id: device.connector_id,
              protocol_capabilities: [],
              runtime_requirements: { bindings: {} },
              streams: ["messages"],
            },
            deviceId: device.device_id,
            deviceToken: device.device_token,
            executionRoot: await realpath(workDir),
            queuePath: join(workDir, "fresh-outbox-replay.sqlite"),
            sourceInstanceId: device.source_instance_id,
          });
          assert.equal(replay.recordsQueued, 2);
          assert.equal(replay.done?.status, "succeeded");
          assert.equal(replay.sentBatches, 1, "replayed records are accepted by the real backend");
          assert.equal(replay.statePutFailed, false);
          assert.equal((await postgresQuery(
            "SELECT count(*)::integer AS count FROM device_ingest_batch_outcomes WHERE device_id = $1 AND source_instance_id = $2 AND status = 'accepted'",
            [device.device_id, device.source_instance_id]
          )).rows[0]?.count, 1, "identical replay keeps the accepted deterministic batch receipt");
          assert.deepEqual(
            (await postgresQuery(
              `SELECT record_key FROM records WHERE connector_instance_id = $1 AND stream = 'messages' ORDER BY record_key`,
              [device.connector_instance_id]
            )).rows.map((row) => String(row.record_key)),
            recoveredRecordIds,
            "replaying both canonical records leaves the exact two-record set"
          );
          console.log("quarantine-reset-recollect-pass", JSON.stringify({
            cursor: mitigationObserved.cursor,
            quarantinedOutboxPreserved: true,
            recordKeys: mitigationObserved.recordKeys,
            receipt: mitigationObserved.receipt,
          }));
        });

        await t.test(
          "a pending checkpoint after restore/reset does not skip the accepted record lost by restore",
          {
            skip: "known gap: restoring PostgreSQL to S removes the accepted records and receipt from S-to-T, but draining the still-pending SQLite checkpoint after reset advances the cursor to T and suppresses their recollection",
          },
          () => {
            assert.deepEqual(observed.recordKeys, recoveredRecordIds);
          }
        );
      } finally {
        outbox?.close();
        unsafeOutbox?.close();
        if (server) await closeServer(server);
        await closePostgresStorage().catch(() => undefined);
        closeDb();
        await execFileAsync("docker", [
          "exec",
          "--user",
          "postgres",
          postgresContainer,
          "rm",
          "-f",
          containerDumpPath,
        ]).catch(() => undefined);
      }
    }).finally(() => rm(workDir, { force: true, recursive: true }));
  }
);

type BackendKind = "sqlite" | "postgres";

interface RecordSnapshot extends Row {
  cursor_value: unknown;
  deleted: boolean;
  primary_key_text: string;
  record_json: JsonRecord;
  record_json_raw: string;
  version: number;
}

interface SemanticRow {
  record_key: string;
  scope_key: string;
}

interface SemanticEmbeddingRow extends SemanticRow {
  embedding: number[];
}

interface DerivedState {
  lexicalMeta: Row[];
  semanticMeta: Row[];
  semanticProgress: Row[];
}

interface DiagnosticsSnapshot {
  device: {
    last_ingest_at: unknown;
    last_heartbeat_at: unknown;
    stale: unknown;
    last_error: unknown;
  };
  source: {
    accepted_record_count: unknown;
    rejected_record_count: unknown;
    last_ingest_at: unknown;
    last_heartbeat_at: unknown;
    last_heartbeat_status: unknown;
    records_pending: unknown;
    outbox_diagnostics: unknown;
    outbox_state: unknown;
    local_collector_gaps: unknown;
    last_error: unknown;
  };
}

interface DriverSnapshot {
  derived: DerivedState;
  diagnostics: DiagnosticsSnapshot;
  histories: Record<string, Array<{ version: number; deleted: boolean }>>;
  lexical: Record<string, Row[]>;
  outcome: Row | null;
  outcomes: Row[];
  records: Record<string, RecordSnapshot | null>;
  semantic: Record<string, SemanticRow[]>;
  versionCounter: number;
}

interface Driver {
  asUrl: string;
  rsUrl: string;
  changes: (instanceId: string, key: string) => Promise<number>;
  derivedState: (instanceId: string) => Promise<DerivedState>;
  diagnostics: (device: EnrolledDevice, sourceInstanceId: string) => Promise<DiagnosticsSnapshot["source"]>;
  diagnosticsSnapshot: (device: EnrolledDevice, sourceInstanceId: string) => Promise<DiagnosticsSnapshot>;
  disableSemanticBackend: () => void;
  embeddingCalls: () => number;
  enroll: (name: string) => Promise<EnrolledDevice>;
  eraseDerived: (instanceId: string, key: string) => Promise<void>;
  history: (instanceId: string, key: string) => Promise<Array<{ version: number; deleted: boolean }>>;
  ingest: (device: EnrolledDevice, request: unknown) => Promise<JsonResponse>;
  kind: BackendKind;
  lexical: (instanceId: string, key: string) => Promise<Row[]>;
  manifest: () => Promise<JsonRecord>;
  mutateOutcomeIdentity: (device: EnrolledDevice, batchId: string, column: string, value: unknown) => Promise<void>;
  outcome: (device: EnrolledDevice, batchId: string) => Promise<Row | null>;
  outcomes: (device: EnrolledDevice) => Promise<Row[]>;
  record: (instanceId: string, key: string, streamName?: string) => Promise<RecordSnapshot | null>;
  registerManifest: (manifest: unknown, options?: Record<string, unknown>) => Promise<void>;
  restoreSemanticBackend: () => void;
  semantic: (instanceId: string, key: string) => Promise<SemanticRow[]>;
  semanticWithEmbedding: (instanceId: string, key: string) => Promise<SemanticEmbeddingRow[]>;
  setEmbeddingHook: (hook: ((text: string) => Promise<void>) | null) => void;
  snapshot: (args: { device: EnrolledDevice; batchId: string; keys: string[] }) => Promise<DriverSnapshot>;
  target: (instanceId: string) => { connector_id: string; connector_instance_id: string };
  versions: (instanceId: string) => Promise<number>;
}

async function withBackend(kind: BackendKind, fn: (driver: Driver) => Promise<void>): Promise<void> {
  const backend = deterministicBackend();
  if (kind === "sqlite") {
    const server: CloseableTestServer = await startServer({
      asPort: 0,
      dbPath: ":memory:",
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
      semanticRetrievalBackend: backend,
    });
    try {
      await server.startupBackfillDone?.catch(() => undefined);
      await fn(createDriver({ kind, semanticBackend: backend, server }));
    } finally {
      __setConnectorInstanceWritePhaseHookForTest(null);
      __setDeviceIngestPhaseFaultHookForTest(null);
      __setIndexPublishPhaseHookForTest(null);
      __setRecordIndexFaultHookForTest(null);
      __setSqliteRecordSortBackfillPhaseHookForTest(null);
      __setRegisterConnectorPhaseHookForTest(null);
      __setLexicalBackfillPhaseHookForTest(null);
      __setPostgresRecordSortBackfillPhaseHookForTest(null);
      setClientEventEnqueueHook(null);
      configureSemanticBackend(backend);
      await closeServer(server);
      closeDb();
    }
    return;
  }

  await withTemporaryPostgres(async (url) => {
    initDb(":memory:");
    const server: CloseableTestServer = await startServer({
      asPort: 0,
      databaseUrl: url,
      dbPath: ":memory:",
      preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
      quiet: true,
      rsPort: 0,
      semanticRetrievalBackend: backend,
      storageBackend: "postgres",
    });
    try {
      await server.startupBackfillDone?.catch(() => undefined);
      await fn(createDriver({ kind, semanticBackend: backend, server }));
    } finally {
      __setConnectorInstanceWritePhaseHookForTest(null);
      __setDeviceIngestPhaseFaultHookForTest(null);
      __setIndexPublishPhaseHookForTest(null);
      __setRecordIndexFaultHookForTest(null);
      __setSqliteRecordSortBackfillPhaseHookForTest(null);
      __setRegisterConnectorPhaseHookForTest(null);
      __setLexicalBackfillPhaseHookForTest(null);
      __setPostgresRecordSortBackfillPhaseHookForTest(null);
      setClientEventEnqueueHook(null);
      configureSemanticBackend(backend);
      await closeServer(server);
      await closePostgresStorage().catch(() => undefined);
      closeDb();
    }
  });
}

function createDriver({
  kind,
  server,
  semanticBackend,
}: {
  kind: BackendKind;
  server: CloseableTestServer;
  semanticBackend: DeterministicBackend;
}): Driver {
  const asUrl = `http://localhost:${server.asPort}`;
  const sql = {
    async execute(sqlite: string, postgres: string, params: unknown[] = []): Promise<unknown> {
      if (kind === "sqlite") {
        return getDb()
          .prepare(sqlite)
          .run(...params);
      }
      return await postgresQuery(postgres, params);
    },
    async one(sqlite: string, postgres: string, params: unknown[] = []): Promise<Row | null> {
      const rows = await this.rows(sqlite, postgres, params);
      return rows[0] ?? null;
    },
    async rows(sqlite: string, postgres: string, params: unknown[] = []): Promise<Row[]> {
      if (kind === "sqlite") {
        return getDb()
          .prepare(sqlite)
          .all(...params);
      }
      return (await postgresQuery(postgres, params)).rows;
    },
  };
  const normalizeOutcome = (row: Row | null): Row | null => {
    if (!row) {
      return null;
    }
    return {
      ...row,
      batch_seq: Number(row.batch_seq),
      durable_prefix_count: Number(row.durable_prefix_count),
      record_count: Number(row.record_count),
      response_json: parseResponseJson(row.response_json),
    };
  };

  const driver: Driver = {
    asUrl,
    rsUrl: `http://localhost:${server.rsPort}`,
    async changes(instanceId, key) {
      const row = await sql.one(
        `SELECT COUNT(*) AS count FROM record_changes
          WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = ?`,
        `SELECT COUNT(*)::integer AS count FROM record_changes
          WHERE connector_instance_id = $1 AND stream = 'messages' AND record_key = $2`,
        [instanceId, key]
      );
      return Number(mustExist(row, "a count row must always be returned").count);
    },
    async derivedState(instanceId) {
      const [lexicalMeta, semanticMeta, semanticProgress] = await Promise.all([
        sql.rows(
          `SELECT stream, fields_fingerprint FROM lexical_search_meta
            WHERE connector_instance_id = ? ORDER BY stream`,
          `SELECT stream, fields_fingerprint FROM lexical_search_meta
            WHERE connector_instance_id = $1 ORDER BY stream`,
          [instanceId]
        ),
        sql.rows(
          `SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric
             FROM semantic_search_meta WHERE connector_instance_id = ? ORDER BY stream`,
          `SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric
             FROM semantic_search_meta WHERE connector_instance_id = $1 ORDER BY stream`,
          [instanceId]
        ),
        sql.rows(
          `SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric
             FROM semantic_search_backfill_progress WHERE connector_instance_id = ? ORDER BY stream`,
          `SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric
             FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 ORDER BY stream`,
          [instanceId]
        ),
      ]);
      return { lexicalMeta, semanticMeta, semanticProgress };
    },
    async diagnostics(device, sourceInstanceId) {
      return (await this.diagnosticsSnapshot(device, sourceInstanceId)).source;
    },
    async diagnosticsSnapshot(device, sourceInstanceId) {
      interface DiagnosticsSourceRow extends Row {
        source_instance_id: string;
      }
      interface DiagnosticsDeviceRow extends Row {
        device_id: string;
        source_instances: DiagnosticsSourceRow[];
      }
      interface DiagnosticsPayload {
        data: DiagnosticsDeviceRow[];
      }
      const response = await fetch(`${asUrl}/_ref/device-exporters/diagnostics`, {
        headers: { Accept: "application/json" },
      });
      assert.equal(response.status, 200);
      const payload = (await response.json()) as DiagnosticsPayload;
      const deviceRow = mustExist(
        payload.data.find((entry) => entry.device_id === device.device_id),
        "diagnostics payload must include this device"
      );
      const source = mustExist(
        deviceRow.source_instances.find((entry) => entry.source_instance_id === sourceInstanceId),
        "diagnostics payload must include this source instance"
      );
      return {
        device: {
          last_error: deviceRow.last_error,
          last_heartbeat_at: deviceRow.last_heartbeat_at,
          last_ingest_at: deviceRow.last_ingest_at,
          stale: deviceRow.stale,
        },
        source: {
          accepted_record_count: source.accepted_record_count,
          last_error: source.last_error,
          last_heartbeat_at: source.last_heartbeat_at,
          last_heartbeat_status: source.last_heartbeat_status,
          last_ingest_at: source.last_ingest_at,
          local_collector_gaps: source.local_collector_gaps,
          outbox_diagnostics: source.outbox_diagnostics,
          outbox_state: source.outbox_state,
          records_pending: source.records_pending,
          rejected_record_count: source.rejected_record_count,
        },
      };
    },
    disableSemanticBackend: () => configureSemanticBackend(null),
    embeddingCalls: () => semanticBackend.calls(),
    async enroll(name) {
      return await enrollDevice(asUrl, `${name}-${nextId("binding")}`);
    },
    async eraseDerived(instanceId, key) {
      await sql.execute(
        `DELETE FROM lexical_search_index WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = ?`,
        `DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = 'messages' AND record_key = $2`,
        [instanceId, key]
      );
      if (kind === "sqlite") {
        const rowids: Row[] = getDb()
          .prepare("SELECT rowid FROM semantic_search_rowid WHERE connector_instance_id = ? AND record_key = ?")
          .all(instanceId, key);
        for (const row of rowids) {
          getDb().prepare("DELETE FROM semantic_search_vec WHERE rowid = ?").run(row.rowid);
        }
        getDb()
          .prepare("DELETE FROM semantic_search_rowid WHERE connector_instance_id = ? AND record_key = ?")
          .run(instanceId, key);
        getDb()
          .prepare("DELETE FROM semantic_search_blob WHERE connector_instance_id = ? AND record_key = ?")
          .run(instanceId, key);
      } else {
        await sql.execute(
          "DELETE FROM semantic_search_blob WHERE connector_instance_id = ? AND record_key = ?",
          "DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND record_key = $2",
          [instanceId, key]
        );
      }
    },
    async history(instanceId, key) {
      return await sql
        .rows(
          `SELECT version, deleted FROM record_changes
          WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = ? ORDER BY version`,
          `SELECT version, deleted FROM record_changes
          WHERE connector_instance_id = $1 AND stream = 'messages' AND record_key = $2 ORDER BY version`,
          [instanceId, key]
        )
        .then((rows) => rows.map((row) => ({ deleted: Boolean(row.deleted), version: Number(row.version) })));
    },
    async ingest(device, request) {
      return await postJson(deviceIngestUrl(asUrl, device), request, authHeaders(device.device_token));
    },
    kind,
    async lexical(instanceId, key) {
      return (
        await sql.rows(
          `SELECT field, text FROM lexical_search_index
          WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = ? ORDER BY field`,
          `SELECT field, value AS text FROM lexical_search_index
          WHERE connector_instance_id = $1 AND stream = 'messages' AND record_key = $2 ORDER BY field`,
          [instanceId, key]
        )
      ).map((row) => ({ field: String(row.field), text: String(row.text) }));
    },
    async manifest() {
      let row = await sql.one(
        "SELECT manifest FROM connectors WHERE connector_id = ?",
        "SELECT manifest FROM connectors WHERE connector_id = $1",
        ["codex"]
      );
      // Enrollment is the shipped production path that materializes a local
      // connector catalog row. Do not seed it through direct SQL: registration
      // and subsequent backfill tests must exercise the same public path.
      if (!row) {
        await enrollDevice(asUrl, nextId("manifest-primer"));
        row = await sql.one(
          "SELECT manifest FROM connectors WHERE connector_id = ?",
          "SELECT manifest FROM connectors WHERE connector_id = $1",
          ["codex"]
        );
      }
      assert.ok(row, "the shipped codex connector must be registered before device ingest");
      return typeof row.manifest === "string" ? JSON.parse(row.manifest) : (row.manifest as JsonRecord);
    },
    async mutateOutcomeIdentity(device, batchId, column, value) {
      assert.ok(
        new Set(["body_hash", "source_instance_id", "connector_instance_id", "connector_id", "batch_seq"]).has(column)
      );
      if (kind === "sqlite") {
        getDb()
          .prepare(`UPDATE device_ingest_batch_outcomes SET ${column} = ? WHERE device_id = ? AND batch_id = ?`)
          .run(value, device.device_id, batchId);
      } else {
        await postgresQuery(
          `UPDATE device_ingest_batch_outcomes SET ${column} = $1 WHERE device_id = $2 AND batch_id = $3`,
          [value, device.device_id, batchId]
        );
      }
    },
    async outcome(device, batchId) {
      const row = await sql.one(
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, created_at, accepted_at
           FROM device_ingest_batch_outcomes WHERE device_id = ? AND batch_id = ?`,
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json::text AS response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, created_at, accepted_at
           FROM device_ingest_batch_outcomes WHERE device_id = $1 AND batch_id = $2`,
        [device.device_id, batchId]
      );
      return normalizeOutcome(row);
    },
    async outcomes(device) {
      const rows = await sql.rows(
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, created_at, accepted_at
           FROM device_ingest_batch_outcomes WHERE device_id = ? ORDER BY batch_id`,
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json::text AS response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, created_at, accepted_at
           FROM device_ingest_batch_outcomes WHERE device_id = $1 ORDER BY batch_id`,
        [device.device_id]
      );
      return rows.map((row) => mustExist(normalizeOutcome(row), "a listed outcome row must normalize"));
    },
    async record(instanceId, key, streamName = "messages") {
      const row = await sql.one(
        `SELECT record_json, deleted, version, semantic_time
           FROM records WHERE connector_instance_id = ? AND stream = ? AND record_key = ?`,
        `SELECT record_json, deleted, version, cursor_value, primary_key_text, semantic_time
           FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3`,
        [instanceId, streamName, key]
      );
      if (!row) {
        return null;
      }
      const recordJson: JsonRecord =
        typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json;
      interface ManifestStream {
        cursor_field?: string;
        name?: string;
        primary_key?: string[] | string;
      }
      let sqliteLogicalFacts: { cursor: unknown; primary: string } | null = null;
      if (kind === "sqlite") {
        const manifestRow = await sql.one(
          "SELECT manifest FROM connectors WHERE connector_id = ?",
          "SELECT manifest FROM connectors WHERE connector_id = $1",
          ["codex"]
        );
        const manifest: { streams?: ManifestStream[] } | undefined =
          typeof manifestRow?.manifest === "string"
            ? JSON.parse(manifestRow.manifest)
            : (manifestRow?.manifest as { streams?: ManifestStream[] } | undefined);
        const stream = manifest?.streams?.find((entry) => entry?.name === streamName) ?? null;
        let primaryFields: string[];
        if (Array.isArray(stream?.primary_key)) {
          primaryFields = stream.primary_key;
        } else if (typeof stream?.primary_key === "string") {
          primaryFields = [stream.primary_key];
        } else {
          primaryFields = ["id"];
        }
        sqliteLogicalFacts = {
          cursor: typeof stream?.cursor_field === "string" ? (recordJson[stream.cursor_field] ?? null) : null,
          primary: primaryFields
            .map((field) => recordJson[field] ?? key)
            .map((value) => String(value ?? ""))
            .join("\u0001"),
        };
      }
      return {
        ...row,
        // SQLite stores the canonical payload plus manifest-derived semantic
        // time; PostgreSQL additionally materializes cursor/key columns.
        // Normalize the real representations against the current persisted
        // manifest without inventing SQLite columns.
        cursor_value: row.cursor_value ?? sqliteLogicalFacts?.cursor ?? null,
        deleted: Boolean(row.deleted),
        primary_key_text: (row.primary_key_text as string | undefined) ?? sqliteLogicalFacts?.primary ?? key,
        record_json: recordJson,
        record_json_raw: typeof row.record_json === "string" ? row.record_json : JSON.stringify(row.record_json),
        version: Number(row.version),
      };
    },
    async registerManifest(manifest, options = {}) {
      await registerConnector(manifest as Record<string, unknown>, options);
    },
    restoreSemanticBackend: () => configureSemanticBackend(semanticBackend),
    async semantic(instanceId, key) {
      if (kind === "sqlite") {
        return getDb()
          .prepare(
            `SELECT scope_key, record_key FROM semantic_search_rowid
            WHERE connector_instance_id = ? AND record_key = ? ORDER BY scope_key`
          )
          .all(instanceId, key)
          .map((row) => ({ record_key: String(row.record_key), scope_key: String(row.scope_key) }));
      }
      return (
        await sql.rows(
          `SELECT scope_key, record_key FROM semantic_search_blob
          WHERE connector_instance_id = ? AND record_key = ? ORDER BY scope_key`,
          `SELECT scope_key, record_key FROM semantic_search_blob
          WHERE connector_instance_id = $1 AND record_key = $2 ORDER BY scope_key`,
          [instanceId, key]
        )
      ).map((row) => ({ record_key: String(row.record_key), scope_key: String(row.scope_key) }));
    },
    async semanticWithEmbedding(instanceId, key) {
      if (kind === "sqlite") {
        if (getDb().vectorIndexKind === "sqlite-vec") {
          const rows: Row[] = getDb()
            .prepare(
              `SELECT mapping.scope_key, mapping.record_key, vec.embedding
               FROM semantic_search_rowid AS mapping
               JOIN semantic_search_vec AS vec ON vec.rowid = mapping.rowid
              WHERE mapping.connector_instance_id = ? AND mapping.record_key = ?
              ORDER BY mapping.scope_key`
            )
            .all(instanceId, key);
          return rows.map((row) => ({
            embedding: normalizedBlobVector(row.embedding as Buffer),
            record_key: row.record_key as string,
            scope_key: row.scope_key as string,
          }));
        }
        const rows: Row[] = getDb()
          .prepare(
            `SELECT scope_key, record_key, embedding
             FROM semantic_search_blob
            WHERE connector_instance_id = ? AND record_key = ?
            ORDER BY scope_key`
          )
          .all(instanceId, key);
        return rows.map((row) => ({
          embedding: normalizedBlobVector(row.embedding as Buffer),
          record_key: row.record_key as string,
          scope_key: row.scope_key as string,
        }));
      }
      const rows = await sql.rows(
        `SELECT scope_key, record_key, embedding FROM semantic_search_blob
          WHERE connector_instance_id = ? AND record_key = ? ORDER BY scope_key`,
        `SELECT scope_key, record_key, embedding::text AS embedding FROM semantic_search_blob
          WHERE connector_instance_id = $1 AND record_key = $2 ORDER BY scope_key`,
        [instanceId, key]
      );
      return rows.map((row) => ({
        embedding: normalizedVector(JSON.parse(row.embedding as string)),
        record_key: row.record_key as string,
        scope_key: row.scope_key as string,
      }));
    },
    setEmbeddingHook: (hook) => semanticBackend.setEmbedHook(hook),
    async snapshot({ device, batchId, keys }) {
      const records: Record<string, RecordSnapshot | null> = {};
      const histories: Record<string, Array<{ version: number; deleted: boolean }>> = {};
      const lexical: Record<string, Row[]> = {};
      const semantic: Record<string, SemanticRow[]> = {};
      await runSerial(keys, async (key) => {
        records[key] = await this.record(device.connector_instance_id, key);
        histories[key] = await this.history(device.connector_instance_id, key);
        lexical[key] = await this.lexical(device.connector_instance_id, key);
        semantic[key] = await this.semantic(device.connector_instance_id, key);
      });
      return {
        derived: await this.derivedState(device.connector_instance_id),
        diagnostics: await this.diagnosticsSnapshot(device, device.source_instance_id),
        histories,
        lexical,
        outcome: await this.outcome(device, batchId),
        outcomes: await this.outcomes(device),
        records,
        semantic,
        versionCounter: await this.versions(device.connector_instance_id),
      };
    },
    target(instanceId) {
      return { connector_id: "codex", connector_instance_id: instanceId };
    },
    async versions(instanceId) {
      const row = await sql.one(
        `SELECT COALESCE(max_version, 0) AS max_version
           FROM version_counter WHERE connector_instance_id = ? AND stream = 'messages'`,
        `SELECT COALESCE(max_version, 0)::bigint AS max_version
           FROM version_counter WHERE connector_instance_id = $1 AND stream = 'messages'`,
        [instanceId]
      );
      return Number(row?.max_version ?? 0);
    },
  };
  return driver;
}

interface ManifestStreamMutable {
  consent_time_field?: string;
  cursor_field?: string;
  name?: string;
  primary_key?: string[];
  query: { search: { lexical_fields?: string[]; semantic_fields?: string[] } };
  schema: { properties: Record<string, unknown> };
  semantics?: string;
  [key: string]: unknown;
}

interface ConnectorManifestMutable {
  storage_binding?: unknown;
  streams: ManifestStreamMutable[];
  [key: string]: unknown;
}

type ManifestMutation = (messages: ManifestStreamMutable, manifest: ConnectorManifestMutable) => void;

async function configureMessagesManifest(
  driver: Driver,
  mutation: ManifestMutation | null = null
): Promise<ConnectorManifestMutable> {
  const manifest = structuredClone(await driver.manifest()) as ConnectorManifestMutable;
  const messages = mustExist(
    manifest.streams.find((stream) => stream.name === "messages"),
    "shipped codex manifest must retain messages"
  );
  messages.query.search.lexical_fields = ["content"];
  messages.query.search.semantic_fields = ["content"];
  mutation?.(messages, manifest);
  const reauthored = withReauthoredFixtureDeclaration(manifest);
  await driver.registerManifest(reauthored);
  const persisted = (await driver.manifest()) as ConnectorManifestMutable;
  const persistedMessages = mustExist(
    persisted.streams.find((stream) => stream.name === "messages"),
    "persisted manifest must retain messages"
  );
  assert.deepEqual(persistedMessages.query.search.lexical_fields, messages.query.search.lexical_fields);
  assert.deepEqual(persistedMessages.query.search.semantic_fields, messages.query.search.semantic_fields);
  return reauthored;
}

async function enrollConfiguredDevice(
  driver: Driver,
  name: string,
  mutation: ManifestMutation | null = null
): Promise<EnrolledDevice> {
  const device = await driver.enroll(name);
  await configureMessagesManifest(driver, mutation);
  return device;
}

/**
 * Each enrollment here changes the stored manifest twice, and queues a repair for the connections that exist. A scenario
 * that looks at that queue starts with it done.
 */
async function finishQueuedRepairs(): Promise<void> {
  assert.equal((await runRecordDerivedRepairRound(systemScope("finish queued repairs in a test"))).failed, 0);
  for (let round = 0; round < 20 && (await countDirtySearchIndexScopes()) > 0; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each round takes up what the one before left.
    await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
  }
  assert.equal(await countDirtySearchIndexScopes(), 0, "the queued repairs must be done before the scenario");
}

interface ClientEventNotification extends Row {
  connectorInstanceId?: string;
  version: number;
}

function notificationVersions(notifications: ClientEventNotification[]): number[] {
  return notifications.map((change) => change.version);
}

function diagnosticFreshnessInputs(diagnostics: DiagnosticsSnapshot) {
  return {
    device: {
      last_error: diagnostics.device.last_error,
      last_heartbeat_at: diagnostics.device.last_heartbeat_at,
      stale: diagnostics.device.stale,
    },
    source: {
      last_error: diagnostics.source.last_error,
      last_heartbeat_at: diagnostics.source.last_heartbeat_at,
      last_heartbeat_status: diagnostics.source.last_heartbeat_status,
      local_collector_gaps: diagnostics.source.local_collector_gaps,
      outbox_diagnostics: diagnostics.source.outbox_diagnostics,
      outbox_state: diagnostics.source.outbox_state,
      records_pending: diagnostics.source.records_pending,
    },
  };
}

function assertStoredAcceptedResponse(outcome: Row, device: EnrolledDevice, request: DeviceBatch): void {
  assert.equal(outcome.http_status, 201);
  assert.ok(outcome.accepted_at);
  assert.deepEqual(outcome.response_json, {
    accepted_record_count: outcome.record_count,
    batch_id: request.batch_id,
    body_hash: request.body_hash,
    connector_instance_id: device.connector_instance_id,
    device_id: device.device_id,
    object: "device_ingest_batch_result",
    rejected_record_count: 0,
    source_instance_id: device.source_instance_id,
    status: "accepted",
  });
}

async function assertOutcomeIdentity(
  driver: Driver,
  device: EnrolledDevice,
  request: DeviceBatch,
  { status = "accepted" } = {}
): Promise<Row> {
  const outcome = mustExist(
    await driver.outcome(device, request.batch_id),
    "the batch reservation is directly persisted"
  );
  assert.equal(outcome.status, status);
  assert.equal(outcome.device_id, device.device_id);
  assert.equal(outcome.batch_id, request.batch_id);
  assert.equal(outcome.body_hash, request.body_hash);
  assert.equal(outcome.source_instance_id, device.source_instance_id);
  assert.equal(outcome.connector_instance_id, device.connector_instance_id);
  assert.equal(outcome.connector_id, "codex");
  assert.equal(outcome.batch_seq, request.batch_seq);
  assert.ok(outcome.manifest_fingerprint);
  assert.ok(outcome.semantic_capability_identity);
  assert.ok(outcome.created_at);
  assert.ok(
    Number(outcome.durable_prefix_count) >= 0 && Number(outcome.durable_prefix_count) <= Number(outcome.record_count)
  );
  if (status === "accepted") {
    assertStoredAcceptedResponse(outcome, device, request);
  }
  return outcome;
}

interface AssertAcceptedFinalStateArgs {
  batchId: string;
  changes: number;
  content: string;
  device: EnrolledDevice;
  key: string;
  notifications: ClientEventNotification[];
  request?: DeviceBatch;
  version: number;
}

async function assertAcceptedFinalState(
  driver: Driver,
  { device, request, batchId, key, content, version, changes, notifications }: AssertAcceptedFinalStateArgs
): Promise<void> {
  const outcome = mustExist(await driver.outcome(device, batchId), "the batch outcome must be persisted");
  assert.equal(outcome.status, "accepted");
  assert.equal(Number(outcome.durable_prefix_count), Number(outcome.record_count));
  if (request) {
    assertStoredAcceptedResponse(outcome, device, request);
  }
  if (request) {
    await assertOutcomeIdentity(driver, device, request);
  }

  const record = mustExist(
    await driver.record(device.connector_instance_id, key),
    "the accepted record must be persisted"
  );
  assert.equal(record.deleted, false);
  assert.equal(record.record_json.content, content);
  assert.equal(record.version, version);
  assert.equal(record.cursor_value, record.record_json.timestamp);
  assert.equal(record.primary_key_text, key);
  assert.equal(record.semantic_time, record.record_json.timestamp);
  assert.equal(await driver.changes(device.connector_instance_id, key), changes);
  assert.equal(await driver.versions(device.connector_instance_id), version);
  assert.deepEqual(await driver.lexical(device.connector_instance_id, key), [{ field: "content", text: content }]);
  assert.deepEqual(await driver.semantic(device.connector_instance_id, key), [
    { record_key: key, scope_key: JSON.stringify(["messages", "content"]) },
  ]);
  assert.deepEqual(
    notificationVersions(notifications),
    Array.from({ length: changes }, (_, index) => index + 1)
  );
  const derived = await driver.derivedState(device.connector_instance_id);
  assert.equal(derived.lexicalMeta.filter((row) => row.stream === "messages").length, 1);
  assert.equal(derived.semanticMeta.filter((row) => row.stream === "messages").length, 1);
  assert.equal(derived.semanticProgress.filter((row) => row.stream === "messages").length, 0);
}

async function runPhaseFaultMatrix(driver: Driver): Promise<void> {
  const phases: [string, "route" | "derived"][] = [
    ["after-reservation", "route"],
    ["after-durable-record", "route"],
    ["after-durable-phase", "route"],
    ["after-lexical-index", "derived"],
    ["after-semantic-index", "derived"],
    ["after-accepted-commit", "route"],
  ];

  await runSerial(phases, async ([phase, hookKind]) => {
    const device = await enrollConfiguredDevice(driver, `phase-${phase}`);
    await finishQueuedRepairs();
    const key = `key-${phase}`;
    const suffixKey = `${key}-suffix`;
    const records =
      phase === "after-durable-record"
        ? [
            deviceRecord(key, `content-${phase}`),
            deviceRecord(suffixKey, `content-${phase}-suffix`, { timestamp: "2026-07-16T12:00:01.000Z" }),
          ]
        : [deviceRecord(key, `content-${phase}`)];
    const request = batch(device, nextId("phase"), records);
    const notifications: ClientEventNotification[] = [];
    let fired = false;
    setClientEventEnqueueHook((changes: ClientEventNotification[]) => notifications.push(...changes));
    const throwOnce = (point: string) => {
      if (!fired && point === phase) {
        fired = true;
        throw new Error("deterministic test phase interruption");
      }
    };
    if (hookKind === "derived") {
      // Derived-index maintenance is fire-and-forget: a fault here can no
      // longer block the HTTP response or strand the reservation. The batch
      // is fully durable and accepted, and the fault instead leaves the
      // write-time dirty scope for reconcile — see
      // runDeviceAckWhileSemanticCapacityHeldOracle for the canonical shape
      // of this contract.
      __setRecordIndexFaultHookForTest(throwOnce);
      try {
        const accepted = await driver.ingest(device, request);
        assert.equal(accepted.status, 201, `${phase} must not block an already-durable batch's acceptance`);
      } finally {
        __setRecordIndexFaultHookForTest(null);
      }
      await within(waitForDeferredIndexWorkToDrain(), `${phase} deferred index work to finish`);

      const acceptedOutcome = mustExist(
        await driver.outcome(device, request.batch_id),
        "an accepted reservation outcome must exist"
      );
      assert.equal(acceptedOutcome.status, "accepted");
      assert.equal(Number(acceptedOutcome.durable_prefix_count), records.length);
      assert.equal(await driver.changes(device.connector_instance_id, key), 1);
      assert.deepEqual(notificationVersions(notifications), [1]);
      assert.equal(
        await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
        true,
        `${phase} leaves the dirty scope set instead of blocking acceptance`
      );

      for (let round = 0; round < 20; round += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded reconcile rounds intentionally observe prior state.
        const stillDirty = await isSearchIndexScopeDirty({
          connectorInstanceId: device.connector_instance_id,
          stream: "messages",
        });
        if (!stillDirty) {
          break;
        }
        await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
      }
      assert.equal(
        await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
        false,
        `${phase} eventually converges via the existing dirty-scope reconcile`
      );

      const replay = await driver.ingest(device, request);
      assert.equal(replay.status, 201);
      await assertAcceptedFinalState(driver, {
        batchId: request.batch_id,
        changes: 1,
        content: `content-${phase}`,
        device,
        key,
        notifications,
        request,
        version: 1,
      });
      return;
    }

    try {
      __setDeviceIngestPhaseFaultHookForTest(throwOnce);
      const interrupted = await driver.ingest(device, request);
      assert.equal(interrupted.status, 503, `${phase} must surface only retryable HTTP state`);
      assert.equal(errorCode(interrupted), "device_ingest_retryable");
    } finally {
      __setDeviceIngestPhaseFaultHookForTest(null);
    }

    const beforeSnapshot = await driver.snapshot({
      batchId: request.batch_id,
      device,
      keys: [key, suffixKey],
    });
    const beforeResume = mustExist(beforeSnapshot.outcome, "a reservation outcome must exist before resume");
    const committed = phase !== "after-reservation";
    let expectedPrefix: number;
    if (phase === "after-reservation") {
      expectedPrefix = 0;
    } else if (phase === "after-durable-record") {
      expectedPrefix = 1;
    } else {
      expectedPrefix = records.length;
    }
    const expectedStatus = phase === "after-accepted-commit" ? "accepted" : "processing";
    assert.equal(beforeResume.status, expectedStatus);
    if (beforeResume.status === "processing") {
      assert.equal(beforeResume.accepted_at, null);
      assert.equal(beforeResume.http_status, null);
      assert.equal(beforeResume.response_json, null);
    } else {
      assert.equal(beforeResume.http_status, 201);
      assert.ok(beforeResume.accepted_at);
      assert.ok(beforeResume.response_json);
    }
    assert.equal(Number(beforeResume.durable_prefix_count), expectedPrefix);
    assert.equal(await driver.changes(device.connector_instance_id, key), committed ? 1 : 0);
    assert.equal(
      mustExist(beforeSnapshot.histories[key], "history entry must exist for key").length,
      committed ? 1 : 0
    );
    assert.equal(beforeSnapshot.versionCounter, committed ? 1 : 0);
    assert.equal(
      await driver.changes(device.connector_instance_id, suffixKey),
      phase === "after-durable-record" ? 0 : 0,
      "the durable-record interruption cannot commit an unvisited suffix"
    );
    assert.deepEqual(notificationVersions(notifications), committed ? [1] : []);

    if (phase === "after-accepted-commit") {
      // The acknowledgement is already durable, but deferred indexing has not
      // been enqueued. A retry must replay that exact stored 201 without
      // crediting any immediate projection; reconcile is the only convergence
      // path exercised by this crash window.
      assertStoredAcceptedResponse(beforeResume, device, request);
      const replay = await driver.ingest(device, request);
      assert.equal(replay.status, 201);
      assert.deepEqual(replay.body, beforeResume.response_json, "the replay returns the exact stored 201 body");
      assert.equal(
        await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
        true,
        "accepted-before-deferred-work retains the dirty scope before projection"
      );
      assert.deepEqual(
        await driver.lexical(device.connector_instance_id, key),
        [],
        "immediate lexical projection must not be credited before reconcile"
      );
      assert.deepEqual(
        await driver.semantic(device.connector_instance_id, key),
        [],
        "immediate semantic projection must not be credited before reconcile"
      );

      const reconcile = await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
      assert.deepEqual(
        reconcile,
        { attempted: 1, failed: 0, incomplete: false, recontended: 0, succeeded: 1 },
        "the retained scope must converge through a successful reconcile, not a hidden failure"
      );
      assert.equal(
        await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
        false,
        "successful reconcile clears the accepted batch's dirty scope"
      );
      await assertAcceptedFinalState(driver, {
        batchId: request.batch_id,
        changes: 1,
        content: `content-${phase}`,
        device,
        key,
        notifications,
        request,
        version: 1,
      });
      return;
    }

    const resumed = await driver.ingest(device, request);
    assert.equal(resumed.status, 201);
    const replay = await driver.ingest(device, request);
    assert.equal(replay.status, 201);
    // Index maintenance for the resume-to-accept call above is fire-and-
    // forget: drain it before reading lexical/semantic content directly so
    // this assertion isolates the durable-repair claim from still-in-flight
    // background publish work.
    await within(waitForDeferredIndexWorkToDrain(), `${phase} resume deferred index work to finish`);
    if (phase === "after-durable-record") {
      const first = mustExist(await driver.record(device.connector_instance_id, key), "first record must exist");
      const second = mustExist(
        await driver.record(device.connector_instance_id, suffixKey),
        "second record must exist"
      );
      assert.deepEqual(
        {
          changes: await driver.versions(device.connector_instance_id),
          firstVersion: first.version,
          secondVersion: second.version,
        },
        { changes: 2, firstVersion: 1, secondVersion: 2 },
        "retry starts at the persisted prefix and only writes the suffix"
      );
      assert.deepEqual(notificationVersions(notifications), [1, 2]);
      assert.equal((await assertOutcomeIdentity(driver, device, request)).durable_prefix_count, 2);
      assert.deepEqual(await driver.lexical(device.connector_instance_id, suffixKey), [
        { field: "content", text: `content-${phase}-suffix` },
      ]);
      assert.deepEqual(await driver.semantic(device.connector_instance_id, suffixKey), [
        { record_key: suffixKey, scope_key: JSON.stringify(["messages", "content"]) },
      ]);
      return;
    }
    await assertAcceptedFinalState(driver, {
      batchId: request.batch_id,
      changes: 1,
      content: `content-${phase}`,
      device,
      key,
      notifications,
      request,
      version: 1,
    });
  });
  setClientEventEnqueueHook(null);
}

interface IdentityConflict {
  column?: "source_instance_id" | "connector_instance_id" | "connector_id" | "batch_seq";
  label: string;
  request?: DeviceBatch;
  value?: string | number;
}

async function runConcurrentIdentityOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "concurrent-identity");
  const key = "same-identity";
  const request = batch(device, nextId("concurrent"), [deviceRecord(key, "one logical execution")]);
  const notifications: ClientEventNotification[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => notifications.push(...changes));
  const enteredEmbedding = deferred<void>();
  const releaseEmbedding = deferred<void>();
  let heldEmbedding = false;
  driver.setEmbeddingHook(async () => {
    if (!heldEmbedding) {
      heldEmbedding = true;
      enteredEmbedding.resolve();
      await releaseEmbedding.promise;
    }
  });
  try {
    const firstPromise = driver.ingest(device, request);
    await within(enteredEmbedding.promise, "the first identical request to enter embedding");
    let secondSettled = false;
    const secondPromise = driver.ingest(device, request).then((value) => {
      secondSettled = true;
      return value;
    });
    await yieldImmediate();
    assert.equal(secondSettled, false, "the simultaneous replay must wait for the first real HTTP execution");
    releaseEmbedding.resolve();
    const [first, second] = await within(
      Promise.all([firstPromise, secondPromise]),
      "simultaneous identical HTTP requests"
    );
    assert.deepEqual([first.status, second.status].sort(), [201, 201]);
    assert.deepEqual(first.body, second.body, "both requests return the one stored accepted response");
    assert.equal(driver.embeddingCalls(), 1, "same identity performs one semantic execution");
    await within(waitForDeferredIndexWorkToDrain(), "simultaneous identity deferred index work to finish");
    await assertAcceptedFinalState(driver, {
      batchId: request.batch_id,
      changes: 1,
      content: "one logical execution",
      device,
      key,
      notifications,
      request,
      version: 1,
    });

    const differentRecords = [...request.records, deviceRecord("other-identity", "different verified body")];
    const directIdentityMutations: [
      "source_instance_id" | "connector_instance_id" | "connector_id" | "batch_seq",
      string | number,
    ][] = [
      ["source_instance_id", "other-authorized-source"],
      ["connector_instance_id", "other-authorized-instance"],
      ["connector_id", "other-canonical-connector"],
      ["batch_seq", request.batch_seq + 1],
    ];
    const conflicts: IdentityConflict[] = [
      { label: "body hash", request: { ...request, body_hash: bodyHash(differentRecords), records: differentRecords } },
      ...directIdentityMutations.map(([column, value]) => ({ column, label: column, value })),
    ];
    await runSerial(conflicts, async (conflict) => {
      if (conflict.column) {
        // Source/instance/canonical-id identity is resolved by authorized route
        // context and therefore cannot all be varied in a valid single-device
        // HTTP envelope. Mutate only this existing reservation through the
        // store fixture seam, then prove the shipped HTTP route takes conflict
        // precedence before any work. It is restored immediately afterwards.
        await driver.mutateOutcomeIdentity(device, request.batch_id, conflict.column, conflict.value);
      }
      // The mutation above deliberately changes only one reservation identity
      // member. From that exact setup state, the conflicting HTTP request must
      // be a zero-effect read: outcomes, derived state, and diagnostics are as
      // important here as record versions and notifications.
      const beforeConflict = await driver.snapshot({ batchId: request.batch_id, device, keys: [key] });
      const response = await driver.ingest(device, conflict.request ?? request);
      assert.equal(response.status, 409);
      assert.equal(errorCode(response), "device_batch_conflict");
      const afterConflict = await driver.snapshot({ batchId: request.batch_id, device, keys: [key] });
      assert.deepEqual(
        afterConflict,
        beforeConflict,
        `${conflict.label} conflict has no persistence or diagnostic effect`
      );
      assert.equal(await driver.changes(device.connector_instance_id, key), 1);
      assert.equal(await driver.versions(device.connector_instance_id), 1);
      assert.deepEqual(notificationVersions(notifications), [1]);
      if (conflict.column) {
        const canonicalIdentity: Record<
          "source_instance_id" | "connector_instance_id" | "connector_id" | "batch_seq",
          string | number
        > = {
          batch_seq: request.batch_seq,
          connector_id: "codex",
          connector_instance_id: device.connector_instance_id,
          source_instance_id: device.source_instance_id,
        };
        await driver.mutateOutcomeIdentity(
          device,
          request.batch_id,
          conflict.column,
          canonicalIdentity[conflict.column]
        );
      }
    });
  } finally {
    releaseEmbedding.resolve();
    driver.setEmbeddingHook(null);
    setClientEventEnqueueHook(null);
  }
}

interface DuplicateWriterCase {
  content: string | null;
  deleted: boolean;
  key: string;
  newerContent: string;
}

async function runDuplicateAndNewerWriterOracle(driver: Driver): Promise<void> {
  const cases: [string, DeviceRecord[], DuplicateWriterCase][] = [
    [
      "upsert-to-upsert",
      [
        deviceRecord("duplicate-upsert", "A"),
        deviceRecord("duplicate-upsert", "B", { timestamp: "2026-07-16T12:00:01.000Z" }),
      ],
      { content: "B", deleted: false, key: "duplicate-upsert", newerContent: "newer direct B" },
    ],
    [
      "upsert-to-delete",
      [
        deviceRecord("duplicate-delete", "A"),
        replacedBy("new-form", deviceRecord("duplicate-delete", "", { op: "delete", timestamp: "2026-07-16T12:00:01.000Z" })),
      ],
      { content: null, deleted: true, key: "duplicate-delete", newerContent: "newer direct revival" },
    ],
  ];
  await runSerial(cases, async ([label, records, expected]) => {
    const device = await enrollConfiguredDevice(driver, `duplicate-${label}`);
    const before = expected.deleted ? 1 : 0;
    if (before) {
      await ingestRecord(driver.target(device.connector_instance_id), directRecord("new-form", "new form"));
      await within(waitForDeferredIndexWorkToDrain(), "the new form is indexed");
    }
    const request = batch(device, nextId(`duplicate-${label}`), records);
    const notifications: ClientEventNotification[] = [];
    const failurePoints = ["after-lexical-index", "after-semantic-index"];
    let failures = 0;
    setClientEventEnqueueHook((changes: ClientEventNotification[]) => notifications.push(...changes));
    __setRecordIndexFaultHookForTest((point: string) => {
      if (point === failurePoints[failures]) {
        failures += 1;
        throw new Error(`repeated post-durable index interruption at ${point}`);
      }
    });
    // Derived-index maintenance is fire-and-forget: the injected fault can no
    // longer block acceptance. The batch durably writes and accepts on the
    // first call; the dirty scope is left set instead of a stranded
    // "processing" reservation.
    let accepted: JsonResponse;
    try {
      accepted = await driver.ingest(device, request);
      assert.equal(accepted.status, 201, "an already-durable batch accepts despite a derived-index fault");
      await within(waitForDeferredIndexWorkToDrain(), "deferred device index work to finish");
    } finally {
      __setRecordIndexFaultHookForTest(null);
    }
    const stored = mustExist(await driver.outcome(device, request.batch_id), "an accepted outcome must exist");
    assert.equal(stored.status, "accepted");
    assert.equal(stored.durable_prefix_count, 2);
    const beforeNewer = mustExist(
      await driver.record(device.connector_instance_id, expected.key),
      "the durable record must exist before the newer write"
    );
    assert.equal(beforeNewer.deleted, expected.deleted);
    assert.equal(beforeNewer.version, before + 2);
    assert.equal(await driver.changes(device.connector_instance_id, expected.key), 2);
    assert.deepEqual(notificationVersions(notifications), [before + 1, before + 2]);
    // Lexical and semantic publish inside ONE atomic version-gated
    // transaction per record (see harden-connector-instance-write-fence-
    // transaction-native): the injected fault fires during the UNLOCKED
    // compute phase, before that transaction ever opens, so neither index
    // family observes a partial write here — both are empty regardless of
    // `expected.deleted`. This replaces the pre-atomicity expectation that
    // lexical alone could land before a fault blocked semantic.
    if (!expected.deleted) {
      assert.equal(beforeNewer.record_json.content, expected.content);
    }
    assert.deepEqual(await driver.lexical(device.connector_instance_id, expected.key), []);
    assert.deepEqual(await driver.semantic(device.connector_instance_id, expected.key), []);
    assert.equal(
      await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
      true,
      "the faulted publish leaves the dirty scope set for reconcile"
    );

    // The batch is already accepted. A newer direct authoritative write now
    // wins before reconcile ever republishes this key; reconcile republishes
    // whatever is currently authoritative, so it can never resurrect the
    // stale A/B content or tombstone from the accepted batch.
    await ingestRecord(
      driver.target(device.connector_instance_id),
      directRecord(expected.key, expected.newerContent, { timestamp: "2026-07-16T12:00:02.000Z" })
    );
    assert.equal(
      mustExist(
        await driver.record(device.connector_instance_id, expected.key),
        "record must exist after the newer write"
      ).version,
      before + 3
    );
    for (let round = 0; round < 20; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: bounded reconcile rounds intentionally observe prior state.
      const stillDirty = await isSearchIndexScopeDirty({
        connectorInstanceId: device.connector_instance_id,
        stream: "messages",
      });
      if (!stillDirty) {
        break;
      }
      await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
    }
    assert.equal(
      await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
      false,
      "reconcile eventually clears the accepted batch's dirty scope"
    );
    const replay = await driver.ingest(device, request);
    assert.equal(replay.status, 201, "the accepted batch replays without reapplying the prefix");
    const final = mustExist(
      await driver.record(device.connector_instance_id, expected.key),
      "a final record must exist"
    );
    assert.deepEqual(
      {
        changes: await driver.changes(device.connector_instance_id, expected.key),
        content: final.record_json.content,
        deleted: final.deleted,
        version: final.version,
      },
      { changes: 3, content: expected.newerContent, deleted: false, version: before + 3 }
    );
    assert.deepEqual(
      notificationVersions(notifications),
      [before + 1, before + 2, before + 3],
      "the accepted batch's replay and reconcile emit no duplicate notification"
    );
    assert.deepEqual(await driver.lexical(device.connector_instance_id, expected.key), [
      { field: "content", text: expected.newerContent },
    ]);
    assert.deepEqual(await driver.semantic(device.connector_instance_id, expected.key), [
      { record_key: expected.key, scope_key: JSON.stringify(["messages", "content"]) },
    ]);
    assert.equal((await assertOutcomeIdentity(driver, device, request)).status, "accepted");
    setClientEventEnqueueHook(null);
  });
}

async function runRepairAndCanonicalOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "derived-repair");
  const request = batch(device, nextId("repair"), [deviceRecord("repair-key", "repair derived state")]);
  const notifications: ClientEventNotification[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => notifications.push(...changes));
  let failSemantic = true;
  __setRecordIndexFaultHookForTest((point: string) => {
    if (point === "after-lexical-index" && failSemantic) {
      failSemantic = false;
      throw new Error("a fire-and-forget derived phase must not block acceptance");
    }
  });
  // Derived-index maintenance is fire-and-forget: the injected fault durably
  // accepts the batch on the first call and leaves the dirty scope set,
  // instead of stranding the reservation "processing".
  try {
    assert.equal((await driver.ingest(device, request)).status, 201);
  } finally {
    __setRecordIndexFaultHookForTest(null);
  }
  await within(waitForDeferredIndexWorkToDrain(), "deferred device index work to finish");
  const acceptedOutcome = mustExist(await driver.outcome(device, request.batch_id), "accepted outcome must exist");
  assert.equal(acceptedOutcome.status, "accepted");
  assert.equal(acceptedOutcome.durable_prefix_count, 1);
  assert.equal(await driver.changes(device.connector_instance_id, "repair-key"), 1);
  assert.deepEqual(notificationVersions(notifications), [1]);
  assert.equal(
    await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
    true,
    "the faulted publish leaves the dirty scope set for reconcile"
  );

  // Reconcile's drift check is count-based (see backfillLexicalStream): it
  // proves the derived index is fully POPULATED for an accepted key, not
  // that its content matches byte-for-byte. Erasing the row entirely (a
  // genuine count gap) is what this reconcile mechanism is designed to heal
  // — the accepted-batch equivalent of the missing-semantic-row gap already
  // exercised above.
  await driver.eraseDerived(device.connector_instance_id, "repair-key");
  assert.deepEqual(await driver.lexical(device.connector_instance_id, "repair-key"), []);
  assert.deepEqual(await driver.semantic(device.connector_instance_id, "repair-key"), []);

  // Semantic capacity is unavailable while the scope is already dirty from
  // the fault above: the scope stays dirty (the crash-safe backstop) rather
  // than surfacing an HTTP error, matching the fire-and-forget contract.
  driver.disableSemanticBackend();
  assert.equal(
    await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
    true,
    "the scope stays dirty while semantic capacity is unavailable"
  );
  assert.equal(await driver.changes(device.connector_instance_id, "repair-key"), 1);
  assert.deepEqual(notificationVersions(notifications), [1]);
  driver.restoreSemanticBackend();
  for (let round = 0; round < 20; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: bounded reconcile rounds intentionally observe prior state.
    const stillDirty = await isSearchIndexScopeDirty({
      connectorInstanceId: device.connector_instance_id,
      stream: "messages",
    });
    if (!stillDirty) {
      break;
    }
    await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
  }
  assert.equal(
    await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
    false,
    "reconcile eventually clears the corrupted scope once semantic capacity returns"
  );
  assert.equal((await driver.ingest(device, request)).status, 201);
  await assertAcceptedFinalState(driver, {
    batchId: request.batch_id,
    changes: 1,
    content: "repair derived state",
    device,
    key: "repair-key",
    notifications,
    request,
    version: 1,
  });
  setClientEventEnqueueHook(null);

  const nestedDevice = await enrollConfiguredDevice(driver, "canonical-nested");
  const original = [
    deviceRecord("nested-prefix", "prefix", {
      nested: {
        a: [
          { a: 4, z: 3 },
          { c: 7, d: { a: 5, b: 6 } },
        ],
        z: { a: 1, b: 2 },
      },
    }),
    deviceRecord("nested-suffix", "suffix", {
      nested: { a: true, b: { x: 1, y: 2 } },
      timestamp: "2026-07-16T12:00:03.000Z",
    }),
  ];
  const reordered = [
    deviceRecord("nested-prefix", "prefix", {
      nested: {
        a: [
          { a: 4, z: 3 },
          { c: 7, d: { a: 5, b: 6 } },
        ],
        z: { a: 1, b: 2 },
      },
    }),
    deviceRecord("nested-suffix", "suffix", {
      nested: { a: true, b: { x: 1, y: 2 } },
      timestamp: "2026-07-16T12:00:03.000Z",
    }),
  ];
  const nestedBatch = batch(nestedDevice, nextId("canonical-nested"), original);
  assert.equal(bodyHash(original), bodyHash(reordered));
  __setDeviceIngestPhaseFaultHookForTest((point: string, inputIndex?: number) => {
    if (point === "after-durable-record" && inputIndex === 0) {
      throw new Error("partial prefix");
    }
  });
  try {
    assert.equal((await driver.ingest(nestedDevice, nestedBatch)).status, 503);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
  }
  const partial = mustExist(await driver.outcome(nestedDevice, nestedBatch.batch_id), "partial outcome must exist");
  assert.deepEqual(
    { acceptedAt: partial.accepted_at, prefix: partial.durable_prefix_count, status: partial.status },
    { acceptedAt: null, prefix: 1, status: "processing" }
  );
  const prefix = mustExist(
    await driver.record(nestedDevice.connector_instance_id, "nested-prefix"),
    "the nested prefix record must exist"
  );
  const originalFirst = mustExist(original[0], "the original batch must carry its first record");
  assert.deepEqual(prefix.record_json, canonical(originalFirst.data));
  if (driver.kind === "sqlite") {
    assert.equal(
      prefix.record_json_raw,
      JSON.stringify(canonical(originalFirst.data)),
      "SQLite stores canonical nested JSON bytes"
    );
  }
  const resumed = { ...nestedBatch, body_hash: bodyHash(reordered), records: reordered };
  assert.equal((await driver.ingest(nestedDevice, resumed)).status, 201);
  assert.equal((await driver.ingest(nestedDevice, nestedBatch)).status, 201);
  assert.equal(await driver.changes(nestedDevice.connector_instance_id, "nested-prefix"), 1);
  assert.equal(await driver.changes(nestedDevice.connector_instance_id, "nested-suffix"), 1);
  const canonicalPrefix = mustExist(
    await driver.record(nestedDevice.connector_instance_id, "nested-prefix"),
    "the canonical prefix record must exist"
  );
  const reorderedFirst = mustExist(reordered[0], "the reordered batch must carry its first record");
  assert.deepEqual(
    canonicalPrefix.record_json,
    canonical(reorderedFirst.data),
    "PostgreSQL JSONB and SQLite JSON agree structurally"
  );
  if (driver.kind === "sqlite") {
    assert.equal(canonicalPrefix.record_json_raw, JSON.stringify(canonical(reorderedFirst.data)));
  }
}

async function runStrandedDiagnosticsOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "stranded-diagnostics");
  const request = batch(device, nextId("stranded"), [deviceRecord("stranded-key", "not yet accepted")]);
  const initialDiagnostics = await driver.diagnosticsSnapshot(device, device.source_instance_id);
  assert.deepEqual(
    {
      accepted: initialDiagnostics.source.accepted_record_count,
      deviceLastIngestAt: initialDiagnostics.device.last_ingest_at,
      rejected: initialDiagnostics.source.rejected_record_count,
      sourceLastIngestAt: initialDiagnostics.source.last_ingest_at,
    },
    { accepted: 0, deviceLastIngestAt: null, rejected: 0, sourceLastIngestAt: null }
  );
  __setDeviceIngestPhaseFaultHookForTest((point: string, inputIndex?: number) => {
    if (point === "after-durable-record" && inputIndex === 0) {
      throw new Error("strand after durable prefix");
    }
  });
  try {
    assert.equal((await driver.ingest(device, request)).status, 503);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
  }
  const processing = mustExist(await driver.outcome(device, request.batch_id), "processing outcome must exist");
  assert.deepEqual(
    { acceptedAt: processing.accepted_at, prefix: Number(processing.durable_prefix_count), status: processing.status },
    { acceptedAt: null, prefix: 1, status: "processing" }
  );
  assert.equal(
    mustExist(await driver.record(device.connector_instance_id, "stranded-key"), "stranded record must exist").version,
    1
  );
  assert.equal(await driver.changes(device.connector_instance_id, "stranded-key"), 1);
  const strandedDiagnostics = await driver.diagnosticsSnapshot(device, device.source_instance_id);
  assert.deepEqual(
    {
      accepted: strandedDiagnostics.source.accepted_record_count,
      deviceLastIngestAt: strandedDiagnostics.device.last_ingest_at,
      rejected: strandedDiagnostics.source.rejected_record_count,
      sourceLastIngestAt: strandedDiagnostics.source.last_ingest_at,
    },
    { accepted: 0, deviceLastIngestAt: null, rejected: 0, sourceLastIngestAt: null },
    "a durable processing prefix is neither an accepted nor rejected diagnostic outcome"
  );
  assert.deepEqual(
    diagnosticFreshnessInputs(strandedDiagnostics),
    diagnosticFreshnessInputs(initialDiagnostics),
    "a processing prefix cannot advance any exposed freshness input"
  );
  const processingOutcomes = await driver.outcomes(device);
  assert.deepEqual(
    processingOutcomes.map((outcome) => ({
      acceptedAt: outcome.accepted_at,
      batchId: outcome.batch_id,
      status: outcome.status,
    })),
    [{ acceptedAt: null, batchId: request.batch_id, status: "processing" }]
  );
  assert.deepEqual(
    processingOutcomes.filter((outcome) => ["accepted", "rejected"].includes(outcome.status as string)),
    [],
    "a processing reservation must not have terminal diagnostic membership"
  );

  // The assertions above only prove the shape of a raw row read directly
  // against `device_ingest_batch_outcomes`; they never drive the production
  // ordinary-terminal-list seam a real caller actually uses
  // (`GET /_ref/device-exporters/diagnostics` -> `buildDeviceExporterDiagnostics`
  // -> `store.listBatchOutcomes` -> `aggregateOutcomeStats`, which is an
  // unfiltered list that filters to `status === 'accepted' | 'rejected'` only
  // inside the route's in-memory reducer). Nor is the zero-count assertion
  // above (`strandedDiagnostics.source.accepted_record_count === 0`) sensitive
  // to a broken filter: a stranded `processing` row's `response_json` is null,
  // so it contributes 0 to `accepted_record_count` whether or not the status
  // check is correct. Accept a second, independent batch on the same source
  // while the first stays stranded in `processing`, then re-read diagnostics
  // through the real HTTP route: a filter regression that lets a `processing`
  // row leak into the terminal aggregate (e.g. `status !== 'rejected'` instead
  // of `status === 'accepted'`) would corrupt this non-zero count, so this is
  // a non-vacuous proof that the production seam discriminates correctly.
  const coexisting = batch(device, nextId("stranded-coexisting"), [
    deviceRecord("coexisting-key", "accepted while sibling is stranded"),
  ]);
  assert.equal((await driver.ingest(device, coexisting)).status, 201);
  const coexistingOutcome = mustExist(
    await driver.outcome(device, coexisting.batch_id),
    "coexisting outcome must exist"
  );
  const coexistingAcceptedAt = coexistingOutcome.accepted_at;
  assert.ok(coexistingAcceptedAt);
  const mixedDiagnostics = await driver.diagnosticsSnapshot(device, device.source_instance_id);
  assert.deepEqual(
    {
      accepted: mixedDiagnostics.source.accepted_record_count,
      rejected: mixedDiagnostics.source.rejected_record_count,
      sourceLastIngestAt: mixedDiagnostics.source.last_ingest_at,
    },
    { accepted: 1, rejected: 0, sourceLastIngestAt: coexistingAcceptedAt },
    "the production diagnostics route attributes the accepted sibling batch and nothing from the still-stranded processing batch"
  );
  const mixedOutcomes = await driver.outcomes(device);
  assert.deepEqual(
    mixedOutcomes
      .map((outcome) => ({ batchId: outcome.batch_id as string, status: outcome.status }))
      .sort((a, b) => a.batchId.localeCompare(b.batchId)),
    [
      { batchId: coexisting.batch_id, status: "accepted" },
      { batchId: request.batch_id, status: "processing" },
    ].sort((a, b) => a.batchId.localeCompare(b.batchId)),
    "the stranded batch remains processing while its sibling reaches a terminal status"
  );

  assert.equal((await driver.ingest(device, request)).status, 201);
  const acceptedOutcome = mustExist(await driver.outcome(device, request.batch_id), "accepted outcome must exist");
  const acceptedAt = acceptedOutcome.accepted_at;
  assert.ok(acceptedAt);
  const acceptedDiagnostics = await driver.diagnosticsSnapshot(device, device.source_instance_id);
  assert.deepEqual(
    {
      accepted: acceptedDiagnostics.source.accepted_record_count,
      deviceLastIngestAt: acceptedDiagnostics.device.last_ingest_at,
      rejected: acceptedDiagnostics.source.rejected_record_count,
      sourceLastIngestAt: acceptedDiagnostics.source.last_ingest_at,
    },
    // Two batches are now terminal (`coexisting` accepted earlier, `request`
    // accepted here); the count includes both and freshness tracks whichever
    // accepted_at is later, proving the production seam aggregates across
    // multiple terminal rows rather than merely tolerating a single one.
    { accepted: 2, deviceLastIngestAt: acceptedAt, rejected: 0, sourceLastIngestAt: acceptedAt },
    "diagnostics derive acceptance exactly from the persisted terminal timestamp"
  );
  assert.deepEqual(
    diagnosticFreshnessInputs(acceptedDiagnostics),
    diagnosticFreshnessInputs(initialDiagnostics),
    "acceptance changes ingest recency, not heartbeat/outbox/coverage freshness inputs"
  );
  assert.deepEqual(
    (await driver.outcomes(device))
      .map((outcome) => ({
        acceptedAt: outcome.accepted_at,
        batchId: outcome.batch_id as string,
        status: outcome.status,
      }))
      .sort((a, b) => a.batchId.localeCompare(b.batchId)),
    [
      { acceptedAt: coexistingAcceptedAt, batchId: coexisting.batch_id, status: "accepted" },
      { acceptedAt, batchId: request.batch_id, status: "accepted" },
    ].sort((a, b) => a.batchId.localeCompare(b.batchId))
  );
  // Index maintenance for the resume-to-accept call above is fire-and-forget:
  // drain it before snapshotting so this comparison isolates the replay's
  // effect from still-in-flight background publish work racing these reads.
  await within(waitForDeferredIndexWorkToDrain(), "resume-to-accept deferred index work to finish");
  const beforeReplay = await driver.snapshot({ batchId: request.batch_id, device, keys: ["stranded-key"] });
  assert.equal((await driver.ingest(device, request)).status, 201);
  const afterReplay = await driver.snapshot({ batchId: request.batch_id, device, keys: ["stranded-key"] });
  assert.deepEqual(afterReplay, beforeReplay, "accepted replay cannot change diagnostics or persisted state");
}

/** M2 re-declares which field is the event date; a record's stored date follows the declared role. */
function moveEventTimeRole(properties: Record<string, unknown>, from: string, to: string): void {
  const rest = { ...(properties[from] as Record<string, unknown>) };
  Reflect.deleteProperty(rest, "x_pdpp_role");
  properties[from] = rest;
  properties[to] = { ...(properties[to] as Record<string, unknown>), x_pdpp_role: "event-time" };
}

async function generationManifests(
  driver: Driver
): Promise<{ m1: ConnectorManifestMutable; m2: ConnectorManifestMutable }> {
  const m1 = await configureMessagesManifest(driver, (messages, manifest) => {
    Reflect.deleteProperty(manifest, "storage_binding");
    messages.primary_key = ["id"];
    messages.cursor_field = "timestamp";
    messages.consent_time_field = "timestamp";
    messages.schema.properties.updated_at = { format: "date-time", type: "string" };
    messages.query.search.lexical_fields = ["content"];
    messages.query.search.semantic_fields = ["content"];
  });
  const m2 = structuredClone(m1);
  const stream = mustExist(
    m2.streams.find((entry) => entry.name === "messages"),
    "M2 clone must retain messages"
  );
  stream.primary_key = ["session_id"];
  stream.cursor_field = "updated_at";
  stream.consent_time_field = "updated_at";
  moveEventTimeRole(stream.schema.properties, "timestamp", "updated_at");
  stream.query.search.lexical_fields = ["role"];
  stream.query.search.semantic_fields = ["role"];
  return { m1, m2: withReauthoredFixtureDeclaration(m2) };
}

function generationRecord(
  key: string,
  content: string,
  timestamp = "2026-07-16T12:00:00.000Z",
  sessionId = key
): DeviceRecord {
  return deviceRecord(key, content, {
    fields: {
      // Keep the key valid under both M1 and M2 so a retry can refresh only
      // frozen manifest facts rather than allocating a replacement record.
      session_id: sessionId,
      updated_at: "2026-07-16T14:00:00.000Z",
    },
    timestamp,
  });
}

interface AssertM2GenerationFinalArgs {
  device: EnrolledDevice;
  expectedChanges?: number;
  expectedPrimary?: string;
  key: string;
  m1Fingerprint?: unknown;
  notifications: ClientEventNotification[];
  notificationVersionsExpected?: number[];
  request: DeviceBatch;
}

async function assertM2GenerationFinal(
  driver: Driver,
  {
    device,
    request,
    key,
    notifications,
    expectedChanges = 1,
    expectedPrimary = key,
    notificationVersionsExpected = Array.from({ length: expectedChanges }, (_, index) => index + 1),
    m1Fingerprint = null,
  }: AssertM2GenerationFinalArgs
): Promise<void> {
  // An upload is answered before its search entries are written.
  await within(waitForDeferredIndexWorkToDrain(), "deferred device index work to finish");
  const outcome = await assertOutcomeIdentity(driver, device, request);
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.http_status, 201);
  assert.ok(outcome.accepted_at);
  assert.equal(outcome.durable_prefix_count, outcome.record_count);
  if (m1Fingerprint) {
    assert.notEqual(outcome.manifest_fingerprint, m1Fingerprint, "accepted retry records the M2 generation");
  }
  const row = mustExist(await driver.record(device.connector_instance_id, key), "M2 record must exist");
  assert.deepEqual(
    {
      changes: await driver.changes(device.connector_instance_id, key),
      cursor: row.cursor_value,
      primary: row.primary_key_text,
      semanticTime: row.semantic_time,
      version: row.version,
    },
    {
      changes: expectedChanges,
      cursor: "2026-07-16T14:00:00.000Z",
      primary: expectedPrimary,
      semanticTime: "2026-07-16T14:00:00.000Z",
      version: expectedChanges,
    }
  );
  assert.deepEqual(await driver.lexical(device.connector_instance_id, key), [{ field: "role", text: "user" }]);
  assert.deepEqual(await driver.semantic(device.connector_instance_id, key), [
    { record_key: key, scope_key: JSON.stringify(["messages", "role"]) },
  ]);
  assert.deepEqual(notificationVersions(notifications), notificationVersionsExpected);
  const derived = await driver.derivedState(device.connector_instance_id);
  assert.equal(derived.lexicalMeta.filter((entry) => entry.stream === "messages").length, 1);
  assert.equal(derived.semanticMeta.filter((entry) => entry.stream === "messages").length, 1);
  assert.equal(derived.semanticProgress.filter((entry) => entry.stream === "messages").length, 0);
}

async function assertPostgresRegistrationStreamIsolation(driver: Driver): Promise<void> {
  if (driver.kind !== "postgres") {
    return;
  }

  const device = await driver.enroll("registration-stream-isolation");
  const { m2 } = await generationManifests(driver);
  const key = "same-key-in-two-streams";
  await ingestRecord(driver.target(device.connector_instance_id), {
    data: {
      id: key,
      last_event_at: "2026-07-16T12:01:00.000Z",
      started_at: "2026-07-16T12:02:00.000Z",
    },
    emitted_at: "2026-07-16T12:00:00.000Z",
    key,
    op: "upsert",
    stream: "sessions",
  });
  await ingestRecord(
    driver.target(device.connector_instance_id),
    directRecord(key, "message remains independent", {
      fields: {
        session_id: "message-primary-key",
        updated_at: "2026-07-16T12:04:00.000Z",
      },
    })
  );

  // This is the public registration path. M2 changes the messages sort facts
  // while sessions keeps its declared facts. The two rows intentionally share
  // record_key, which proves repair writes must retain stream in their identity.
  await driver.registerManifest(m2);
  const session = mustExist(
    await driver.record(device.connector_instance_id, key, "sessions"),
    "sessions record must exist"
  );
  const message = mustExist(
    await driver.record(device.connector_instance_id, key, "messages"),
    "messages record must exist"
  );
  assert.deepEqual(
    {
      cursor: session.cursor_value,
      primaryKey: session.primary_key_text,
      semanticTime: session.semantic_time,
    },
    {
      cursor: "2026-07-16T12:01:00.000Z",
      primaryKey: key,
      semanticTime: "2026-07-16T12:02:00.000Z",
    },
    "messages registration repair cannot overwrite sessions sort facts with the same record key"
  );
  assert.deepEqual(
    {
      cursor: message.cursor_value,
      primaryKey: message.primary_key_text,
      semanticTime: message.semantic_time,
    },
    {
      cursor: "2026-07-16T12:04:00.000Z",
      primaryKey: "message-primary-key",
      semanticTime: "2026-07-16T12:04:00.000Z",
    }
  );
}

async function runManifestRegistrationOracle(driver: Driver): Promise<void> {
  // M1 gets a durable prefix, then M2 performs its complete shipped
  // registration/backfill before the old reservation retries.
  const afterDevice = await driver.enroll("manifest-registration-last");
  const { m1, m2 } = await generationManifests(driver);
  const afterRequest = batch(afterDevice, nextId("manifest-registration-last"), [
    generationRecord("manifest-last", "after device"),
  ]);
  const afterNotifications: ClientEventNotification[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => afterNotifications.push(...changes));
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    if (point === "after-durable-phase") {
      throw new Error("hold M1 after durable phase");
    }
  });
  try {
    assert.equal((await driver.ingest(afterDevice, afterRequest)).status, 503);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
  }
  const m1Outcome = await assertOutcomeIdentity(driver, afterDevice, afterRequest, { status: "processing" });
  assert.equal(m1Outcome.durable_prefix_count, 1);
  await driver.registerManifest(m2);
  assert.equal((await driver.ingest(afterDevice, afterRequest)).status, 201);
  await assertM2GenerationFinal(driver, {
    device: afterDevice,
    key: "manifest-last",
    m1Fingerprint: m1Outcome.manifest_fingerprint,
    notifications: afterNotifications,
    request: afterRequest,
  });
  setClientEventEnqueueHook(null);

  // The inverse ordering queues complete M2 registration/backfill before the
  // M1-origin request can enter the same instance fence.
  const beforeDevice = await driver.enroll("manifest-registration-first");
  await driver.registerManifest(m1);
  await ingestRecord(driver.target(beforeDevice.connector_instance_id), {
    data: {
      id: "registration-order-seed",
      last_event_at: "2026-07-16T11:00:00.000Z",
      started_at: "2026-07-16T10:00:00.000Z",
    },
    emitted_at: "2026-07-16T11:00:00.000Z",
    key: "registration-order-seed",
    op: "upsert",
    stream: "sessions",
  });
  const m2BackfillAtTarget = deferred<void>();
  const releaseM2Backfill = deferred<void>();
  const pauseM2AtTarget = async (point: string, context: Record<string, unknown>) => {
    if (point === "inside-instance-fence" && context.connectorInstanceId === beforeDevice.connector_instance_id) {
      m2BackfillAtTarget.resolve();
      await releaseM2Backfill.promise;
    }
  };
  if (driver.kind === "postgres") {
    __setPostgresRecordSortBackfillPhaseHookForTest(pauseM2AtTarget);
  } else {
    __setSqliteRecordSortBackfillPhaseHookForTest(pauseM2AtTarget);
  }
  let inverseRegistration: Promise<void> | undefined;
  try {
    inverseRegistration = driver.registerManifest(m2);
    await within(m2BackfillAtTarget.promise, "M2 sort backfill to own the target instance");
    // Registration owns the same-instance fence before the device request is
    // issued, so this is a deterministic registration-first order.
    const beforeRequest = batch(beforeDevice, nextId("manifest-registration-first"), [
      generationRecord("manifest-first", "before device"),
    ]);
    const beforeNotifications: ClientEventNotification[] = [];
    setClientEventEnqueueHook((changes: ClientEventNotification[]) => beforeNotifications.push(...changes));
    const devicePromise = driver.ingest(beforeDevice, beforeRequest);
    releaseM2Backfill.resolve();
    await within(inverseRegistration, "registration-first M2 backfills");
    assert.equal((await within(devicePromise, "device ingest queued behind M2 registration")).status, 201);
    await assertM2GenerationFinal(driver, {
      device: beforeDevice,
      key: "manifest-first",
      notifications: beforeNotifications,
      request: beforeRequest,
    });
    setClientEventEnqueueHook(null);
  } finally {
    releaseM2Backfill.resolve();
    __setLexicalBackfillPhaseHookForTest(null);
    __setSqliteRecordSortBackfillPhaseHookForTest(null);
    __setPostgresRecordSortBackfillPhaseHookForTest(null);
    await Promise.allSettled([inverseRegistration].filter(Boolean));
  }

  // Once M1 is terminal, M2's actual registration/backfill is explicitly the
  // final writer: it must refresh durable sort facts as well as both indexes.
  const terminalDevice = await driver.enroll("manifest-terminal-before-m2");
  await driver.registerManifest(m1);
  const terminalRequest = batch(terminalDevice, nextId("manifest-terminal-before-m2"), [
    generationRecord(
      "manifest-terminal",
      "accepted under M1",
      "2026-07-16T12:00:00.000Z",
      "manifest-terminal-m2-primary"
    ),
  ]);
  const terminalNotifications: ClientEventNotification[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => terminalNotifications.push(...changes));
  assert.equal((await driver.ingest(terminalDevice, terminalRequest)).status, 201);
  await driver.registerManifest(m2);
  await assertM2GenerationFinal(driver, {
    device: terminalDevice,
    expectedPrimary: "manifest-terminal-m2-primary",
    key: "manifest-terminal",
    notifications: terminalNotifications,
    request: terminalRequest,
  });
  setClientEventEnqueueHook(null);

  // This is the literal mid-prefix drift case: M2 is persisted after record
  // zero and before record one. Registration is paused only after persistence
  // so the held M1 attempt is refused at its next save;
  // its real backfills then finish before the no-prefix-replay retry.
  const midDevice = await driver.enroll("manifest-mid-prefix");
  await driver.registerManifest(m1);
  const midRequest = batch(midDevice, nextId("manifest-mid-prefix"), [
    generationRecord("manifest-mid-prefix", "first durable"),
    generationRecord("manifest-mid-suffix", "second durable", "2026-07-16T12:00:01.000Z"),
  ]);
  const midPersisted = deferred<void>();
  const releaseMidBackfill = deferred<void>();
  let midRegistration: Promise<void> | undefined;
  let registered = false;
  const midNotifications: ClientEventNotification[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => midNotifications.push(...changes));
  __setRegisterConnectorPhaseHookForTest(async (point: string) => {
    if (point === "after-manifest-persisted") {
      midPersisted.resolve();
      await releaseMidBackfill.promise;
    }
  });
  __setDeviceIngestPhaseFaultHookForTest(async (point: string, inputIndex?: number) => {
    if (point === "after-durable-record" && inputIndex === 0 && !registered) {
      registered = true;
      midRegistration = driver.registerManifest(m2);
      await within(midPersisted.promise, "mid-prefix M2 manifest persistence");
    }
  });
  try {
    assert.equal((await driver.ingest(midDevice, midRequest)).status, 503, "M1 cannot accept after M2 persists");
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
    releaseMidBackfill.resolve();
    await within(Promise.allSettled([midRegistration].filter(Boolean)), "mid-prefix M2 backfills");
    __setRegisterConnectorPhaseHookForTest(null);
  }
  const midOutcome = mustExist(await driver.outcome(midDevice, midRequest.batch_id), "mid outcome must exist");
  assert.deepEqual(
    { acceptedAt: midOutcome.accepted_at, prefix: midOutcome.durable_prefix_count, status: midOutcome.status },
    { acceptedAt: null, prefix: 1, status: "processing" }
  );
  assert.equal(await driver.changes(midDevice.connector_instance_id, "manifest-mid-prefix"), 1);
  assert.equal(await driver.changes(midDevice.connector_instance_id, "manifest-mid-suffix"), 0, "nothing more is saved under M1");
  assert.deepEqual(notificationVersions(midNotifications), [1]);
  assert.deepEqual(
    await driver.lexical(midDevice.connector_instance_id, "manifest-mid-prefix"),
    [{ field: "role", text: "user" }],
    "the registration of M2 makes the saved record searchable, also if the device never sends the rest"
  );
  assert.equal((await driver.ingest(midDevice, midRequest)).status, 201);
  await assertM2GenerationFinal(driver, {
    device: midDevice,
    key: "manifest-mid-prefix",
    m1Fingerprint: midOutcome.manifest_fingerprint,
    notifications: midNotifications,
    notificationVersionsExpected: [1, 2],
    request: midRequest,
  });
  const midSuffix = mustExist(
    await driver.record(midDevice.connector_instance_id, "manifest-mid-suffix"),
    "mid suffix record must exist"
  );
  assert.deepEqual(
    {
      cursor: midSuffix.cursor_value,
      primary: midSuffix.primary_key_text,
      semanticTime: midSuffix.semantic_time,
      version: midSuffix.version,
    },
    {
      cursor: "2026-07-16T14:00:00.000Z",
      primary: "manifest-mid-suffix",
      semanticTime: "2026-07-16T14:00:00.000Z",
      version: 2,
    }
  );
  assert.deepEqual(await driver.lexical(midDevice.connector_instance_id, "manifest-mid-suffix"), [
    { field: "role", text: "user" },
  ]);
  assert.deepEqual(await driver.semantic(midDevice.connector_instance_id, "manifest-mid-suffix"), [
    { record_key: "manifest-mid-suffix", scope_key: JSON.stringify(["messages", "role"]) },
  ]);
  assert.deepEqual(notificationVersions(midNotifications), [1, 2]);
  setClientEventEnqueueHook(null);

  await assertPostgresRegistrationStreamIsolation(driver);
}

function collisionHistory(...deletedByVersion: boolean[]) {
  return deletedByVersion.map((deleted, index) => ({ deleted, version: index + 1 }));
}

interface ActiveCollisionArgs {
  content: string;
  history: Array<{ version: number; deleted: boolean }>;
  notifications: number[];
  outcomeStatus: string | null;
  version: number;
}

function activeCollisionExpected({ content, version, history, notifications, outcomeStatus }: ActiveCollisionArgs) {
  return {
    derived: { lexicalMeta: 1, semanticMeta: 1, semanticProgress: 0 },
    history,
    lexical: [{ field: "content", text: content }],
    notifications,
    outcomeStatus,
    record: {
      content,
      cursor: "2026-07-16T12:00:00.000Z",
      deleted: false,
      primary: "collision",
      semanticTime: "2026-07-16T12:00:00.000Z",
      version,
    },
    semantic: [
      {
        embedding: normalizedVector(vectorForText(content)),
        record_key: "collision",
        scope_key: JSON.stringify(["messages", "content"]),
      },
    ],
    versionCounter: version,
  };
}

interface DeletedCollisionArgs {
  history: Array<{ version: number; deleted: boolean }>;
  notifications: number[];
  outcomeStatus: string | null;
  version: number;
}

function deletedCollisionExpected({ version, history, notifications, outcomeStatus }: DeletedCollisionArgs) {
  return {
    derived: { lexicalMeta: 1, semanticMeta: 1, semanticProgress: 0 },
    history,
    lexical: [],
    notifications,
    outcomeStatus,
    record: { deleted: true, version },
    semantic: [],
    versionCounter: version,
  };
}

interface AbsentCollisionArgs {
  notifications: number[];
  outcomeStatus: string | null;
}

function absentCollisionExpected({ notifications, outcomeStatus }: AbsentCollisionArgs) {
  return {
    derived: { lexicalMeta: 0, semanticMeta: 0, semanticProgress: 0 },
    history: [],
    lexical: [],
    notifications,
    outcomeStatus,
    record: null,
    semantic: [],
    versionCounter: 0,
  };
}

async function collisionSnapshot(
  driver: Driver,
  device: EnrolledDevice,
  request: DeviceBatch,
  notifications: ClientEventNotification[]
) {
  const row = await driver.record(device.connector_instance_id, "collision");
  const derived = await driver.derivedState(device.connector_instance_id);
  const outcome = await driver.outcome(device, request.batch_id);
  let record: Record<string, unknown> | null;
  if (row === null) {
    record = null;
  } else if (row.deleted) {
    record = { deleted: true, version: row.version };
  } else {
    record = {
      content: row.record_json.content,
      cursor: row.cursor_value,
      deleted: false,
      primary: row.primary_key_text,
      semanticTime: row.semantic_time,
      version: row.version,
    };
  }
  return {
    derived: {
      lexicalMeta: derived.lexicalMeta.filter((entry) => entry.stream === "messages").length,
      semanticMeta: derived.semanticMeta.filter((entry) => entry.stream === "messages").length,
      semanticProgress: derived.semanticProgress.filter((entry) => entry.stream === "messages").length,
    },
    history: await driver.history(device.connector_instance_id, "collision"),
    lexical: await driver.lexical(device.connector_instance_id, "collision"),
    notifications: notificationVersions(
      notifications.filter((change) => change.connectorInstanceId === device.connector_instance_id)
    ),
    outcomeStatus: outcome?.status ?? null,
    record,
    semantic: await driver.semanticWithEmbedding(device.connector_instance_id, "collision"),
    versionCounter: await driver.versions(device.connector_instance_id),
  };
}

function firstCollisionExpected(writerName: string, order: string) {
  if (order === "device-first") {
    return activeCollisionExpected({
      content: "device final",
      history: collisionHistory(false, false),
      notifications: [2],
      outcomeStatus: "accepted",
      version: 2,
    });
  }
  // order === "direct-first": the device batch is the SECOND writer, still
  // queued behind the direct writer's per-record connector-instance fence —
  // but its reservation row (`device_ingest_batch_outcomes`) is no longer
  // gated by that same fence (see `withDeviceIngestBatchAttempt`'s header in
  // ref-device-exporters.ts): reservation bookkeeping is self-serialized on
  // BATCH identity, not connector-instance identity, so it can and does run
  // concurrently with an in-flight direct writer on the same instance. The
  // reservation touches no shared record state, so "processing" is visible
  // here even though no record mutation has happened yet — this is the
  // correct, intended effect of no longer holding a batch-duration
  // connector-instance-wide fence (see
  // harden-connector-instance-write-fence-transaction-native).
  if (writerName === "direct-upsert") {
    return activeCollisionExpected({
      content: "direct final",
      history: collisionHistory(false, false),
      notifications: [2],
      outcomeStatus: "processing",
      version: 2,
    });
  }
  if (writerName === "direct-delete") {
    return deletedCollisionExpected({
      history: collisionHistory(false, true),
      notifications: [],
      outcomeStatus: "processing",
      version: 2,
    });
  }
  if (writerName === "stream-delete") {
    return absentCollisionExpected({ notifications: [], outcomeStatus: "processing" });
  }
  return activeCollisionExpected({
    content: "initial state",
    history: collisionHistory(false),
    notifications: [],
    outcomeStatus: "processing",
    version: 1,
  });
}

function finalCollisionExpected(writerName: string, order: string) {
  if (order === "direct-first") {
    if (writerName === "stream-delete") {
      return activeCollisionExpected({
        content: "device final",
        history: collisionHistory(false),
        notifications: [1],
        outcomeStatus: "accepted",
        version: 1,
      });
    }
    if (writerName === "direct-delete") {
      // The owner deleted the record first, so the device's later copy of it is ignored: it does not come back.
      return deletedCollisionExpected({
        history: collisionHistory(false, true),
        notifications: [],
        outcomeStatus: "accepted",
        version: 2,
      });
    }
    const history = writerName === "direct-upsert" ? collisionHistory(false, false, false) : collisionHistory(false, false);
    const notifications = history.length === 3 ? [2, 3] : [2];
    return activeCollisionExpected({
      content: "device final",
      history,
      notifications,
      outcomeStatus: "accepted",
      version: history.length,
    });
  }
  if (writerName === "direct-upsert") {
    return activeCollisionExpected({
      content: "direct final",
      history: collisionHistory(false, false, false),
      notifications: [2, 3],
      outcomeStatus: "accepted",
      version: 3,
    });
  }
  if (writerName === "direct-delete") {
    return deletedCollisionExpected({
      history: collisionHistory(false, false, true),
      notifications: [2],
      outcomeStatus: "accepted",
      version: 3,
    });
  }
  if (writerName === "stream-delete") {
    return absentCollisionExpected({ notifications: [2], outcomeStatus: "accepted" });
  }
  return activeCollisionExpected({
    content: "device final",
    history: collisionHistory(false, false),
    notifications: [2],
    outcomeStatus: "accepted",
    version: 2,
  });
}

interface WriterCollisionTarget {
  connector_id: string;
  connector_instance_id: string;
}

interface WriterCollisionCase {
  apply: (target: WriterCollisionTarget, manifest: ConnectorManifestMutable) => Promise<unknown>;
  name: string;
}

async function runWriterCollisionOracle(driver: Driver): Promise<void> {
  // Lexical and semantic manifest backfills intentionally do not hold the
  // connector-instance admission fence across their scans. Their bounded
  // per-page write coordination is covered by the dedicated backfill tests;
  // this matrix covers writers that participate in admission ordering.
  const writers: WriterCollisionCase[] = [
    {
      apply: async (target) => await ingestRecord(target, directRecord("collision", "direct final")),
      name: "direct-upsert",
    },
    {
      apply: async (target) => await deleteRecord(target, "messages", "collision"),
      name: "direct-delete",
    },
    {
      apply: async (target) => await deleteAllRecords(target, "messages"),
      name: "stream-delete",
    },
  ];

  const work = writers.flatMap((writer) =>
    (["device-first", "direct-first"] as const).map((order) => [writer, order] as const)
  );
  await runSerial(work, async ([writer, order]) => {
    const device = await driver.enroll(`${writer.name}-${order}`);
    const sibling = await driver.enroll(`${writer.name}-${order}-sibling`);
    await configureMessagesManifest(driver);
    const manifest = (await driver.manifest()) as ConnectorManifestMutable;
    manifest.storage_binding = { connector_instance_id: device.connector_instance_id };
    const target = driver.target(device.connector_instance_id);
    await ingestRecord(target, directRecord("collision", "initial state"));
    const notifications: ClientEventNotification[] = [];
    setClientEventEnqueueHook((changes: ClientEventNotification[]) => notifications.push(...changes));
    const request = batch(device, nextId(`${writer.name}-${order}`), [deviceRecord("collision", "device final")]);
    const holderRelease = deferred<void>();
    const holderEntered = deferred<void>();
    const holder = withConnectorInstanceWrite(device.connector_instance_id, async () => {
      holderEntered.resolve();
      await holderRelease.promise;
    }, undefined, { purpose: "other" });
    await within(holderEntered.promise, `${writer.name} ordering holder`);

    const firstEnqueued = deferred<void>();
    const secondEnqueued = deferred<void>();
    const secondAcquired = deferred<void>();
    const releaseSecond = deferred<void>();
    let enqueued = 0;
    let acquired = 0;
    __setConnectorInstanceWritePhaseHookForTest(async (stage, context) => {
      if (context.connectorInstanceId !== device.connector_instance_id) {
        return;
      }
      if (stage === "before_key_acquire") {
        enqueued += 1;
        if (enqueued === 1) {
          firstEnqueued.resolve();
        }
        if (enqueued === 2) {
          secondEnqueued.resolve();
        }
        return;
      }
      acquired += 1;
      if (acquired === 2) {
        secondAcquired.resolve();
        await releaseSecond.promise;
      }
    });

    let firstPromise: Promise<unknown> | undefined;
    let secondPromise: Promise<unknown> | undefined;
    let deviceResult: JsonResponse | undefined;
    try {
      const deviceOperation = async () => {
        const result = await driver.ingest(device, request);
        deviceResult = result;
        return result;
      };
      const directOperation = async () => await writer.apply(target, manifest);
      firstPromise = order === "device-first" ? deviceOperation() : directOperation();
      await within(firstEnqueued.promise, `${writer.name} first writer enqueue`);
      secondPromise = order === "device-first" ? directOperation() : deviceOperation();
      await within(secondEnqueued.promise, `${writer.name} second writer enqueue`);

      const siblingRequest = batch(sibling, nextId("sibling-overlap"), [deviceRecord("sibling", "overlaps")]);
      assert.equal(
        (await driver.ingest(sibling, siblingRequest)).status,
        201,
        "different instances continue while both target writers are queued"
      );
      const siblingRow = mustExist(
        await driver.record(sibling.connector_instance_id, "sibling"),
        "sibling record must exist"
      );
      assert.equal(siblingRow.record_json.content, "overlaps");

      holderRelease.resolve();
      await within(
        Promise.all([holder, firstPromise, secondAcquired.promise]),
        `${writer.name} first writer completion and second-writer barrier`
      );
      await within(
        waitForDeferredIndexWorkToDrain(),
        `${writer.name} ${order} deferred index work draining after the first writer`
      );
      assert.deepEqual(
        await collisionSnapshot(driver, device, request, notifications),
        firstCollisionExpected(writer.name, order),
        `${writer.name} ${order} state at the first writer acknowledgement`
      );

      releaseSecond.resolve();
      await within(secondPromise, `${writer.name} second writer completion`);
      assert.equal(mustExist(deviceResult, "device result must exist").status, 201);
      await within(
        waitForDeferredIndexWorkToDrain(),
        `${writer.name} ${order} deferred index work draining after the second writer`
      );
      assert.deepEqual(
        await collisionSnapshot(driver, device, request, notifications),
        finalCollisionExpected(writer.name, order),
        `${writer.name} ${order} state at the second writer acknowledgement`
      );
    } finally {
      holderRelease.resolve();
      releaseSecond.resolve();
      __setConnectorInstanceWritePhaseHookForTest(null);
      await Promise.allSettled([holder, firstPromise, secondPromise].filter(Boolean));
    }
    const coordinator = connectorInstanceWriteCoordinatorStatsForTests();
    assert.deepEqual(
      {
        activeOwnerships: coordinator.activeOwnerships,
        activeWriters: coordinator.activeWriters,
        queuedWriters: coordinator.queuedWriters,
      },
      { activeOwnerships: 0, activeWriters: 0, queuedWriters: 0 }
    );
    setClientEventEnqueueHook(null);
  });
}

/**
 * Adversarial oracles for the version-gated derived-index publication CAS
 * (harden-connector-instance-write-fence-transaction-native's stale-overwrite
 * fix).
 *
 * Mechanism note (why these two shapes, not a generic "pause any writer"):
 * every per-record index-maintenance job for one connector instance —
 * whether from `ingestRecord`'s HTTP path or a device batch's final-plan
 * step — runs inside ONE per-instance FIFO tail chain
 * (`enqueueConnectorInstanceIndexWork`), which serializes compute+publish
 * end-to-end. Two jobs already enqueued into that lane therefore cannot have
 * their publishes overlap — the lane itself prevents that. The real,
 * reachable race has two distinct shapes instead:
 *
 * 1. `deleteRecord` (owner HTTP single-record delete) calls
 *    `maintainRecordIndexes` DIRECTLY and synchronously, bypassing the lane
 *    entirely (matching its pre-existing, un-laned behavior). This can run
 *    concurrently with an in-flight LANED publish for the same key.
 * 2. A device batch's derived-index step enqueues onto the lane only AFTER
 *    `finalDeviceRecordPlan`/`prepareDeviceFinalRecords` run (a real,
 *    structurally-necessary gap after the batch's own durable commits) — so
 *    ENQUEUE order can invert relative to COMMIT order: an older commit's
 *    enqueue can land, and therefore run, AFTER a newer same-key commit's
 *    enqueue+run already completed. Forced here by pausing at the device
 *    route's existing `"after-durable-phase"` fault hook (durable commits
 *    done, enqueue not yet issued).
 *
 * Both are exercised below; a lock-around-embedding regression guard and a
 * crash/sweep-backstop case round out the required oracle set.
 */
async function runVersionCasOracle(driver: Driver): Promise<void> {
  const target = (device: EnrolledDevice) => driver.target(device.connector_instance_id);

  await runSerial(
    [
      "delete-bypass-races-newer-upsert",
      "http-batch-lane-races-newer-delete",
      "device-commit-before-enqueue-inversion-upsert",
      "device-commit-before-enqueue-inversion-mixed-family",
      "device-stale-delete-vs-live-upsert",
      "device-stale-upsert-vs-live-delete",
      "crash-mid-publish-sweep-backstop",
      "no-lock-around-embedding",
      "device-retry-version-monotonicity",
    ] as const,
    async (caseName) => {
      const device = await enrollConfiguredDevice(driver, `version-cas-${caseName}`);
      const key = "version-cas-key";

      if (caseName === "delete-bypass-races-newer-upsert") {
        // `deleteRecord` holds the connector-instance write fence across its
        // OWN inline `maintainRecordIndexes` call (pre-existing behavior —
        // the old unguarded index-delete calls ran inline there too), so it
        // can never overlap a same-instance `ingestRecord`'s DURABLE write —
        // the fence already serializes those. What it DOES bypass is the
        // per-instance derived-work LANE: an earlier upsert's publish can
        // still be sitting in the lane, not yet run, when a delete for the
        // SAME key later commits and runs its own un-laned publish
        // immediately. Seed the row (v1) with its lane publish paused at the
        // version seam; delete it (v2, un-laned) to completion; then release
        // the seed's stale v1 publish. The stale publish must discard
        // itself, not resurrect content over the newer delete.
        const seedStalledAtSeam = deferred<void>();
        const releaseSeed = deferred<void>();
        __setIndexPublishPhaseHookForTest(async (point: string, context: Record<string, unknown>) => {
          if (point === "before-publish-transaction" && context.op === "upsert" && context.expectedVersion === 1) {
            seedStalledAtSeam.resolve();
            await releaseSeed.promise;
          }
        });
        try {
          const seedPromise = ingestRecord(target(device), directRecord(key, "seed"));
          await within(seedStalledAtSeam.promise, "the seed's lane publish stalled at its version seam");
          await deleteRecord(target(device), "messages", key);
          releaseSeed.resolve();
          await within(seedPromise, "the seed's ingestRecord call completes");
          await within(waitForDeferredIndexWorkToDrain(), "the stale seed publish attempt drains");
        } finally {
          __setIndexPublishPhaseHookForTest(null);
          releaseSeed.resolve();
        }
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.deleted, true, "the newer, un-laned delete is authoritative");
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [],
          "the stale seed publish must not resurrect content the newer delete already removed"
        );
        assert.deepEqual(await driver.semanticWithEmbedding(device.connector_instance_id, key), []);
        return;
      }

      if (caseName === "http-batch-lane-races-newer-delete") {
        // Same mechanism, exercised through the HTTP BATCH path
        // (`ingestRecords`) instead of the single-record path — a distinct
        // shared choke point (`runDeferredRecordIndexes`) that also
        // schedules onto the per-instance lane, fire-and-forget, after its
        // own durable batch commits. Seed the row (v1); a one-record batch
        // upsert (v2) commits durably, its lane publish paused at the
        // version seam; then the un-laned `deleteRecord` (v3) fully
        // commits+publishes. The batch's stale v2 publish must, on resuming,
        // discard itself rather than resurrect content the newer delete
        // already removed.
        await ingestRecord(target(device), directRecord(key, "seed"));
        await within(waitForDeferredIndexWorkToDrain(), "seed publish drains");
        const batchStalledAtSeam = deferred<void>();
        const releaseBatch = deferred<void>();
        __setIndexPublishPhaseHookForTest(async (point: string, context: Record<string, unknown>) => {
          if (point === "before-publish-transaction" && context.op === "upsert" && context.expectedVersion === 2) {
            batchStalledAtSeam.resolve();
            await releaseBatch.promise;
          }
        });
        try {
          const batchPromise = ingestRecords(target(device), [
            { data: { content: "batch-content", id: key }, key, op: "upsert", stream: "messages" },
          ]);
          await within(batchStalledAtSeam.promise, "the batch's lane publish stalled at its version seam");
          await deleteRecord(target(device), "messages", key);
          releaseBatch.resolve();
          await within(batchPromise, "the batch call completes");
          await within(waitForDeferredIndexWorkToDrain(), "the batch's stale publish attempt drains");
        } finally {
          __setIndexPublishPhaseHookForTest(null);
          releaseBatch.resolve();
        }
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.deleted, true, "the newer, un-laned delete is authoritative");
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [],
          "the batch's stale publish must not resurrect content the newer delete already removed"
        );
        assert.deepEqual(await driver.semanticWithEmbedding(device.connector_instance_id, key), []);
        return;
      }

      if (
        caseName === "device-commit-before-enqueue-inversion-upsert" ||
        caseName === "device-commit-before-enqueue-inversion-mixed-family"
      ) {
        // The real device-batch race: a device batch's durable per-record
        // commits finish, then `finalDeviceRecordPlan`/`prepareDeviceFinalRecords`
        // run (a genuine async gap) BEFORE the batch enqueues its
        // final-plan publish onto the per-instance lane. Pausing at the
        // route's own `"after-durable-phase"` hook (durable commits done,
        // enqueue not yet issued) lets a same-instance direct writer's
        // ENTIRE commit-enqueue-publish cycle land inside that gap — so the
        // device batch's OLDER commit enqueues, and therefore runs, AFTER
        // the direct writer's NEWER commit already published. Both index
        // families are checked in the "mixed-family" variant to prove they
        // never disagree about which write is current (the exact defect a
        // per-family-only CAS would miss).
        await ingestRecord(target(device), directRecord(key, "seed"));
        await within(waitForDeferredIndexWorkToDrain(), "seed publish drains");

        const devicePausedAfterDurablePhase = deferred<void>();
        const releaseDevice = deferred<void>();
        __setDeviceIngestPhaseFaultHookForTest(async (point: string) => {
          if (point === "after-durable-phase") {
            devicePausedAfterDurablePhase.resolve();
            await releaseDevice.promise;
          }
        });
        let deviceResult: JsonResponse | undefined;
        try {
          const request = batch(device, nextId(`${caseName}`), [deviceRecord(key, "device-older-content")]);
          const devicePromise = driver.ingest(device, request).then((result) => {
            deviceResult = result;
            return result;
          });
          await within(devicePausedAfterDurablePhase.promise, "device batch paused after its durable commit");
          // The direct writer's ENTIRE cycle (commit, enqueue, lane-run,
          // publish) completes here, strictly inside the device batch's
          // commit-to-enqueue gap.
          await ingestRecord(target(device), directRecord(key, "direct-newer-content"));
          await within(waitForDeferredIndexWorkToDrain(), "the direct writer's own publish drains");
          assert.deepEqual(
            await driver.lexical(device.connector_instance_id, key),
            [{ field: "content", text: "direct-newer-content" }],
            "the direct writer's newer publish must be visible before the device batch enqueues"
          );
          releaseDevice.resolve();
          await within(devicePromise, "the device batch resumes, enqueues, and completes");
          await within(waitForDeferredIndexWorkToDrain(), "the device batch's inverted-order publish attempt drains");
        } finally {
          __setDeviceIngestPhaseFaultHookForTest(null);
          releaseDevice.resolve();
        }
        assert.equal(mustExist(deviceResult, "device result must exist").status, 201);
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.record_json.content, "direct-newer-content", "the durable row: newest write wins");
        const lexicalRows = await driver.lexical(device.connector_instance_id, key);
        assert.deepEqual(
          lexicalRows,
          [{ field: "content", text: "direct-newer-content" }],
          "lexical must reflect the direct writer, never the device batch's inverted-order stale publish"
        );
        if (caseName === "device-commit-before-enqueue-inversion-mixed-family") {
          const semanticRows = await driver.semanticWithEmbedding(device.connector_instance_id, key);
          assert.equal(
            semanticRows.length,
            1,
            "semantic must also reflect the direct writer, not be split from lexical"
          );
        }
        return;
      }

      if (caseName === "device-stale-delete-vs-live-upsert") {
        // Same commit-before-enqueue inversion mechanism, with the device
        // batch performing a DELETE that becomes stale: a same-instance
        // direct upsert lands inside the gap. The device's stale
        // delete-publish must not remove the direct writer's live content.
        await ingestRecord(target(device), directRecord(key, "seed"));
        await ingestRecord(target(device), directRecord("new-form", "new form"));
        await within(waitForDeferredIndexWorkToDrain(), "seed publish drains");
        const devicePausedAfterDurablePhase = deferred<void>();
        const releaseDevice = deferred<void>();
        __setDeviceIngestPhaseFaultHookForTest(async (point: string) => {
          if (point === "after-durable-phase") {
            devicePausedAfterDurablePhase.resolve();
            await releaseDevice.promise;
          }
        });
        let deviceResult: JsonResponse | undefined;
        try {
          const request = batch(device, nextId(`${caseName}`), [replacedBy("new-form", deviceRecord(key, "", { op: "delete" }))]);
          const devicePromise = driver.ingest(device, request).then((result) => {
            deviceResult = result;
            return result;
          });
          await within(devicePausedAfterDurablePhase.promise, "device delete-batch paused after its durable commit");
          await ingestRecord(target(device), directRecord(key, "direct-revives"));
          await within(waitForDeferredIndexWorkToDrain(), "the direct writer's own publish drains");
          releaseDevice.resolve();
          await within(devicePromise, "the device batch resumes and completes");
          await within(waitForDeferredIndexWorkToDrain(), "the device batch's stale delete-publish attempt drains");
        } finally {
          __setDeviceIngestPhaseFaultHookForTest(null);
          releaseDevice.resolve();
        }
        assert.equal(mustExist(deviceResult, "device result must exist").status, 201);
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.deleted, false);
        assert.equal(record.record_json.content, "direct-revives");
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [{ field: "content", text: "direct-revives" }],
          "the device batch's stale delete-publish must not remove the direct writer's live content"
        );
        return;
      }

      if (caseName === "device-stale-upsert-vs-live-delete") {
        // Inverse: the device batch's UPSERT becomes stale — a same-instance
        // direct DELETE lands inside the gap. The device's stale
        // upsert-publish must not resurrect content into the index.
        await ingestRecord(target(device), directRecord(key, "seed"));
        await within(waitForDeferredIndexWorkToDrain(), "seed publish drains");
        const devicePausedAfterDurablePhase = deferred<void>();
        const releaseDevice = deferred<void>();
        __setDeviceIngestPhaseFaultHookForTest(async (point: string) => {
          if (point === "after-durable-phase") {
            devicePausedAfterDurablePhase.resolve();
            await releaseDevice.promise;
          }
        });
        let deviceResult: JsonResponse | undefined;
        try {
          const request = batch(device, nextId(`${caseName}`), [deviceRecord(key, "device-stale-content")]);
          const devicePromise = driver.ingest(device, request).then((result) => {
            deviceResult = result;
            return result;
          });
          await within(devicePausedAfterDurablePhase.promise, "device upsert-batch paused after its durable commit");
          await deleteRecord(target(device), "messages", key);
          await within(waitForDeferredIndexWorkToDrain(), "the direct delete's own publish drains");
          releaseDevice.resolve();
          await within(devicePromise, "the device batch resumes and completes");
          await within(waitForDeferredIndexWorkToDrain(), "the device batch's stale upsert-publish attempt drains");
        } finally {
          __setDeviceIngestPhaseFaultHookForTest(null);
          releaseDevice.resolve();
        }
        assert.equal(mustExist(deviceResult, "device result must exist").status, 201);
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.deleted, true, "the newer direct delete is authoritative");
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [],
          "the device batch's stale upsert-publish must not resurrect content the newer delete already removed"
        );
        assert.deepEqual(await driver.semanticWithEmbedding(device.connector_instance_id, key), []);
        return;
      }

      if (caseName === "crash-mid-publish-sweep-backstop") {
        // A publish "crashes" (throws) after compute but before the CAS
        // write lands — the durable commit's own dirty-flag mark is the
        // fact that survives, and the bounded reconcile sweep, run once,
        // brings the derived index to the correct current state. Proves
        // the sweep is a genuine backstop, not required for the primary
        // race (which the other cases already prove holds without it).
        __setIndexPublishPhaseHookForTest((point: string, context: Record<string, unknown>) => {
          if (point === "before-publish-transaction" && context.expectedVersion === 1) {
            throw new Error("simulated crash between compute and publish transaction");
          }
        });
        try {
          await ingestRecord(target(device), directRecord(key, "crash-content"));
        } catch {
          // Deliberately swallowed: this mirrors scheduleRecordIndexMaintenance's
          // own fire-and-forget contract — a derived-phase failure never
          // rolls back the durable write, and the caller here stands in for
          // that fire-and-forget lane.
        } finally {
          __setIndexPublishPhaseHookForTest(null);
        }
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [],
          "the crashed publish must not have left partial state"
        );
        const { runSearchIndexDirtyReconcileRound: runDirtyReconcileRound } = await import(
          "../server/search-index-reconcile.ts"
        );
        await runDirtyReconcileRound();
        assert.deepEqual(
          await driver.lexical(device.connector_instance_id, key),
          [{ field: "content", text: "crash-content" }],
          "one reconcile round closes the gap the crashed publish left"
        );
        return;
      }

      if (caseName === "no-lock-around-embedding") {
        // Regression guard: a same-instance writer whose embedding is
        // artificially slow must not block a concurrent same-instance
        // writer's OWN record commit beyond one transaction's duration —
        // the CAS fix must not "fix" the stale-overwrite race by
        // reintroducing a lock spanning the embedding call.
        const otherKey = "version-cas-key-other";
        const embedStalled = deferred<void>();
        const releaseEmbed = deferred<void>();
        driver.setEmbeddingHook(async (text) => {
          if (text === "slow-content") {
            embedStalled.resolve();
            await releaseEmbed.promise;
          }
        });
        try {
          const slowPromise = ingestRecord(target(device), directRecord(key, "slow-content"));
          await within(embedStalled.promise, "the slow writer's embedding call is in flight");
          const commitStarted = performance.now();
          await ingestRecord(target(device), directRecord(otherKey, "fast-content"));
          const commitElapsedMs = performance.now() - commitStarted;
          assert.ok(
            commitElapsedMs < 1000,
            `a concurrent same-instance writer's durable commit must not queue behind another writer's embedding call — took ${commitElapsedMs}ms`
          );
          releaseEmbed.resolve();
          await within(slowPromise, "the slow writer completes");
        } finally {
          driver.setEmbeddingHook(null);
          releaseEmbed.resolve();
        }
        return;
      }

      if (caseName === "device-retry-version-monotonicity") {
        // A device-batch retry that replays a durable-prefix record (already
        // covered by authoritativeFinalRecord's reread) must not decrement
        // or otherwise corrupt the derived index's version when it repairs
        // derived facts — version only ever moves forward across a retry.
        __setDeviceIngestPhaseFaultHookForTest((point: string) => {
          if (point === "after-durable-phase") {
            throw new Error("hold the batch after durable phase, before final-plan index maintenance");
          }
        });
        let request: DeviceBatch;
        try {
          request = batch(device, nextId("version-cas-retry"), [deviceRecord(key, "retry-content")]);
          assert.equal((await driver.ingest(device, request)).status, 503);
        } finally {
          __setDeviceIngestPhaseFaultHookForTest(null);
        }
        const stranded = mustExist(await driver.outcome(device, request.batch_id), "stranded outcome must exist");
        assert.equal(stranded.durable_prefix_count, 1);
        assert.equal((await driver.ingest(device, request)).status, 201);
        await within(waitForDeferredIndexWorkToDrain(), "retry's final-plan publish drains");
        const record = mustExist(await driver.record(device.connector_instance_id, key), "record must exist");
        assert.equal(record.version, 1, "the retry repairs derived state at the SAME version, never a new one");
        assert.deepEqual(await driver.lexical(device.connector_instance_id, key), [
          { field: "content", text: "retry-content" },
        ]);
      }
    }
  );
}

/**
 * A batch whose records are ALL already durable
 * (`durable_prefix_count === record_count`) must still be able to reach
 * `accepted`, no matter how long this attempt took.
 *
 * The live wedge this pins: the attempt deadline was checked AFTER the
 * durable phase and index maintenance but BEFORE
 * `completeProcessingBatch`. A slow-but-successful attempt therefore threw
 * `device_ingest_retryable` with every record already committed, leaving
 * the reservation `processing` with a FULL durable prefix. Nothing reaps a
 * stale `processing` row, so the collector retried the same batch forever:
 * each retry skipped the durable loop (`start === records.length`) but
 * still re-ran the final-plan repair + embedding publish, blew the same
 * deadline again, and 503'd again — a self-sustaining livelock at ~45% of
 * batches once the queue backed up (one row reached 1058 attempts).
 *
 * The deadline is a bound on WORK YET TO DO, not a reason to discard work
 * already durably committed. Once the durable prefix is complete the only
 * thing left is the status transition, which must not be deadline-gated.
 */
async function runFullPrefixDeadlineOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "full-prefix-deadline");
  const key = "full-prefix-deadline-key";
  const request = batch(device, nextId("full-prefix-deadline"), [deviceRecord(key, "deadline-content")]);

  // Strand the batch with a COMPLETE durable prefix, exactly like a slow
  // attempt that committed every record and then blew its deadline.
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    if (point === "after-durable-phase") {
      throw new Error("strand the batch with every record already durable");
    }
  });
  try {
    assert.equal((await driver.ingest(device, request)).status, 503);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
  }

  const stranded = mustExist(await driver.outcome(device, request.batch_id), "a stranded reservation must exist");
  assert.equal(stranded.status, "processing");
  assert.equal(
    Number(stranded.durable_prefix_count),
    Number(stranded.record_count),
    "sanity: the reservation is stranded with a FULL durable prefix — the wedged shape seen in production"
  );

  // Now retry that fully-durable batch under an attempt deadline that has
  // ALREADY expired, which is what a real slow retry hits. Before the fix
  // this threw at the post-index `assertBatchAttemptBefore`, never reaching
  // `completeProcessingBatch`, and 503'd forever.
  const previousDeadline = process.env.PDPP_INGEST_BATCH_ATTEMPT_DEADLINE_MS;
  process.env.PDPP_INGEST_BATCH_ATTEMPT_DEADLINE_MS = "1";
  let retried: JsonResponse;
  try {
    retried = await driver.ingest(device, request);
  } finally {
    if (previousDeadline === undefined) {
      delete process.env.PDPP_INGEST_BATCH_ATTEMPT_DEADLINE_MS;
    } else {
      process.env.PDPP_INGEST_BATCH_ATTEMPT_DEADLINE_MS = previousDeadline;
    }
  }

  assert.equal(
    retried.status,
    201,
    "a retry of a batch whose records are ALL durable must settle it, not 503 forever — this is the production wedge"
  );

  const settled = mustExist(await driver.outcome(device, request.batch_id), "the settled outcome must persist");
  assert.equal(settled.status, "accepted", "the reservation must reach a terminal accepted state");
  assert.equal(Number(settled.durable_prefix_count), Number(settled.record_count));
  assert.equal(Number(settled.http_status), 201);
  assert.ok(settled.accepted_at, "an accepted reservation must carry accepted_at");

  // And it must stay idempotent: replaying the same batch returns the same
  // stored acceptance rather than redoing work.
  const replay = await driver.ingest(device, request);
  assert.equal(replay.status, 201, "an accepted batch replays as accepted");
}

/**
 * A durable device batch must be accepted while derived semantic capacity is
 * held by another instance. This is the device-route equivalent of the
 * ordinary ingest acknowledgement contract: the record and reservation are
 * durable first, the existing dirty-scope reconcile is the crash-safe index
 * backstop, and replay does not execute the batch again.
 */
async function runDeviceAckWhileSemanticCapacityHeldOracle(driver: Driver): Promise<void> {
  const previousLimit = process.env.PDPP_SEMANTIC_WORK_LIMIT;
  const previousQueueLimit = process.env.PDPP_SEMANTIC_WORK_QUEUE_LIMIT;
  process.env.PDPP_SEMANTIC_WORK_LIMIT = "1";
  process.env.PDPP_SEMANTIC_WORK_QUEUE_LIMIT = "1";

  const blocker = await enrollConfiguredDevice(driver, "device-ack-semantic-blocker");
  const device = await enrollConfiguredDevice(driver, "device-ack-semantic-capacity");
  const semanticEntered = deferred<void>();
  const releaseSemantic = deferred<void>();
  let blockerPromise: Promise<unknown> | undefined;
  let ingestPromise: Promise<JsonResponse> | undefined;
  driver.setEmbeddingHook(async (text) => {
    if (text === "held semantic capacity") {
      semanticEntered.resolve();
      await releaseSemantic.promise;
    }
  });

  try {
    blockerPromise = ingestRecord(
      driver.target(blocker.connector_instance_id),
      directRecord("capacity-blocker", "held semantic capacity")
    );
    await within(semanticEntered.promise, "another instance to hold semantic index capacity");

    const request = batch(device, nextId("device-ack-held-capacity"), [
      deviceRecord("accepted-while-held", "accepted before semantic indexing"),
    ]);
    ingestPromise = driver.ingest(device, request);
    const accepted = await within(ingestPromise, "device batch acknowledgement while semantic capacity is held", 1500);
    assert.equal(
      accepted.status,
      201,
      "semantic index throughput must not turn an already-durable device batch into HTTP 503"
    );

    const stored = await assertOutcomeIdentity(driver, device, request);
    assert.equal(stored.status, "accepted");
    assert.equal(Number(stored.durable_prefix_count), Number(stored.record_count));
    assert.equal(await driver.changes(device.connector_instance_id, "accepted-while-held"), 1);
    assert.equal(
      (await driver.outcomes(device)).filter((outcome) => outcome.batch_id === request.batch_id).length,
      1,
      "one batch id has exactly one durable reservation completion"
    );
    assert.equal(
      await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
      true,
      "the durable write retains its dirty scope while derived capacity is unavailable"
    );

    const replay = await driver.ingest(device, request);
    assert.equal(replay.status, 201, "the accepted batch replays while indexing is still held");
    assert.deepEqual(replay.body, accepted.body, "accepted replay returns the stored response");
    assert.equal(
      (await driver.outcome(device, request.batch_id))?.accepted_at,
      stored.accepted_at,
      "accepted replay does not complete the reservation a second time"
    );
    assert.equal(await driver.changes(device.connector_instance_id, "accepted-while-held"), 1);

    releaseSemantic.resolve();
    await within(Promise.allSettled([blockerPromise, ingestPromise]), "held semantic work to release");
    await within(waitForDeferredIndexWorkToDrain(), "deferred device index work to finish");
    assert.equal(
      await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
      true,
      "successful per-record repair does not clear the scope before reconcile proves the whole scope"
    );

    // Sequential rounds are intentional: each round must observe the prior
    // round's dirty-scope clear before deciding whether convergence is done.
    for (let round = 0; round < 20; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: bounded reconcile rounds intentionally observe prior state.
      const stillDirty = await isSearchIndexScopeDirty({
        connectorInstanceId: device.connector_instance_id,
        stream: "messages",
      });
      if (!stillDirty) {
        break;
      }
      await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
    }
    assert.equal(
      await isSearchIndexScopeDirty({ connectorInstanceId: device.connector_instance_id, stream: "messages" }),
      false,
      "the existing dirty-scope reconcile eventually clears the accepted batch scope"
    );
    assert.deepEqual(await driver.lexical(device.connector_instance_id, "accepted-while-held"), [
      { field: "content", text: "accepted before semantic indexing" },
    ]);
    assert.deepEqual(await driver.semantic(device.connector_instance_id, "accepted-while-held"), [
      { record_key: "accepted-while-held", scope_key: JSON.stringify(["messages", "content"]) },
    ]);
  } finally {
    releaseSemantic.resolve();
    await Promise.allSettled(
      [blockerPromise, ingestPromise].filter((promise): promise is Promise<unknown> => Boolean(promise))
    );
    await waitForDeferredIndexWorkToDrain().catch(() => undefined);
    driver.setEmbeddingHook(null);
    if (previousLimit === undefined) {
      delete process.env.PDPP_SEMANTIC_WORK_LIMIT;
    } else {
      process.env.PDPP_SEMANTIC_WORK_LIMIT = previousLimit;
    }
    if (previousQueueLimit === undefined) {
      delete process.env.PDPP_SEMANTIC_WORK_QUEUE_LIMIT;
    } else {
      process.env.PDPP_SEMANTIC_WORK_QUEUE_LIMIT = previousQueueLimit;
    }
  }
}

/**
 * A failed device-ingest batch attempt must leave a server-side trace.
 *
 * The collector's 503 envelope is a fixed, bounded template by design (no
 * storage/index/model/SQL diagnostic is safe to hand a collector), so before
 * this fix the real cause of a stuck batch was visible NOWHERE: not in the
 * client response, not in the server log. That is how the livelock above ran
 * for hours — 219 ingest POSTs in 12 minutes, zero error/warn lines.
 *
 * Mirrors the ingest-rejection diagnosability contract established by
 * `rs-ingest-systemic-failure-server-log.test.ts`. The log line carries
 * identifiers only, never record content.
 */
async function runAttemptFailureServerLogOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "attempt-failure-log");
  const secretContent = "canary_DeviceIngestServerLogOnlyMarkerNeverInHttpBody";
  const request = batch(device, nextId("attempt-failure-log"), [deviceRecord("log-key", secretContent)]);

  const capturedErrorLogs: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    capturedErrorLogs.push(args.map((value) => String(value)).join(" "));
  };
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    if (point === "after-durable-phase") {
      throw new Error("deterministic attempt failure for the server-log oracle");
    }
  });
  let response: JsonResponse;
  try {
    response = await driver.ingest(device, request);
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
    console.error = originalConsoleError;
  }

  assert.equal(response.status, 503, "the attempt must still fail retryably");

  const attemptLine = capturedErrorLogs.find((line) => line.includes("[device-ingest] batch attempt failed"));
  assert.ok(
    attemptLine,
    `a failed device-ingest attempt must be logged server-side, got: ${JSON.stringify(capturedErrorLogs)}`
  );
  assert.ok(attemptLine.includes(`device_id=${device.device_id}`), "the log line must identify the device");
  assert.ok(attemptLine.includes(`batch_id=${request.batch_id}`), "the log line must identify the batch");
  assert.ok(
    attemptLine.includes("durable_prefix_start="),
    "the log line must report the durable cursor that distinguishes a wedged batch"
  );

  // Diagnosability must not become an exfiltration channel: the log carries
  // identifiers, never record content, and the HTTP body stays redacted.
  assert.ok(!attemptLine.includes(secretContent), "the server log must never carry record content");
  assert.ok(
    !JSON.stringify(response.body).includes(secretContent),
    "the redacted 503 envelope must never carry record content"
  );
}

/** Everything the database holds for one connection, without its own name and without clock times. */
async function storedByConnection(device: EnrolledDevice): Promise<Record<string, Row[]>> {
  const id = device.connector_instance_id;
  const read = async (sql: string) => (await postgresQuery(sql, [id])).rows as Row[];
  return {
    changes: await read(
      `SELECT stream, record_key, version::int, record_json::text, emitted_at, deleted, deleted_at
         FROM record_changes WHERE connector_instance_id = $1 ORDER BY stream, version`
    ),
    counters: await read(
      "SELECT stream, max_version::int, changes_floor::int FROM version_counter WHERE connector_instance_id = $1 ORDER BY stream"
    ),
    dirty: await read(
      "SELECT stream, dirty, needs_full_check FROM search_index_dirty WHERE connector_instance_id = $1 ORDER BY stream"
    ),
    lexical: await read(
      `SELECT stream, record_key, field, value, document::text FROM lexical_search_index
        WHERE connector_instance_id = $1 ORDER BY stream, record_key, field`
    ),
    lexicalMeta: await read(
      "SELECT stream, fields_fingerprint FROM lexical_search_meta WHERE connector_instance_id = $1 ORDER BY stream"
    ),
    records: await read(
      `SELECT stream, record_key, version::int, record_json::text, emitted_at, deleted, deleted_at, cursor_value,
              primary_key_text, semantic_time, first_copied_at IS NOT NULL AS has_first_copy
         FROM records WHERE connector_instance_id = $1 ORDER BY stream, record_key`
    ),
    semantic: await read(
      `SELECT scope_key, record_key, embedding::text, input_identity FROM semantic_search_blob
        WHERE connector_instance_id = $1 ORDER BY scope_key, record_key`
    ),
    semanticMeta: await read(
      `SELECT stream, fields_fingerprint, model_id, dimensions, distance_metric FROM semantic_search_meta
        WHERE connector_instance_id = $1 ORDER BY stream`
    ),
    sizes: await read(
      `SELECT stream, record_count::int, record_history_count::int, current_record_json_bytes::int,
              record_history_json_bytes::int FROM retained_size_stream WHERE connector_instance_id = $1 ORDER BY stream`
    ),
    totals: await read(
      `SELECT record_count::int, record_history_count::int, current_record_json_bytes::int, record_history_json_bytes::int
         FROM retained_size_connection WHERE connector_instance_id = $1`
    ),
  };
}

/** A batch with each kind of change next to plain new records, on top of the records of `groupSeed`. */
function mixedGroupBatch(): DeviceRecord[] {
  const at = (index: number) => ({ timestamp: new Date(Date.UTC(2026, 6, 17, 0, 0, index)).toISOString() });
  const session = (index: number): DeviceRecord => ({
    data: { id: `session-${index}`, last_event_at: at(index).timestamp, title: `title ${index}` },
    emitted_at: at(index).timestamp,
    op: "upsert",
    record_key: `session-${index}`,
    stream: "sessions",
  });
  const fresh = Array.from({ length: 130 }, (_, index) => [
    deviceRecord(`new-${index}`, `new text ${index}`, at(index)),
    ...(index % 10 === 0 ? [session(index)] : []),
  ]).flat();
  return [
    ...Array.from({ length: 5 }, (_, index) => deviceRecord(`old-${index}`, `old text ${index}`)),
    deviceRecord("old-5", "sent again after the source deleted it", at(5)),
    deviceRecord("old-6", "sent again after the owner deleted it", at(6)),
    ...Array.from({ length: 13 }, (_, index) => deviceRecord(`old-${index + 7}`, `changed text ${index}`, at(index))),
    ...fresh.slice(0, 90),
    deviceRecord("new-3", "a second text for the same key", at(200)),
    replacedBy("old-0", deviceRecord("new-4", null, { ...at(201), op: "delete" })),
    deviceRecord("new-5", "", at(202)),
    ...fresh.slice(90),
    deviceRecord("new-4", "back again", at(203)),
  ];
}

async function groupSeed(driver: Driver, device: EnrolledDevice): Promise<void> {
  const seed = Array.from({ length: 20 }, (_, index) => deviceRecord(`old-${index}`, `old text ${index}`));
  assert.equal((await driver.ingest(device, batch(device, nextId("seed"), seed))).status, 201);
  const gone = replacedBy("old-0", deviceRecord("old-5", null, { op: "delete", timestamp: "2026-07-16T13:00:00.000Z" }));
  assert.equal((await driver.ingest(device, batch(device, nextId("seed"), [gone], 2))).status, 201);
  await deleteRecord(driver.target(device.connector_instance_id), "messages", "old-6");
}

/** The reference: a batch of one record is never grouped, so each record takes the path of one record. */
async function ingestOneByOne(driver: Driver, device: EnrolledDevice, records: DeviceRecord[]): Promise<void> {
  await runSerial(records, async (record) => {
    const response = await driver.ingest(device, batch(device, nextId("one"), [record], 3));
    assert.equal(response.status, 201, JSON.stringify(response.body));
  });
}

/** Clock times that the server writes on the owner's delete differ between two connections. */
function withoutOwnerDelete(stored: Record<string, Row[]>): Record<string, Row[]> {
  const clean = (row: Row) =>
    row.record_key === "old-6" ? { ...row, deleted_at: null, emitted_at: null } : row;
  return { ...stored, changes: (stored.changes ?? []).map(clean), records: (stored.records ?? []).map(clean) };
}

async function assertSameStored(grouped: EnrolledDevice, reference: EnrolledDevice, when: string): Promise<void> {
  const left = withoutOwnerDelete(await storedByConnection(grouped));
  const right = withoutOwnerDelete(await storedByConnection(reference));
  for (const [table, rows] of Object.entries(right)) {
    assert.deepEqual(left[table], rows, `${when}: ${table}`);
  }
}

/** Fails the insert of one record inside the database while it is on. */
async function failInsertOf(key: string): Promise<() => Promise<void>> {
  await postgresQuery(
    `CREATE OR REPLACE FUNCTION fail_group_insert() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.record_key = '${key}' THEN RAISE EXCEPTION 'deterministic insert failure'; END IF;
       RETURN NEW;
     END $$`
  );
  await postgresQuery(
    "CREATE TRIGGER fail_group_insert BEFORE INSERT ON records FOR EACH ROW EXECUTE FUNCTION fail_group_insert()"
  );
  return async () => {
    await postgresQuery("DROP TRIGGER fail_group_insert ON records");
  };
}

async function runGroupEqualsOneByOneOracle(driver: Driver): Promise<void> {
  const reference = await enrollConfiguredDevice(driver, "group-reference");
  const whole = await enrollConfiguredDevice(driver, "group-whole");
  const stopped = await enrollConfiguredDevice(driver, "group-stopped");
  const failed = await enrollConfiguredDevice(driver, "group-failed");
  // One more computer, so that each of the four above has had the repairs that a later enrollment queues.
  await enrollConfiguredDevice(driver, "group-last");
  await finishQueuedRepairs();
  await runSerial([reference, whole, stopped, failed], (device) => groupSeed(driver, device));
  await within(waitForDeferredIndexWorkToDrain(30_000), "seed index work", 30_000);
  const records = mixedGroupBatch();
  const told = new Map<string, unknown[]>();
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => {
    for (const change of changes) {
      const { connectorInstanceId = "", emittedAt, recordKey, stream, version } = change;
      const list = told.get(connectorInstanceId) ?? [];
      list.push({ emittedAt, recordKey, stream, version });
      told.set(connectorInstanceId, list);
    }
  });

  await ingestOneByOne(driver, reference, records);
  let commits = 0;
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    commits += point === "after-durable-record" ? 1 : 0;
  });
  const response = await driver.ingest(whole, batch(whole, nextId("whole"), records, 3));
  __setDeviceIngestPhaseFaultHookForTest(null);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.ok(commits < records.length / 5, `the records must be saved in groups, not in ${commits} steps`);

  // Stopped after the first saved group, then sent again.
  const stoppedBatch = batch(stopped, nextId("stopped"), records, 3);
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    if (point === "after-durable-record") {
      throw new Error("deterministic stop");
    }
  });
  const stop = await driver.ingest(stopped, stoppedBatch);
  __setDeviceIngestPhaseFaultHookForTest(null);
  assert.equal(stop.status, 503);
  assert.equal(errorCode(stop), "device_ingest_retryable");
  const kept = mustExist(await driver.outcome(stopped, stoppedBatch.batch_id), "the stopped batch keeps its place");
  assert.equal(kept.status, "processing");
  assert.ok(Number(kept.durable_prefix_count) > 1 && Number(kept.durable_prefix_count) < records.length);
  assert.equal((await driver.ingest(stopped, stoppedBatch)).status, 201);

  // The database refuses a record in the middle of a group: everything before it is saved, nothing after it.
  const badIndex = records.findIndex((record) => record.record_key === "new-40");
  const failedBatch = batch(failed, nextId("failed"), records, 3);
  const repair = await failInsertOf("new-40");
  const refused = await driver.ingest(failed, failedBatch);
  assert.equal(refused.status, 503);
  assert.equal(errorCode(refused), "device_ingest_retryable");
  assert.equal(Number((await driver.outcome(failed, failedBatch.batch_id))?.durable_prefix_count), badIndex);
  assert.ok(await driver.record(failed.connector_instance_id, "new-39"));
  assert.equal(await driver.record(failed.connector_instance_id, "new-41"), null);
  await repair();
  assert.equal((await driver.ingest(failed, failedBatch)).status, 201);
  assert.equal((await driver.ingest(failed, failedBatch)).status, 201, "an accepted batch replays");

  await within(waitForDeferredIndexWorkToDrain(30_000), "index work", 30_000);
  for (const [name, device] of Object.entries({ failed, stopped, whole })) {
    // biome-ignore lint/performance/noAwaitInLoops: one comparison at a time gives a readable failure.
    await assertSameStored(device, reference, name);
    assert.deepEqual(
      told.get(device.connector_instance_id),
      told.get(reference.connector_instance_id),
      `${name}: the same changes are announced in the same order`
    );
  }

  // Sent again as another batch: only the records whose last text differs are written.
  const again = batch(whole, nextId("again"), records, 4);
  assert.equal((await driver.ingest(whole, again)).status, 201);
  await ingestOneByOne(driver, reference, records);
  await within(waitForDeferredIndexWorkToDrain(30_000), "index work of the second send", 30_000);
  await assertSameStored(whole, reference, "sent again");
}

/**
 * PostgreSQL ends a group because of a deadlock: the group is undone and saved once more, each record once.
 * The other side is a transaction that takes a size row and then the connection's row, which no writer of the server
 * does (`connection-row-lock-order.test.ts`). It does not look for a deadlock during the test's wait. After rollback,
 * the second attempt can lock the connection's row before the waiting transaction wakes, and hit the same cycle.
 */
async function runGroupDeadlockOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "group-deadlock");
  const id = device.connector_instance_id;
  const seed = Array.from({ length: 10 }, (_, index) => deviceRecord(`seed-${index}`, `text ${index}`));
  assert.equal((await driver.ingest(device, batch(device, nextId("deadlock"), seed))).status, 201);
  await within(waitForDeferredIndexWorkToDrain(30_000), "seed index work", 30_000);
  const records = Array.from({ length: 60 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
  const request = batch(device, nextId("deadlock"), records, 2);
  const warnings: string[] = [];
  const attemptErrors: string[] = [];
  const { warn, error } = console;
  console.warn = (...parts: unknown[]) => {
    warnings.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    attemptErrors.push(parts.map(String).join(" "));
  };
  let answer: ReturnType<Driver["ingest"]> | undefined;
  try {
    await withPostgresTransaction(async (client) => {
      await client.query("SET LOCAL deadlock_timeout = '60s'");
      const pid = Number((await client.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
      await client.query("SELECT 1 FROM retained_size_stream WHERE connector_instance_id = $1 FOR UPDATE", [id]);
      answer = driver.ingest(device, request);
      const blocked = async () =>
        (await postgresQuery("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid])).rowCount;
      for (let attempt = 0; attempt < 1000 && !(await blocked()); attempt += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: polls the state of another backend.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await client.query("SELECT 1 FROM connector_instances WHERE connector_instance_id = $1 FOR UPDATE", [id]);
    });
    const response = await within(
      mustExist(answer, "the batch was sent").then((result) => {
        if (result.status !== 503) return result;
        assert.equal(errorCode(result), "device_ingest_retryable");
        assert.ok(attemptErrors.some((line) =>
          line.startsWith("[device-ingest] batch attempt failed ") &&
          line.includes(`batch_id=${request.batch_id} `) && line.includes(" code=40P01:")
        ), `the second attempt must also have met the deadlock: ${attemptErrors.join(" | ")}`);
        // The other transaction has finished. Replay the same batch once, as the collector would.
        return driver.ingest(device, request);
      }),
      "the batch",
      30_000
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
  } finally {
    console.warn = warn;
    console.error = error;
  }
  assert.ok(
    warnings.some((line) => line.includes("saved again") && line.includes("40P01")),
    `the group must have met the deadlock: ${warnings.join("; ")}`
  );
  await within(waitForDeferredIndexWorkToDrain(30_000), "index work", 30_000);
  const stored = await storedByConnection(device);
  const keys = [...seed, ...records].map((record) => record.record_key);
  assert.deepEqual(
    mustExist(stored.changes, "changes").map((row) => [row.record_key, row.version]),
    keys.map((key, index) => [key, index + 1]),
    "each record has one version, in the order of the batch"
  );
  assert.equal(stored.records?.length, keys.length);
  assert.equal(stored.lexical?.length, keys.length);
  assert.equal(stored.totals?.[0]?.record_count, keys.length);
}

/**
 * One damaged record in the middle of a hundred is dealt with alone: the others are saved, still in groups, and each
 * record is stored, announced and counted once.
 */
async function runGroupDamagedRecordOracle(driver: Driver): Promise<void> {
  const damages = {
    "a broken character": (record: DeviceRecord) => {
      record.data.content = "half \ud83d and nul \u0000";
    },
    "no usable identity": (record: DeviceRecord) => {
      record.data.id = "another-key";
    },
  };
  await runSerial(Object.entries(damages), async ([name, damage]) => {
    const device = await enrollConfiguredDevice(driver, `group-damaged-${nextId("damage")}`);
    const id = device.connector_instance_id;
    const records = Array.from({ length: 100 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
    damage(mustExist(records[50], "record 50"));
    const refused = name === "no usable identity" ? 1 : 0;
    const expected = records.map((record) => record.record_key).filter((_, index) => !(refused && index === 50));
    const told: unknown[] = [];
    setClientEventEnqueueHook((changes: ClientEventNotification[]) => {
      told.push(...changes.filter((change) => change.connectorInstanceId === id).map((change) => change.recordKey));
    });
    let saves = 0;
    __setDeviceIngestPhaseFaultHookForTest((point: string) => {
      saves += point === "after-durable-record" ? 1 : 0;
    });
    const request = batch(device, nextId("damaged"), records);
    const response = await driver.ingest(device, request);
    __setDeviceIngestPhaseFaultHookForTest(null);
    const answer = bodyOf(response);
    assert.equal(response.status, 201, `${name}: ${JSON.stringify(answer)}`);
    assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [100 - refused, refused], name);
    // SQLite never groups: its commit waits for no server.
    assert.equal(saves, driver.kind === "postgres" ? 1 : expected.length, `${name}: the records are saved together`);
    assert.equal((await driver.ingest(device, request)).status, 201, `${name}: a replay answers the same`);
    const again = batch(device, nextId("damaged"), records, 2);
    assert.equal((await driver.ingest(device, again)).status, 201, `${name}: the same records in another batch`);

    assert.equal(await driver.versions(id), expected.length, `${name}: one version for each record`);
    assert.deepEqual(told, expected, `${name}: each change is announced once, in order`);
    await runSerial(["key-49", "key-51", "key-99"], async (key) => {
      assert.equal(await driver.changes(id, key), 1, `${name}: ${key}`);
    });
    const damaged = await driver.record(id, "key-50");
    assert.equal(damaged?.record_json.content ?? null, refused ? null : "half \uFFFD and nul \uFFFD", name);
  });
}

/** An append-only stream keeps the record it has, and the answer counts the records that differed. */
async function runGroupAppendOnlyOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "group-append-only", (messages) => {
    messages.semantics = "append_only";
  });
  const first = Array.from({ length: 20 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
  assert.equal((await driver.ingest(device, batch(device, nextId("append"), first))).status, 201);
  const second = Array.from({ length: 30 }, (_, index) =>
    deviceRecord(`key-${index}`, index < 5 ? `other text ${index}` : `text ${index}`)
  );
  const response = await driver.ingest(device, batch(device, nextId("append"), second, 2));
  assert.equal(response.status, 201);
  assert.equal(bodyOf(response).conflicting_record_count, 5);
  assert.equal(await driver.versions(device.connector_instance_id), 30);
  assert.equal((await driver.record(device.connector_instance_id, "key-0"))?.record_json.content, "text 0");
}

/**
 * Search work that cannot keep up is not kept in memory, and nothing stays unsearchable: words follow at once, also
 * while the model is busy, and the sweep adds the meanings.
 */
async function runSearchBacklogOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "search-backlog");
  const held = deferred();
  driver.setEmbeddingHook(() => held.promise);
  const total = 2300;
  const last = `key-${total - 1}`;
  const lastWords = [{ field: "content", text: `text ${total - 1}` }];
  try {
    for (let start = 0; start < total; start += 100) {
      const records = Array.from({ length: 100 }, (_, index) =>
        deviceRecord(`key-${start + index}`, `text ${start + index}`)
      );
      // biome-ignore lint/performance/noAwaitInLoops: the collector sends one batch at a time.
      const response = await driver.ingest(device, batch(device, nextId("backlog"), records, start / 100));
      assert.equal(response.status, 201, "a save does not wait for search work");
    }
    // The model still holds the first record, so neither the queue nor a sweep can have come this far.
    const until = Date.now() + 20_000;
    while ((await driver.lexical(device.connector_instance_id, last)).length === 0 && Date.now() < until) {
      // biome-ignore lint/performance/noAwaitInLoops: polls until the words are there.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(await driver.lexical(device.connector_instance_id, last), lastWords, "words do not wait");
    assert.equal((await driver.semantic(device.connector_instance_id, last)).length, 0);
  } finally {
    driver.setEmbeddingHook(null);
    held.resolve();
  }
  await within(waitForDeferredIndexWorkToDrain(30_000), "index work", 30_000);
  const scope = { connectorInstanceId: device.connector_instance_id, stream: "messages" };
  assert.equal(await isSearchIndexScopeDirty(scope), true);
  for (let round = 0; round < 20 && (await isSearchIndexScopeDirty(scope)); round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each round continues where the last one stopped.
    await runSearchIndexDirtyReconcileRound({ maxDurationMs: 10_000, pageSize: 100 });
  }
  assert.equal(await isSearchIndexScopeDirty(scope), false);
  assert.deepEqual(await driver.lexical(device.connector_instance_id, last), lastWords);
  assert.equal((await driver.semantic(device.connector_instance_id, last)).length, 1);
}

/**
 * After an update the search words of all streams are replaced in one walk, and a stream's own pass waits for it.
 * Batches saved meanwhile are not held up by it, their words are the new ones, and the saved position moves only when
 * the stream's own pass has read them.
 */
async function runBatchDuringWordsUpgradeOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "words-upgrade");
  const id = device.connector_instance_id;
  // The words of a link differ between the two splitters.
  const records = (from: number, to: number, path: string) =>
    Array.from({ length: to - from }, (_, index) =>
      deviceRecord(`key-${from + index}`, `https://example.org/${path}/${from + index}`)
    );
  const save = async (batchRecords: DeviceRecord[], number: number) => {
    const response = await within(driver.ingest(device, batch(device, nextId("words"), batchRecords, number)), "a save");
    assert.equal(response.status, 201, JSON.stringify(response.body));
  };
  const meta = async () =>
    (
      await postgresQuery(
        `SELECT fields_fingerprint AS words, indexed_through_version::int AS position
           FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = 'messages'`,
        [id]
      )
    ).rows[0];
  const wrongWords = async () => {
    const { rows } = await postgresQuery(
      "SELECT record_key, value FROM lexical_search_index WHERE connector_instance_id = $1",
      [id]
    );
    const { rows: wrong } = await postgresQuery(
      `SELECT l.record_key FROM lexical_search_index l
         JOIN unnest($2::text[], $3::text[]) AS e(record_key, document) ON e.record_key = l.record_key
        WHERE l.connector_instance_id = $1 AND l.document IS DISTINCT FROM e.document::tsvector`,
      [id, rows.map((row) => row.record_key), rows.map((row) => postgresSearchDocument(String(row.value)))]
    );
    return wrong;
  };

  await save(records(0, 60, "before"), 0);
  await within(waitForDeferredIndexWorkToDrain(), "index work");
  await catchUpConnectionSearchWords(id, currentStorageGeneration());
  const before = await meta();
  assert.equal(before?.position, 60);
  const oldWords = String(before?.words).replace(POSTGRES_WORDS_SUFFIX, "");
  await postgresQuery("UPDATE lexical_search_index SET document = to_tsvector('simple', value)");
  await postgresQuery("UPDATE lexical_search_meta SET fields_fingerprint = $1 WHERE connector_instance_id = $2", [
    oldWords,
    id,
  ]);
  assert.equal((await wrongWords()).length, 60);

  let during: unknown;
  __setLexicalWordsUpgradePhaseHookForTest(async (phase) => {
    if (phase !== "page-read" || during) {
      return;
    }
    // The walk has read the old rows and not yet written them. This batch changes ten of them and adds fifty.
    await save(records(50, 110, "during"), 1);
    await within(waitForDeferredIndexWorkToDrain(), "index work beside the walk");
    // As after a batch over the limit, whose words only this pass finds.
    await catchUpConnectionSearchWords(id, currentStorageGeneration());
    during = await meta();
  });
  const walkLocks = await getPostgresPool().connect();
  try {
    await upgradeLexicalWords({
      generation: currentStorageGeneration(),
      log: () => undefined,
      scope: systemScope("test"),
      signal: null,
    });
    assert.deepEqual(during, { position: 60, words: oldWords }, "the position waits for the stream's own pass");
    assert.deepEqual(await meta(), { position: 60, words: before?.words });
    assert.deepEqual(await wrongWords(), []);
    // What the walk locks: rows of the index and, at its end, the saved positions. A save must not wait for them.
    await walkLocks.query("BEGIN");
    await walkLocks.query("SELECT 1 FROM lexical_search_index FOR UPDATE");
    await walkLocks.query("SELECT 1 FROM lexical_search_meta FOR UPDATE");
    await save(records(100, 160, "locked"), 2);
  } finally {
    __setLexicalWordsUpgradePhaseHookForTest(null);
    await walkLocks.query("ROLLBACK");
    walkLocks.release();
  }
  await within(waitForDeferredIndexWorkToDrain(), "index work after the walk");
  assert.equal(await isSearchIndexScopeDirty({ connectorInstanceId: id, stream: "messages" }), true);
  await catchUpConnectionSearchWords(id, currentStorageGeneration());
  assert.deepEqual(await meta(), { position: await driver.versions(id), words: before?.words });
  assert.deepEqual(await wrongWords(), []);
  await runSerial(["0/before", "55/during", "105/locked"], async (expected) => {
    const [number, path] = expected.split("/");
    assert.equal((await driver.lexical(id, `key-${number}`))[0]?.text, `https://example.org/${path}/${number}`);
  });
}

async function issueOwnerToken(asUrl: string): Promise<string> {
  const form = async (path: string, fields: Record<string, string>): Promise<Record<string, unknown>> => {
    const response = await fetch(`${asUrl}${path}`, { body: new URLSearchParams(fields), method: "POST" });
    const text = await response.text();
    return path === "/device/approve" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const started = await form("/oauth/device_authorization", { client_id: "pdpp_cli" });
  await form("/device/approve", { subject_id: "owner_local", user_code: stringField(started, "user_code") });
  const issued = await form("/oauth/token", {
    client_id: "pdpp_cli",
    device_code: stringField(started, "device_code"),
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  return stringField(issued, "access_token");
}

function hostedIngest(driver: Driver, device: EnrolledDevice, ownerToken: string, records: readonly DeviceRecord[]) {
  const query = new URLSearchParams({
    connector_id: device.connector_id,
    connector_instance_id: device.connector_instance_id,
  });
  return fetch(`${driver.rsUrl}/v1/ingest/messages?${query}`, {
    body: records.map(({ record_key: key, ...record }) => JSON.stringify({ key, ...record })).join("\n"),
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
    method: "POST",
  });
}

// PostgreSQL jsonb refuses a NUL and half of a surrogate pair; SQLite stores both. A source can hold either.
async function runUnstorableTextOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "unstorable-text");
  const ownerToken = await issueOwnerToken(driver.asUrl);
  const send = {
    device: async (records: DeviceRecord[]) => {
      const response = await driver.ingest(device, batch(device, nextId("unstorable"), records));
      assert.equal(response.status, 201, JSON.stringify(response.body));
    },
    hosted: async (records: DeviceRecord[]) => {
      const response = await hostedIngest(driver, device, ownerToken, records);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.equal((JSON.parse(body) as Record<string, unknown>).records_rejected, 0, body);
    },
  };
  await runSerial(["device", "hosted"] as const, async (route) => {
    const key = `${route}-key\u0000`;
    const storedKey = `${route}-key\uFFFD`;
    const records = [
      deviceRecord(`${route}-before`, "before"),
      deviceRecord(key, "nul \u0000, half \ud83d, other half \ude00, whole \u{1F600}", {
        nested: { count: 2, empty: null, list: ["ok", "\ud83d"], "name\u0000": true },
      }),
      deviceRecord(`${route}-after`, "after"),
    ];
    await send[route](records);
    await send[route](records);

    // Two halves would become one key: such a record is refused, on either route, and the next one is stored.
    const afterBroken = `${route}-after-broken`;
    const broken = [deviceRecord("\ud83d", "first"), deviceRecord("\ude00", "second"), deviceRecord(afterBroken, "third")];
    if (route === "device") {
      await send.device(broken);
    } else {
      const answer = (await (await hostedIngest(driver, device, ownerToken, broken)).json()) as Record<string, unknown>;
      assert.equal(answer.records_rejected, 2);
    }
    assert.ok(!(await driver.record(device.connector_instance_id, "\uFFFD")), `${route}: no broken key is stored`);
    assert.ok(await driver.record(device.connector_instance_id, afterBroken));

    assert.deepEqual(
      (await driver.record(device.connector_instance_id, storedKey))?.record_json,
      {
        ...records[1]?.data,
        content: "nul \uFFFD, half \uFFFD, other half \uFFFD, whole \u{1F600}",
        id: storedKey,
        nested: { count: 2, empty: null, list: ["ok", "\uFFFD"], "name\uFFFD": true },
        session_id: `session-${storedKey}`,
      },
      `${route}: only the broken characters are replaced`
    );
    await runSerial([`${route}-before`, storedKey, `${route}-after`], async (stored) => {
      assert.equal(
        await driver.changes(device.connector_instance_id, stored),
        1,
        `${route}: sending ${JSON.stringify(stored)} again is not a new version`
      );
    });
  });

  const client = new LocalDeviceClient({
    baseUrl: driver.asUrl,
    deviceId: device.device_id,
    deviceToken: device.device_token,
  });
  await client.putSourceInstanceState({
    sourceInstanceId: device.source_instance_id,
    state: { messages: { after: "title \ud83d", page: 3 } },
  });
  const saved = await client.getSourceInstanceState({ sourceInstanceId: device.source_instance_id });
  assert.deepEqual(saved.state.messages, { after: "title \uFFFD", page: 3 }, "the position is saved");
}

async function runRefusedRecordOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "refused-record");
  const client = new LocalDeviceClient({
    baseUrl: driver.asUrl,
    deviceId: device.device_id,
    deviceToken: device.device_token,
  });
  const refused = deviceRecord("refused", "kept as a receipt", { fields: { id: "another-id" } });
  const mixed = batch(device, nextId("mixed"), [
    deviceRecord("good-before", "before"),
    refused,
    deviceRecord("good-after", "after"),
  ]);
  const receipt = await client.ingestBatch(mixed as Parameters<typeof client.ingestBatch>[0]);
  assert.equal(receipt.accepted_record_count, 2);
  assert.equal(receipt.rejected_record_count, 1);
  assert.ok(await driver.record(device.connector_instance_id, "good-before"));
  assert.ok(await driver.record(device.connector_instance_id, "good-after"));
  assert.equal(await driver.record(device.connector_instance_id, "refused"), null);

  const replay = await driver.ingest(device, mixed);
  assert.equal(replay.status, 201);
  assert.equal(bodyOf(replay).rejected_record_count, 1, "a replay answers the same");

  // The same record in a later batch, alone: the queue still moves, and the receipt is not duplicated.
  const alone = await driver.ingest(device, batch(device, nextId("alone"), [refused], 2));
  assert.equal(alone.status, 201, JSON.stringify(alone.body));
  assert.equal(bodyOf(alone).accepted_record_count, 0);
  assert.equal(bodyOf(alone).rejected_record_count, 1);

  const ownerToken = await issueOwnerToken(driver.asUrl);
  const listed = await fetch(
    `${driver.asUrl}/_ref/connections/${encodeURIComponent(device.connector_instance_id)}/record-rejections`,
    { headers: { Accept: "application/json", Authorization: `Bearer ${ownerToken}` } }
  );
  const rejections = (await listed.json()) as { data: Record<string, unknown>[] };
  assert.equal(listed.status, 200, JSON.stringify(rejections));
  assert.deepEqual(
    rejections.data.map(({ reason_code, stream }) => ({ reason_code, stream })),
    [{ reason_code: "invalid_record_identity", stream: "messages" }],
    "the person can see the refused record"
  );
}

/**
 * A connector update gives a photo a new key and sends a delete of the old one that names the new one. The old one goes
 * only when the new one is stored, and an incomplete copy never replaces a whole one: as for a sync on the server.
 */
async function runReplacedRecordOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "replaced-record");
  const id = device.connector_instance_id;
  const contentOf = async (key: string) => {
    const row = await driver.record(id, key);
    return row && !row.deleted ? row.record_json.content : null;
  };
  const send = async (name: string, records: unknown[], seq: number) => {
    const response = await driver.ingest(device, batch(device, nextId(name), records, seq));
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await waitForDeferredIndexWorkToDrain();
  };
  const state = await fetch(
    `${driver.asUrl}/_ref/device-exporters/${device.device_id}/source-instances/${device.source_instance_id}/state`,
    { headers: authHeaders(device.device_token) }
  );
  const { protocol_capabilities: abilities } = (await state.json()) as { protocol_capabilities: string[] };
  assert.ok(abilities.includes("CONDITIONAL_RECORDS"));

  await send("before", [deviceRecord("old", "old form"), deviceRecord("whole", "whole copy")], 1);
  const oldIsReplaced = { ...deviceRecord("old", null, { op: "delete" }), replaced_by: ["new"] };
  const others = Array.from({ length: 9 }, (_, index) => deviceRecord(`other-${index}`, `other ${index}`));

  // The new form is refused: its data names another record.
  await send("refused", [
    ...others,
    deviceRecord("new", "new form", { fields: { id: "another-id" } }),
    oldIsReplaced,
    { ...deviceRecord("whole", "part"), only_if_absent: true },
    { ...deviceRecord("first-copy", "part"), only_if_absent: true },
  ], 2);
  assert.equal(await contentOf("new"), null);
  assert.equal(await contentOf("old"), "old form", "the only copy stays");
  assert.ok((await driver.lexical(id, "old")).length > 0, "and is still found");
  assert.equal(await contentOf("whole"), "whole copy", "an incomplete copy does not replace it");
  assert.equal(await contentOf("first-copy"), "part", "it is stored where there is none");
  assert.equal(await contentOf("other-8"), "other 8");

  await send("stored", [deviceRecord("new", "new form"), oldIsReplaced], 3);
  assert.equal(await contentOf("new"), "new form");
  assert.equal(await contentOf("old"), null, "the double is gone");
  assert.equal((await driver.lexical(id, "old")).length, 0);
}

/** A record without a key, or without data, is refused alone and kept as it came. */
async function runIncompleteRecordOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "incomplete-record");
  const without = (record: DeviceRecord, field: string) =>
    Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));
  const damaged = [
    without(deviceRecord("no-key", "without a key"), "record_key"),
    { ...deviceRecord("null-key", "null key"), record_key: null },
    without(deviceRecord("no-data", ""), "data"),
    { ...deviceRecord("null-data", ""), data: null },
    { ...deviceRecord("null-data-delete", ""), data: null, op: "delete" },
  ];
  const sent = [deviceRecord("good-before", "before"), ...damaged, deviceRecord("good-after", "after")];
  const response = await driver.ingest(device, batch(device, nextId("incomplete"), sent));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(
    [bodyOf(response).accepted_record_count, bodyOf(response).rejected_record_count],
    [2, damaged.length]
  );
  const id = device.connector_instance_id;
  assert.ok(await driver.record(id, "good-before"));
  assert.ok(await driver.record(id, "good-after"));
  assert.equal(await driver.versions(id), 2, "nothing else is stored");
  const { items } = await createRecordRejectionStore().list({ connectorInstanceId: id, limit: 100, ownerSubjectId: "owner_local" });
  assert.equal(items.length, damaged.length, "each one has a receipt");
  const { source } = await driver.diagnosticsSnapshot(device, device.source_instance_id);
  assert.deepEqual([source.accepted_record_count, source.rejected_record_count], [2, damaged.length], "the source shows both counts");
}

/**
 * A connector update changes the key field of `messages` while a batch is half saved. The usable records are then
 * others than the ones the saved prefix counted, so the next attempt starts again.
 */
async function resendAfterKeyChange(
  driver: Driver,
  name: string,
  records: DeviceRecord[],
  {
    between = async () => undefined,
    stopAfter,
    stopAgainAfter,
  }: {
    between?: (device: EnrolledDevice) => Promise<void>;
    stopAfter: number;
    /** Stop the restarted attempt too, after this many saves. */
    stopAgainAfter?: number;
  }
): Promise<{ answer: Record<string, unknown>; device: EnrolledDevice; savesOfRestart: number; told: number[] }> {
  const declareThread: ManifestMutation = (messages) => {
    messages.schema.properties.thread = { type: "string" };
  };
  const device = await enrollConfiguredDevice(driver, name, declareThread);
  const told: number[] = [];
  setClientEventEnqueueHook((changes: ClientEventNotification[]) => {
    const own = changes.filter((change) => change.connectorInstanceId === device.connector_instance_id);
    told.push(...notificationVersions(own));
  });
  const request = batch(device, nextId("key-change"), records);
  let saved = 0;
  __setDeviceIngestPhaseFaultHookForTest((point: string) => {
    if (point === "after-durable-record") {
      saved += 1;
      if (saved === stopAfter) {
        throw new Error("deterministic stop");
      }
    }
  });
  assert.equal((await driver.ingest(device, request)).status, 503);
  await between(device);
  await configureMessagesManifest(driver, (messages, manifest) => {
    declareThread(messages, manifest);
    messages.primary_key = ["thread"];
  });
  if (stopAgainAfter !== undefined) {
    saved = stopAfter - stopAgainAfter;
    assert.equal((await driver.ingest(device, request)).status, 503);
  }
  const response = await driver.ingest(device, request);
  __setDeviceIngestPhaseFaultHookForTest(null);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal((await driver.ingest(device, request)).status, 201, "an accepted batch replays");
  return { answer: bodyOf(response), device, savesOfRestart: saved - stopAfter, told };
}

/** Usable while `id` is the key field, while `thread` is, or both. */
function recordKeyedBy(key: string, fields: { id?: string; thread?: string }): DeviceRecord {
  return deviceRecord(key, `text ${key}`, { fields: { id: "another", thread: "another", ...fields } });
}

async function runMoreRecordsUsableAfterUpdateOracle(driver: Driver): Promise<void> {
  const both = (key: string) => recordKeyedBy(key, { id: key, thread: key });
  const records = [both("first"), both("removed"), recordKeyedBy("late", { thread: "late" }), both("last")];
  const { answer, device, told } = await resendAfterKeyChange(driver, "more-usable", records, {
    between: async (target) => {
      await deleteRecord(driver.target(target.connector_instance_id), "messages", "removed");
    },
    stopAfter: 2,
  });
  const id = device.connector_instance_id;
  assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [4, 0]);
  assert.equal(await driver.changes(id, "first"), 1, "a record that was saved before gets no new version");
  assert.equal((await driver.record(id, "removed"))?.deleted, true, "a record that its owner deleted stays deleted");
  assert.ok(await driver.record(id, "late"));
  assert.ok(await driver.record(id, "last"));
  assert.deepEqual(told, [1, 2, 4, 5], "each save is announced once; version 3 is the owner's delete");
}

/** The owner clears the stream while a batch is half saved: what was saved and cleared does not come back. */
async function runClearedStreamStaysClearedOracle(driver: Driver): Promise<void> {
  const both = (key: string) => recordKeyedBy(key, { id: key, thread: key });
  const early = Array.from({ length: 20 }, (_, index) => `saved-${index}`);
  const rest = Array.from({ length: 100 }, (_, index) => `later-${index}`);
  const grouped = driver.kind === "postgres";
  const saved = grouped ? [...early, ...rest.slice(0, 80)] : early;
  const { answer, device } = await resendAfterKeyChange(
    driver,
    "cleared-stream",
    [recordKeyedBy("late", { thread: "late" }), ...early.map(both), ...rest.map(both)],
    {
      between: async (target) => {
        await deleteAllRecords(driver.target(target.connector_instance_id), "messages");
      },
      stopAfter: grouped ? 1 : saved.length,
      stopAgainAfter: 1,
    }
  );
  const id = device.connector_instance_id;
  assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [121, 0]);
  const stored = await Promise.all([...early, ...rest].map(async (key) => ((await driver.record(id, key)) ? key : null)));
  assert.deepEqual(
    stored.filter((key) => key !== null),
    rest.filter((key) => !saved.includes(key)),
    "only the records that were not saved before the clear are stored"
  );
  assert.ok(await driver.record(id, "late"), "a record that was refused before is saved, not lost");
}

/** Without a refused record the list stays the same: the retry goes on, and a newer copy of a saved record stays. */
async function runSameRecordsUsableAfterUpdateOracle(driver: Driver): Promise<void> {
  const records = ["first", "middle", "last"].map((key) => recordKeyedBy(key, { id: key, thread: key }));
  const { answer, device, told } = await resendAfterKeyChange(driver, "same-usable", records, {
    between: async (target) => {
      const newer = directRecord("first", "newer text", { fields: { id: "first", thread: "first" } });
      await ingestRecord(driver.target(target.connector_instance_id), newer);
    },
    stopAfter: 1,
  });
  assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [3, 0]);
  const first = await driver.record(device.connector_instance_id, "first");
  assert.equal(first?.record_json.content, "newer text", "the older copy is not saved over it");
  assert.deepEqual(told, [1, 2, 3, 4]);
}

/** One subscribed app and a batch of a hundred: each change is queued once, and pages keep their connections. */
async function runGroupAnnouncementOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "group-announced");
  const now = new Date().toISOString();
  const subscription = nextId("sub");
  await getDefaultClientEventSubscriptionStore().insertSubscription({
    authority_kind: "trusted_owner_agent",
    callback_url: "https://127.0.0.1:9/hook",
    client_id: "agent",
    created_at: now,
    disabled_at: null,
    disabled_reason: null,
    grant_id: null,
    scope_json: JSON.stringify({ streams: [{ name: "*" }] }),
    secret_hash: "hash",
    secret_text: "text",
    status: "active",
    subject_id: "owner_local",
    subscription_id: subscription,
    updated_at: now,
    verification_challenge: null,
  });
  let lookups = 0;
  let queueing = 0;
  let most = 0;
  let restore = () => undefined as void;
  if (driver.kind === "postgres") {
    const pool = getPostgresPool() as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = pool;
    pool.query = async (...args) => {
      const text = String(args[0]);
      const queues = text.includes("INSERT INTO client_event_queue");
      lookups += /FROM client_event_subscriptions\s+WHERE status = 'active'/.test(text) ? 1 : 0;
      queueing += queues ? 1 : 0;
      most = Math.max(most, queueing);
      try {
        return await query.apply(pool, args);
      } finally {
        queueing -= queues ? 1 : 0;
      }
    };
    restore = () => {
      pool.query = query;
    };
  }
  const queued = async () =>
    driver.kind === "postgres"
      ? Number(
          (await postgresQuery("SELECT COUNT(*) AS n FROM client_event_queue WHERE subscription_id = $1", [subscription]))
            .rows[0]?.n
        )
      : Number(
          getDb().prepare("SELECT COUNT(*) AS n FROM client_event_queue WHERE subscription_id = ?").get(subscription)?.n
        );
  try {
    const records = Array.from({ length: 100 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
    assert.equal((await driver.ingest(device, batch(device, nextId("announced"), records))).status, 201);
    const until = Date.now() + 10_000;
    while ((await queued()) < records.length && Date.now() < until) {
      // biome-ignore lint/performance/noAwaitInLoops: polls until the last single save is announced.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(await queued(), records.length, "each change is queued once");
    if (driver.kind === "postgres") {
      assert.equal(lookups, 1, "the subscriptions are read once for the group");
      assert.equal(most, 1, "the notices are queued one after another");
    }
  } finally {
    restore();
  }
}

/** Approves an app for these records of `messages` as its owner does, and returns the grant's id. */
async function approveAppForRecords(driver: Driver, resources: string[]): Promise<string> {
  const post = async (path: string, body: JsonRecord) => {
    const response = await postJson(`${driver.asUrl}${path}`, body, { Accept: "application/json" });
    assert.ok(response.status < 300, `${path}: ${JSON.stringify(response.body)}`);
    return response.body as JsonRecord;
  };
  const manifest = (await driver.manifest()) as { source_declaration?: { source?: { id?: string } } };
  const { request_uri } = await post("/oauth/par", {
    authorization_details: [
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/analytics",
        purpose_description: "grouped notices",
        source: { id: manifest.source_declaration?.source?.id },
        streams: [{ fields: ["id"], name: "messages", resources }],
        type: "https://pdpp.dev/data-access",
      },
    ],
    client_id: "longview",
  });
  const { approval_review_revision } = await post("/consent/review", { request_uri, subject_id: "owner_local" });
  const approved = await post("/consent/approve", {
    approval_review_revision,
    confirm_reviewed_decision: "1",
    request_uri,
  });
  return stringField(approved, "grant_id");
}

/** An app that may read three records of a batch hears of those alone, and one notice that fails keeps no other back. */
async function runGroupAppNoticeOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "group-app-notice");
  const shown = ["key-3", "key-50", "key-97"];
  const grantId = await approveAppForRecords(driver, shown);
  const now = new Date().toISOString();
  const subscription = nextId("sub");
  await getDefaultClientEventSubscriptionStore().insertSubscription({
    authority_kind: "client_grant",
    callback_url: "https://127.0.0.1:9/hook",
    client_id: "longview",
    created_at: now,
    disabled_at: null,
    disabled_reason: null,
    grant_id: grantId,
    scope_json: JSON.stringify({
      source: { connector_id: device.connector_id },
      streams: [{ instance_ids: [device.connector_instance_id], name: "messages" }],
    }),
    secret_hash: "hash",
    secret_text: "text",
    status: "active",
    subject_id: "owner_local",
    subscription_id: subscription,
    updated_at: now,
    verification_challenge: null,
  });
  const grouped = driver.kind === "postgres";
  let grantReads = 0;
  let failures = 0;
  let restore = () => undefined as void;
  if (grouped) {
    const pool = getPostgresPool() as unknown as { query: (...args: unknown[]) => Promise<unknown> };
    const { query } = pool;
    pool.query = async (...args) => {
      const text = String(args[0]);
      grantReads += /FROM grants WHERE grant_id/.test(text) ? 1 : 0;
      if (failures === 0 && text.includes("INSERT INTO client_event_queue")) {
        failures += 1;
        throw new Error("deterministic queue failure");
      }
      return await query.apply(pool, args);
    };
    restore = () => {
      pool.query = query;
    };
  }
  const payloads = async (): Promise<JsonRecord[]> => {
    const rows = grouped
      ? (await postgresQuery("SELECT payload_json::text AS payload FROM client_event_queue WHERE subscription_id = $1", [subscription])).rows
      : getDb().prepare("SELECT payload_json AS payload FROM client_event_queue WHERE subscription_id = ?").all(subscription);
    return rows.map((row) => JSON.parse(String((row as Row).payload)) as JsonRecord);
  };
  const expected = grouped ? shown.length - 1 : shown.length;
  try {
    const records = Array.from({ length: 100 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
    assert.equal((await driver.ingest(device, batch(device, nextId("app-notice"), records))).status, 201);
    const until = Date.now() + 10_000;
    while ((await payloads()).length < expected && Date.now() < until) {
      // biome-ignore lint/performance/noAwaitInLoops: polls until the last single save is announced.
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const notices = await payloads();
    assert.equal(notices.length, expected);
    for (const notice of notices) {
      const data = notice.data as JsonRecord;
      assert.deepEqual(Object.keys(data).sort(), ["change_count_hint", "changes_since", "connection_id", "stream", "subscription_id"]);
      assert.match(String(data.connection_id), /^inst_v1_/, "the app's own name for the account");
      assert.match(String(notice.time), /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/, "the hour, and nothing finer");
      const text = JSON.stringify(notice);
      assert.equal(text.includes(device.connector_instance_id), false, "no stored id");
      assert.doesNotMatch(text, /key-\d|text \d/, "nothing of the record");
    }
    if (grouped) {
      assert.equal(grantReads, 1, "the grant is read once for the group");
    }
  } finally {
    restore();
  }
}

/** The sweep gives a model that is down a few texts, not a page of them. */
async function runModelDownOracle(driver: Driver): Promise<void> {
  const device = await enrollConfiguredDevice(driver, "model-down");
  driver.setEmbeddingHook(() => Promise.reject(new Error("deterministic model failure")));
  try {
    const records = Array.from({ length: 60 }, (_, index) => deviceRecord(`key-${index}`, `text ${index}`));
    assert.equal((await driver.ingest(device, batch(device, nextId("model-down"), records))).status, 201);
    await within(waitForDeferredIndexWorkToDrain(30_000), "index work", 30_000);
    const before = driver.embeddingCalls();
    await runSearchIndexDirtyReconcileRound({ maxDurationMs: 5000, pageSize: 100 });
    const asked = driver.embeddingCalls() - before;
    assert.ok(asked >= 1 && asked <= 4, `the sweep asked the model ${asked} times`);
  } finally {
    driver.setEmbeddingHook(null);
  }
}

/** The same with more records than one group holds: they are saved in groups again, and each has one version. */
async function runMoreRecordsUsableInGroupsOracle(driver: Driver): Promise<void> {
  const both = (index: number) => recordKeyedBy(`key-${index}`, { id: `key-${index}`, thread: `key-${index}` });
  const records = Array.from({ length: 120 }, (_, index) => both(index));
  records.splice(50, 0, recordKeyedBy("late", { thread: "late" }));
  const grouped = driver.kind === "postgres";
  const { answer, device, savesOfRestart, told } = await resendAfterKeyChange(driver, "more-usable-group", records, {
    between: async (target) => {
      await deleteRecord(driver.target(target.connector_instance_id), "messages", "key-10");
    },
    stopAfter: grouped ? 1 : 100,
  });
  const id = device.connector_instance_id;
  assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [121, 0]);
  assert.equal(savesOfRestart, grouped ? 2 : 121, "the restarted batch is saved in groups");
  assert.equal((await driver.record(id, "key-10"))?.deleted, true, "a record that its owner deleted stays deleted");
  const versions = Array.from({ length: 122 }, (_, index) => index + 1);
  assert.equal(await driver.versions(id), versions.length);
  assert.deepEqual(told, versions.filter((version) => version !== 101), "each save is announced once, in order");
}

/**
 * Two server processes: this one reserved the batch under the old manifest and saves late; the other has restarted the
 * batch under the new one. The late save is undone, or its prefix would hide the record that became usable.
 */
async function runLateSaveAfterRestartOracle(driver: Driver): Promise<void> {
  const declareThread: ManifestMutation = (messages) => {
    messages.schema.properties.thread = { type: "string" };
  };
  const device = await enrollConfiguredDevice(driver, "late-save", declareThread);
  const id = device.connector_instance_id;
  const records = Array.from({ length: 100 }, (_, index) =>
    recordKeyedBy(`key-${index}`, { id: `key-${index}`, thread: `key-${index}` })
  );
  records.splice(50, 0, recordKeyedBy("late", { thread: "late" }));
  const request = batch(device, nextId("late-save"), records);
  const reserved = deferred();
  const goOn = deferred();
  __setDeviceIngestPhaseFaultHookForTest(async (point: string) => {
    if (point === "after-reservation") {
      reserved.resolve();
      await goOn.promise;
    }
  });
  const late = driver.ingest(device, request);
  try {
    await within(reserved.promise, "the reservation");
    await configureMessagesManifest(driver, (messages, manifest) => {
      declareThread(messages, manifest);
      messages.primary_key = ["thread"];
    });
    const row = mustExist(await driver.outcome(device, request.batch_id), "the reserved batch");
    const store = driver.kind === "postgres" ? createPostgresDeviceExporterStore() : createSqliteDeviceExporterStore();
    await store.refreshProcessingAttemptContext({
      batchId: request.batch_id,
      batchSeq: request.batch_seq,
      bodyHash: request.body_hash,
      connectorId: device.connector_id,
      connectorInstanceId: id,
      deviceId: device.device_id,
      manifestFingerprint: fingerprintDeviceAttemptManifest(await driver.manifest()),
      recordCount: records.length,
      refusedPositions: [],
      semanticCapabilityIdentity: row.semantic_capability_identity,
      sourceInstanceId: device.source_instance_id,
      submittedCount: records.length,
    });
  } finally {
    __setDeviceIngestPhaseFaultHookForTest(null);
    goOn.resolve();
  }
  const refused = await late;
  assert.equal(refused.status, 503);
  assert.equal(errorCode(refused), "device_ingest_retryable");
  assert.equal(await driver.versions(id), 0, "the late records are rolled back");
  assert.equal(Number((await driver.outcome(device, request.batch_id))?.durable_prefix_count), 0);

  const response = await driver.ingest(device, request);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(bodyOf(response).accepted_record_count, records.length);
  assert.equal(await driver.versions(id), records.length, "each record is saved once");
  assert.ok(await driver.record(id, "late"), "the record that became usable is not hidden");
}

/** The declaration changes while a batch waits between its reservation and its first save: nothing is saved by the old one. */
async function runDeclarationChangeAfterReservationOracle(driver: Driver): Promise<void> {
  const changes: [string, ManifestMutation][] = [
    ["keeps first copies", (messages) => {
      messages.semantics = "append_only";
    }],
    ["loses the stream", (messages, manifest) => {
      manifest.streams = manifest.streams.filter((stream) => stream !== messages);
      // What is left may not refer to it.
      Reflect.deleteProperty(manifest, "profiles");
      for (const stream of manifest.streams) {
        Reflect.deleteProperty(stream.query ?? {}, "expand");
        Reflect.deleteProperty(stream, "relationships");
      }
    }],
  ];
  for (const count of [1, 20]) {
    for (const [name, change] of changes) {
      // biome-ignore-start lint/performance/noAwaitInLoops: each case changes the one stored declaration.
      const device = await enrollConfiguredDevice(driver, `declaration-${count}-${name}`);
      const id = device.connector_instance_id;
      const send = (text: string) => Array.from({ length: count }, (_, index) => deviceRecord(`key-${index}`, text));
      assert.equal((await driver.ingest(device, batch(device, nextId("declaration"), send("first")))).status, 201);
      const before = structuredClone(await driver.manifest()) as ConnectorManifestMutable;
      const after = structuredClone(before);
      change(mustExist(after.streams.find((stream) => stream.name === "messages"), "messages"), after);
      const request = batch(device, nextId("declaration"), send("second"), 2);
      let changed = false;
      __setDeviceIngestPhaseFaultHookForTest(async (point: string) => {
        if (point === "after-reservation" && !changed) {
          await driver.registerManifest(withReauthoredFixtureDeclaration(after));
          changed = true;
        }
      });
      const label = `${name}, ${count} records`;
      try {
        const refused = await driver.ingest(device, request);
        assert.equal(changed, true, label);
        assert.equal(refused.status, 503, label);
        assert.equal(errorCode(refused), "device_ingest_retryable");
      } finally {
        __setDeviceIngestPhaseFaultHookForTest(null);
      }
      const unchanged = async () => {
        assert.equal(await driver.versions(id), count, label);
        assert.equal((await driver.record(id, "key-0"))?.record_json.content, "first", label);
      };
      await unchanged();
      assert.equal(Number((await driver.outcome(device, request.batch_id))?.durable_prefix_count), 0, label);

      const replay = await driver.ingest(device, request);
      if (name === "loses the stream") {
        assert.equal(replay.status, 400, label);
        assert.equal(errorCode(replay), "invalid_request");
      } else {
        assert.equal(replay.status, 201, JSON.stringify(replay.body));
        assert.equal(bodyOf(replay).conflicting_record_count, count, label);
      }
      await unchanged();
      await driver.registerManifest(withReauthoredFixtureDeclaration(before));
      // biome-ignore-end lint/performance/noAwaitInLoops: each case changes the one stored declaration.
    }
  }
}

async function runOtherRecordsUsableAfterUpdateOracle(driver: Driver): Promise<void> {
  const records = [
    recordKeyedBy("early", { id: "early" }),
    recordKeyedBy("late", { thread: "late" }),
    recordKeyedBy("last", { id: "last", thread: "last" }),
  ];
  const { answer, device, told } = await resendAfterKeyChange(driver, "other-usable", records, { stopAfter: 1 });
  const id = device.connector_instance_id;
  assert.deepEqual([answer.accepted_record_count, answer.rejected_record_count], [2, 1]);
  assert.ok(await driver.record(id, "late"), "the record that became usable is not skipped");
  assert.ok(await driver.record(id, "last"));
  assert.equal(await driver.changes(id, "early"), 1);
  assert.deepEqual(told, [1, 2, 3], "each record is announced once");
}

const ORACLES: [string, (driver: Driver) => Promise<void>][] = [
  ["phase fault/resume matrix", runPhaseFaultMatrix],
  ["full durable prefix settles under an expired deadline", runFullPrefixDeadlineOracle],
  ["device ack ignores held semantic index capacity", runDeviceAckWhileSemanticCapacityHeldOracle],
  ["failed batch attempts are logged server-side", runAttemptFailureServerLogOracle],
  ["simultaneous identity matrix", runConcurrentIdentityOracle],
  ["duplicate and newer writer matrix", runDuplicateAndNewerWriterOracle],
  ["derived repair and canonical records", runRepairAndCanonicalOracle],
  ["stranded processing diagnostics", runStrandedDiagnosticsOracle],
  ["registration/backfill ordering", runManifestRegistrationOracle],
  ["device/direct writer collision matrix", runWriterCollisionOracle],
  ["version-CAS stale-overwrite adversarial matrix", runVersionCasOracle],
  ["a damaged record in a long batch", runGroupDamagedRecordOracle],
  ["an append-only stream in a long batch", runGroupAppendOnlyOracle],
  ["words over the limit are found at once and meanings after a sweep", runSearchBacklogOracle],
  ["text the database cannot hold", runUnstorableTextOracle],
  ["one refused record does not stop its neighbours", runRefusedRecordOracle],
  ["an update makes more records of a half saved batch usable", runMoreRecordsUsableAfterUpdateOracle],
  ["an update makes more records of a half saved long batch usable", runMoreRecordsUsableInGroupsOracle],
  ["a cleared stream stays cleared when a half saved batch starts again", runClearedStreamStaysClearedOracle],
  ["a record without a key or data does not stop its neighbours", runIncompleteRecordOracle],
  ["a replaced record goes only when the new one is stored", runReplacedRecordOracle],
  ["an update leaves the same records of a half saved batch usable", runSameRecordsUsableAfterUpdateOracle],
  ["a long batch is announced with one read of the subscriptions", runGroupAnnouncementOracle],
  ["an app hears of a long batch only what its grant shows", runGroupAppNoticeOracle],
  ["a model that is down ends a page of the sweep", runModelDownOracle],
  ["a late save cannot move the prefix of a restarted batch", runLateSaveAfterRestartOracle],
  ["a declaration that changes after the reservation", runDeclarationChangeAfterReservationOracle],
  ["an update makes other records of a half saved batch usable", runOtherRecordsUsableAfterUpdateOracle],
];

for (const [name, oracle] of ORACLES) {
  test(`SQLite device-ingest conformance: ${name}`, async () => {
    await withBackend("sqlite", oracle);
  });
  test(`PostgreSQL device-ingest conformance: ${name}`, {
    skip: !DEDICATED_POSTGRES_URL,
  }, async () => {
    await withBackend("postgres", oracle);
  });
}

test("PostgreSQL device-ingest conformance: a long batch stores what the same records store one by one", {
  skip: !DEDICATED_POSTGRES_URL,
}, async () => {
  await withBackend("postgres", runGroupEqualsOneByOneOracle);
});

test("PostgreSQL device-ingest conformance: batches saved while an update replaces the search words", {
  skip: !DEDICATED_POSTGRES_URL,
}, async () => {
  await withBackend("postgres", runBatchDuringWordsUpgradeOracle);
});

test("PostgreSQL device-ingest conformance: a long batch that meets a deadlock saves each record once", {
  skip: !DEDICATED_POSTGRES_URL,
}, async () => {
  await withBackend("postgres", runGroupDeadlockOracle);
});
