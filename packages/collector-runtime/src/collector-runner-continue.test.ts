// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { CollectorRunConfig, CollectorRunResult } from "./collector-runner.ts";
import { runCollectorConnector } from "./collector-runner.ts";
import { buildLocalDeviceRecordEnvelope } from "./local-device-envelope.ts";
import { buildLocalDeviceOutboxId, LocalDeviceOutbox } from "./local-device-outbox.ts";

const CONNECTOR_ID = "fixture-history";
const SOURCE_ID = "src-history";
const LIMIT = 3;
/** Failed sends retry at once and give up at once, so no test waits for a backoff. */
const POLICY = {
  maxDrainDurationMs: 2000,
  maxEnqueuedBatchesPerRun: LIMIT,
  maxRetryAfterMs: 1,
  retryBackoffMs: 1,
};
const EXECUTION_ROOT = join(import.meta.dirname, "..");

interface SourceRecord {
  /** Emitted, as a real connector does, only when START lists CONDITIONAL_RECORDS. */
  conditions?: { only_if_absent?: true; replaced_by?: string[] };
  data?: Record<string, unknown>;
  key: string;
  op?: "delete";
}

interface SentRecord extends SourceRecord {
  only_if_absent?: true;
  record_key: string;
  replaced_by?: string[];
  stream: string;
}

/**
 * Emits the source file in order with a fresh `emitted_at` for every record, as
 * a real connector does; `{"$now": true}` stands for a value that differs in
 * every run. STATE comes only at the end. With `coverage` it also reports that
 * it collected everything.
 */
const CONNECTOR_SCRIPT = `
import { readFileSync } from "node:fs";
const [, , sourcePath, killAfter, coverage] = process.argv;
// The driver names itself. Once it is dead, ppid is whatever adopted this process: never kill that.
const driver = Number(process.env.TEST_COLLECTOR_DRIVER_PID);
const killDriver = () => {
  if (driver > 1 && process.ppid === driver) process.kill(driver, "SIGKILL");
};
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.stdin.once("data", (chunk) => {
  const start = JSON.parse(String(chunk).split("\\n")[0]);
  const conditional = start.protocol_capabilities?.includes("CONDITIONAL_RECORDS");
  const records = JSON.parse(readFileSync(sourcePath, "utf8")).filter((record) => conditional || !record.conditions);
  records.forEach((record, index) => {
    if (String(index) === killAfter) killDriver();
    const data = { ...record.data };
    if (data.read_at === "$now") data.read_at = process.hrtime.bigint().toString();
    write({
      type: "RECORD", stream: "messages", key: record.key, data,
      ...(record.op ? { op: record.op } : {}), ...record.conditions, emitted_at: new Date().toISOString(),
    });
  });
  write({ type: "STATE", stream: "messages", cursor: "end-of-history" });
  write({
    type: "DONE", status: "succeeded", records_emitted: records.length,
    ...(coverage ? { coverage: { version: 1, collection_scope: "unscoped", streams: [
      { stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] },
    ] } } : {}),
  });
});
`;

const DRIVER_SCRIPT = `
import { runCollectorConnector } from ${JSON.stringify(join(import.meta.dirname, "collector-runner.ts"))};
process.env.TEST_COLLECTOR_DRIVER_PID = String(process.pid);
await runCollectorConnector(JSON.parse(process.argv[2]));
`;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
}

function history(count: number): SourceRecord[] {
  return Array.from({ length: count }, (_, index) => ({ data: { text: `message ${index}` }, key: `m-${index}` }));
}

interface CoverageFact {
  runtime_accounting: { checkpoint_eligible: boolean; durable_admission: boolean };
  stream: string;
}

/** The streams a terminal record reports as not fully delivered. The server refuses a position for them in that record. */
function withheldStreams(commit: Record<string, unknown>): string[] {
  return (commit.terminal_facts as CoverageFact[])
    .filter((fact) => !fact.runtime_accounting.checkpoint_eligible)
    .map((fact) => fact.stream);
}

/** The server's answer for a source that is not active (`resolveAuthorizedDeviceSource`). */
const REMOVED_SOURCE = {
  error: {
    code: "permission_error",
    message: "source_instance_id is not authorized for an active connector instance",
    param: "source_instance_id",
    type: "permission_error",
  },
};

/** A server that keeps records and position, plus one collector install and one source. */
async function startFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "collector-continue-"));
  const queuePath = join(root, "outbox.sqlite");
  const connectorPath = join(root, "connector.mjs");
  const sourcePath = join(root, "source.json");
  const driverPath = join(root, "driver.mts");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);
  await writeFile(driverPath, DRIVER_SCRIPT);

  const server = {
    beforeIngest: null as ((apply: () => void) => void) | null,
    beforeCommit: null as ((apply: () => void) => void) | null,
    /** What the server lists with the state. An older server lists nothing, and drops the conditions of a record. */
    capabilities: null as string[] | null,
    commits: [] as Record<string, unknown>[],
    connectorInstanceId: "cin-1",
    gaps: new Set<string>(),
    heartbeats: [] as { outbox?: { backlog_open?: number }; records_pending?: number; status: string }[],
    ingestStatus: 201,
    peakPending: 0,
    records: new Map<string, Record<string, unknown>>(),
    /** How many records the server held each time it took a position. */
    recordsAtPosition: [] as number[],
    /** Refuses every batch that matches, as a server does with a batch it cannot accept. */
    refuseAlways: null as ((records: readonly SentRecord[]) => boolean) | null,
    /** Answers the first batch that matches with a server error, once. */
    refuseOnce: null as ((records: readonly SentRecord[]) => boolean) | null,
    /** Refuses every position that is sent in its own request. */
    refusePosition: false,
    /** Answers the start of a run with a server error. */
    refuseRunStart: false,
    /** Refuses every batch with this answer. */
    refusal: null as { body: unknown; status: number } | null,
    /** Answers every request as the server does while the person has removed this source. */
    removed: false,
    /** Requests answered while the source was removed. */
    askedWhileRemoved: 0,
    /** Each run it has registered, with the number it gave the run. */
    runNumbers: new Map<string, number>(),
    sent: [] as SentRecord[],
    state: {} as Record<string, unknown>,
    storageEpoch: null as number | null,
  };
  const takePosition = (state: unknown) => {
    if (Object.keys(state as Record<string, unknown>).length > 0) {
      server.recordsAtPosition.push(server.records.size);
      server.state = { ...server.state, ...(state as Record<string, unknown>) };
    }
  };
  const pendingBatches = () => {
    const db = new DatabaseSync(queuePath, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT count(*) AS n FROM local_device_outbox WHERE kind = 'record_batch' AND status != 'succeeded'")
        .get();
      return Number(row?.n);
    } finally {
      db.close();
    }
  };
  const http = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readJson(req);
    const answer = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (server.removed) {
      server.askedWhileRemoved += 1;
      answer(403, REMOVED_SOURCE);
      return;
    }
    if (url.endsWith("/state")) {
      if (req.method === "PUT") {
        if (server.refusePosition) {
          answer(400, { error: { code: "invalid_request" } });
          return;
        }
        takePosition(body.state);
      }
      answer(200, {
        connector_instance_id: server.connectorInstanceId,
        ...(server.capabilities ? { protocol_capabilities: server.capabilities } : {}),
        state: server.state,
      });
    } else if (url.endsWith("/heartbeat")) {
      server.heartbeats.push(body as unknown as (typeof server.heartbeats)[number]);
      answer(200, { status: "accepted" });
    } else if (url.includes("/ingest-batches")) {
      server.peakPending = Math.max(server.peakPending, pendingBatches());
      if (server.refusal) {
        answer(server.refusal.status, server.refusal.body);
        return;
      }
      if (server.ingestStatus !== 201) {
        answer(server.ingestStatus, { error: { code: "synthetic" } });
        return;
      }
      const records = body.records as SentRecord[];
      if (server.refuseAlways?.(records)) {
        answer(400, { error: { code: "invalid_request" } });
        return;
      }
      if (server.refuseOnce?.(records)) {
        server.refuseOnce = null;
        answer(500, { error: { code: "synthetic" } });
        return;
      }
      const apply = () => {
        for (const record of records) {
          server.sent.push(record);
          const kept =
            server.capabilities !== null &&
            ((record.replaced_by?.some((key) => !server.records.has(key)) ?? false) ||
              (record.only_if_absent === true && server.records.has(record.record_key)));
          if (kept) {
            continue;
          }
          if (record.op === "delete") {
            server.records.delete(record.record_key);
          } else {
            server.records.set(record.record_key, record.data ?? {});
          }
        }
      };
      (server.beforeIngest ?? ((store: () => void) => store()))(apply);
      answer(201, {
        accepted_record_count: records.length,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      });
    } else if (url.includes("/terminal-run-commits")) {
      if (withheldStreams(body).some((stream) => Object.hasOwn(body.state_delta as object, stream))) {
        answer(400, { error: { code: "invalid_request" } });
        return;
      }
      (server.beforeCommit ?? ((apply: () => void) => apply()))(() => {
        server.commits.push(body);
        takePosition(body.state_delta);
      });
      const { canonicalTerminalRunCommitEnvelope, hashCanonicalJson } = await import("./local-device-envelope.ts");
      answer(200, {
        commit_id: body.commit_id,
        envelope_hash: hashCanonicalJson(
          canonicalTerminalRunCommitEnvelope(
            body as unknown as Parameters<typeof canonicalTerminalRunCommitEnvelope>[0]
          )
        ),
        object: "device_terminal_run_commit",
        run_id: body.run_id,
        terminal_event_id: "event",
      });
    } else if (url.endsWith("/local-collector-gaps/recovered")) {
      server.gaps.delete(String(body.reason));
      answer(200, { object: "device_local_collector_gap", reason: body.reason, status: "recovered" });
    } else if (url.endsWith("/local-collector-gaps")) {
      server.gaps.add(String(body.reason));
      answer(201, { object: "device_local_collector_gap", reason: body.reason, status: "pending" });
    } else if (server.refuseRunStart && body.run_id) {
      answer(503, { error: { code: "synthetic" } });
    } else if (server.storageEpoch !== null && body.run_id) {
      if (!server.runNumbers.has(String(body.run_id))) {
        server.runNumbers.set(String(body.run_id), server.runNumbers.size + 1);
      }
      answer(200, {
        object: "device_run_start",
        run_id: body.run_id,
        run_sequence: server.runNumbers.get(String(body.run_id)),
        storage_epoch: server.storageEpoch,
      });
    } else {
      answer(404, { error: { code: "not_found" } });
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    http.closeAllConnections();
    http.close();
    await rm(root, { force: true, recursive: true });
  });

  const config = (connectorArgs: string[] = []): CollectorRunConfig => ({
    baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    batchSize: 1,
    connector: {
      args: [connectorPath, sourcePath, ...connectorArgs],
      command: process.execPath,
      connector_id: CONNECTOR_ID,
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: ["messages"],
    },
    deviceId: "device-1",
    deviceToken: "device-token",
    executionRoot: EXECUTION_ROOT,
    outboxPolicy: POLICY,
    queuePath,
    sourceInstanceId: SOURCE_ID,
  });
  const setSource = (records: readonly SourceRecord[]) => writeFile(sourcePath, JSON.stringify(records));
  const run = (overrides: Partial<CollectorRunConfig> = {}): Promise<CollectorRunResult> =>
    runCollectorConnector({ ...config(), ...overrides });
  /** Run until one run reads to the end of the source. Fails when a run sends nothing that this import had not sent yet. */
  const runToEnd = async (overrides: Partial<CollectorRunConfig> = {}): Promise<CollectorRunResult[]> => {
    const results: CollectorRunResult[] = [];
    const sentAtStart = server.sent.length;
    const sentRecords = () => new Set(keysOf(server.sent.slice(sentAtStart))).size;
    while (true) {
      const known = sentRecords();
      // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
      const result = await run(overrides);
      results.push(result);
      if (result.done) {
        return results;
      }
      assert.ok(sentRecords() > known, `run ${results.length} stopped without sending another record`);
    }
  };
  return { config, driverPath, queuePath, run, runToEnd, server, setSource };
}

const keysOf = (records: readonly SentRecord[]) => records.map((record) => record.record_key);
const sourceContent = (records: readonly SourceRecord[]) =>
  new Map(records.filter((record) => record.op !== "delete").map((record) => [record.key, record.data ?? {}]));

test("runs that stop at the batch limit continue until the whole history is sent once, and only then commit the position", async (t) => {
  const { runToEnd, server, setSource } = await startFixture(t);
  const source = history(10);
  await setSource(source);

  const runs = await runToEnd();

  assert.ok(runs.length > 1, "the fixture must be larger than one run's limit");
  assert.deepEqual(keysOf(server.sent), keysOf(source.map((r) => ({ ...r, record_key: r.key, stream: "messages" }))));
  assert.deepEqual(server.records, sourceContent(source));
  for (const stopped of runs.slice(0, -1)) {
    assert.equal(stopped.scanBudgetExceeded, true);
    assert.equal(stopped.enqueuedBatches, LIMIT);
    assert.equal(stopped.flushedState, null);
  }
  assert.ok(server.peakPending <= LIMIT, `${server.peakPending} batches were waiting on disk`);
  assert.equal(server.commits.length, 1, "only the run that reached the end commits");
  assert.deepEqual(server.state, { messages: "end-of-history" });
});

test("a run that reaches the end closes the history gap although the connector reports no coverage", async (t) => {
  const { runToEnd, server, setSource } = await startFixture(t);
  await setSource(history(4));

  await runToEnd();

  assert.equal(server.gaps.has("policy_budget"), false);
  assert.equal(server.heartbeats.at(-1)?.status, "healthy");
  assert.equal(server.heartbeats.at(-1)?.outbox?.backlog_open, 0);
});

test("with the server unreachable the queue on disk never grows past the limit", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  await setSource(history(7));
  server.ingestStatus = 503;
  const outboxPolicy = { ...POLICY, maxDrainDurationMs: 20 };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    const result = await run({ outboxPolicy });
    assert.ok(result.outboxSummary.ready <= LIMIT + 1, "at most the limit plus the gap row waits on disk");
  }
  assert.ok(server.peakPending <= LIMIT);

  server.ingestStatus = 201;
  await runToEnd();
  assert.deepEqual(server.records, sourceContent(history(7)));
});

/** The queue file an earlier collector leaves behind: every batch and the limit gap acknowledged, no position committed. */
function writeStuckInstall(queuePath: string, delivered: readonly SourceRecord[]): void {
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  delivered.forEach((record, index) => {
    const ids = { batchId: `batch-${index}`, batchSeq: index + 1, connectorId: CONNECTOR_ID, deviceId: "device-1" };
    outbox.enqueue({
      id: `batch-row-${index}`,
      kind: "record_batch",
      payload: {
        ...ids,
        records: [
          buildLocalDeviceRecordEnvelope({
            ...ids,
            record: {
              data: record.data ?? {},
              emitted_at: "2026-01-01T00:00:00.000Z",
              key: record.key,
              stream: "messages",
              type: "RECORD",
            },
            sourceInstanceId: SOURCE_ID,
          }),
        ],
        sourceInstanceId: SOURCE_ID,
      },
      sourceInstanceId: SOURCE_ID,
    });
  });
  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "gap",
      parts: [CONNECTOR_ID, "policy_budget", null, null],
      sourceInstanceId: SOURCE_ID,
    }),
    kind: "gap",
    payload: {
      connectorId: CONNECTOR_ID,
      details: `enqueued ${LIMIT} batches >= run batch limit ${LIMIT}`,
      firstSeenAt: "2026-01-01T00:00:00.000Z",
      nextAttemptBackoffMs: 300_000,
      reason: "policy_budget",
      retryable: true,
      sourceInstanceId: SOURCE_ID,
    },
    sourceInstanceId: SOURCE_ID,
  });
  for (const row of outbox.claimReady({ holder: "old", leaseMs: 60_000, limit: delivered.length + 1 })) {
    outbox.acknowledge({ holder: "old", id: row.id, leaseEpoch: row.lease_epoch });
  }
  outbox.close();
  const db = new DatabaseSync(queuePath);
  db.exec(`
    DROP TABLE IF EXISTS local_device_delivered_record;
    DROP TABLE IF EXISTS local_device_delivery_destination;
    PRAGMA user_version = 6;
  `);
  db.close();
}

test("an installation already stopped at the limit recovers with no setting and sends its acknowledged rows once more", async (t) => {
  const { queuePath, runToEnd, server, setSource } = await startFixture(t);
  const source = history(8);
  const delivered = source.slice(0, LIMIT);
  await setSource(source);
  writeStuckInstall(queuePath, delivered);
  server.records = sourceContent(delivered);
  server.gaps.add("policy_budget");

  await runToEnd({ autoPrune: { keepRecentCount: 1 } });

  // The older queue file does not say which server took its rows, so nothing is passed by on its word.
  assert.deepEqual(
    keysOf(server.sent),
    source.map((record) => record.key)
  );
  assert.deepEqual(server.records, sourceContent(source));
  assert.deepEqual(server.state, { messages: "end-of-history" });
  assert.equal(server.gaps.has("policy_budget"), false);
});

test("a continued import sends records that changed, were deleted or came back since they were delivered", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  const original = history(9);
  await setSource(original);
  await run();
  assert.deepEqual([...server.records.keys()], ["m-0", "m-1", "m-2"]);

  const edited: SourceRecord[] = original.map((record) => {
    if (record.key === "m-0") {
      return { data: { text: "edited" }, key: "m-0" };
    }
    return record.key === "m-1" ? { data: {}, key: "m-1", op: "delete" } : record;
  });
  await setSource(edited);
  await run();
  assert.deepEqual(server.records.get("m-0"), { text: "edited" });
  assert.equal(server.records.has("m-1"), false);

  // Both go back to what the first run delivered.
  await setSource(original);
  await runToEnd();

  assert.deepEqual(server.records, sourceContent(original));
  assert.deepEqual(
    server.sent.filter((record) => record.op === "delete").map((record) => record.record_key),
    ["m-1"],
    "the only delete is the one the connector sent"
  );
});

test("a run stopped between a deletion and its new message continues with the message and never repeats the deletion", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  const wrong = { data: { text: "wrong" }, key: "wrong" };
  const kept = { data: { text: "right" }, key: "repaired" };
  const remove = (key: string): SourceRecord => ({ data: {}, key, op: "delete" });
  await setSource([wrong, kept, ...history(4)]);
  await run();
  assert.deepEqual([...server.records.keys()], ["wrong", "repaired", "m-0"]);

  // The repaired source deletes both, then sends one again: same key, same content as before.
  const repaired = [remove("wrong"), ...history(3), remove("repaired"), { data: { text: "new" }, key: "n-0" }, kept];
  const source: SourceRecord[] = [...repaired, ...history(12).slice(3)];
  await setSource(source);
  const sentBefore = server.sent.length;
  await run();
  assert.equal(server.records.has("repaired"), false, "this run stopped between the deletion and the message");
  const results = await runToEnd();

  assert.ok(results.length > 1, "later runs read the deletion again after the message was delivered");
  assert.deepEqual(server.records, sourceContent(source));
  assert.deepEqual(
    server.sent
      .slice(sentBefore)
      .filter((record) => record.record_key === "repaired" || record.record_key === "wrong")
      .map((record) => [record.record_key, record.op ?? "upsert"]),
    [
      ["wrong", "delete"],
      ["repaired", "delete"],
      ["repaired", "upsert"],
    ]
  );
});

test("a record deleted again for good after it came back is deleted at the server", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  const remove: SourceRecord = { data: {}, key: "again", op: "delete" };
  await setSource([{ data: { text: "old" }, key: "again" }, ...history(9)]);
  await run();
  await setSource([remove, { data: { text: "old" }, key: "again" }, ...history(9)]);
  await run();
  assert.deepEqual(server.records.get("again"), { text: "old" });

  await setSource([remove, ...history(9)]);
  await runToEnd();

  assert.deepEqual(server.records, sourceContent(history(9)));
});

test("a changed message that follows a repeated deletion is sent after the deletion", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  const source = (text: string): SourceRecord[] => [
    { data: {}, key: "message", op: "delete" },
    { data: { text }, key: "message" },
    ...history(9),
  ];
  await setSource(source("first"));
  await run();
  await setSource(source("second"));
  const sentBefore = server.sent.length;
  await runToEnd();

  // A server keeps the content of an append-only record until the record is deleted.
  assert.deepEqual(
    server.sent
      .slice(sentBefore)
      .filter((record) => record.record_key === "message")
      .map((record) => record.op ?? record.data),
    ["delete", { text: "second" }]
  );
  assert.deepEqual(server.records, sourceContent(source("second")));
});

test("a batch that must be sent again does not overtake a newer batch with the same record", async (t) => {
  const { runToEnd, server, setSource } = await startFixture(t);
  const source: SourceRecord[] = [
    { data: {}, key: "message", op: "delete" },
    { data: { text: "right" }, key: "message" },
    { data: { text: "other" }, key: "other" },
  ];
  await setSource(source);
  server.refuseOnce = (records) => records.some((record) => record.op === "delete");

  await runToEnd({ outboxPolicy: { ...POLICY, maxEnqueuedBatchesPerRun: 10 } });

  assert.deepEqual(server.records, sourceContent(source));
  assert.deepEqual(keysOf(server.sent), ["other", "message", "message"], "other records do not wait");
});

test("a key that appears twice in one scan ends with its last content at the server", async (t) => {
  const { runToEnd, server, setSource } = await startFixture(t);
  const source: SourceRecord[] = [
    { data: { text: "B" }, key: "twice" },
    { data: { text: "A" }, key: "twice" },
    { data: { text: "B" }, key: "twice" },
    ...history(5),
  ];
  await setSource(source);

  await runToEnd({ batchSize: 2 });

  assert.deepEqual(server.records, sourceContent(source));
});

test("records that differ in every run cannot use up the limit: the import still reaches the end", async (t) => {
  const { runToEnd, server, setSource } = await startFixture(t);
  const alwaysChanging: SourceRecord[] = Array.from({ length: LIMIT * 2 + 1 }, (_, index) => ({
    data: { read_at: "$now" },
    key: `live-${index}`,
  }));
  const stable = history(LIMIT * 2 + 1);
  await setSource([...alwaysChanging, ...stable]);

  await runToEnd();

  const sentKeys = keysOf(server.sent);
  assert.equal(server.records.size, alwaysChanging.length + stable.length);
  for (const { key } of stable) {
    assert.equal(sentKeys.filter((sent) => sent === key).length, 1, `${key} is sent once`);
  }
  assert.ok(server.peakPending <= LIMIT, `${server.peakPending} batches were waiting on disk`);
  assert.deepEqual(server.state, { messages: "end-of-history" });
});

test("a source stopped at the limit never reports a finished, healthy or complete import", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  await setSource(history(9));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    const result = await run();
    assert.equal(result.scanBudgetExceeded, true);
    assert.equal(result.done, null);
  }

  const stopped = server.heartbeats.at(-1);
  assert.equal(stopped?.status, "retrying");
  assert.equal(stopped?.outbox?.backlog_open, 1);
  assert.equal(server.gaps.has("policy_budget"), true);
  assert.deepEqual(server.commits, []);
  assert.deepEqual(server.state, {});
  assert.equal(
    server.heartbeats.some((heartbeat) => heartbeat.status === "healthy" || heartbeat.status === "blocked"),
    false
  );
});

test("a run that stops at the limit returns the file space of the history it no longer keeps", async (t) => {
  const { queuePath, run, setSource } = await startFixture(t);
  await setSource(history(9));
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  outbox.enqueue({
    id: "old-batch",
    kind: "record_batch",
    payload: { blob: "x".repeat(512 * 1024) },
    sourceInstanceId: SOURCE_ID,
  });
  const [claim] = outbox.claimReady({ holder: "old", leaseMs: 60_000 });
  assert.ok(claim);
  outbox.acknowledge({ holder: "old", id: claim.id, leaseEpoch: claim.lease_epoch });
  const pagesBefore = outbox.pageStats().pageCount;
  outbox.close();

  const result = await run({ autoCompact: { minReclaimableBytes: 256 * 1024 }, autoPrune: { keepRecentCount: 1 } });

  assert.equal(result.scanBudgetExceeded, true);
  const after = new LocalDeviceOutbox({ path: queuePath });
  assert.ok(after.pageStats().pageCount < pagesBefore);
  after.close();
});

for (const [moment, connectorArgs, killOn] of [
  ["during the scan", ["2"], null],
  ["while the server has a batch it has not stored", [], "before-store"],
  ["after the server stored a batch and before the collector recorded that", [], "after-store"],
  ["after the server took the position and before the collector recorded that", [], "after-commit"],
] as const) {
  test(`a collector killed ${moment} loses nothing and finishes on later runs`, async (t) => {
    const { config, driverPath, queuePath, runToEnd, server, setSource } = await startFixture(t);
    const source = history(killOn === "after-commit" ? 2 : 8);
    await setSource(source);
    const child = spawn(process.execPath, ["--import", "tsx", driverPath, JSON.stringify(config([...connectorArgs]))], {
      cwd: EXECUTION_ROOT,
      stdio: "ignore",
    });
    const killed = once(child, "exit");
    const kill = (apply: () => void) => {
      if (killOn !== "before-store") {
        apply();
      }
      child.kill("SIGKILL");
    };
    if (killOn === "after-commit") {
      server.beforeCommit = kill;
    } else if (killOn) {
      server.beforeIngest = kill;
    }
    assert.deepEqual(await killed, [null, "SIGKILL"]);
    server.beforeCommit = null;
    server.beforeIngest = null;

    // The dead process still holds its lease; let it run out without waiting for the clock.
    const db = new DatabaseSync(queuePath);
    db.exec("UPDATE local_device_outbox SET lease_until = '2026-01-01T00:00:00.000Z' WHERE status = 'leased'");
    db.close();
    await runToEnd();

    assert.deepEqual(server.records, sourceContent(source));
    assert.deepEqual(server.state, { messages: "end-of-history" });
  });
}

for (const marked of [true, false]) {
  test(`a server restored from a backup gets the records it may have lost again, ${marked ? "marked" : "not marked"} as restored`, async (t) => {
    const { run, runToEnd, server, setSource } = await startFixture(t);
    const source = history(8);
    await setSource(source);
    server.storageEpoch = 1;
    await run();
    assert.equal(server.records.size, LIMIT);

    server.records.clear();
    server.runNumbers.clear();
    if (marked) {
      server.storageEpoch = 2;
    }
    await runToEnd();

    assert.deepEqual(server.records, sourceContent(source));
  });
}

test("runs of another computer on the same source do not make this one send its records again", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  await setSource(history(8));
  server.storageEpoch = 1;
  await run();
  server.runNumbers.set("other-computer-1", 2).set("other-computer-2", 3);

  await runToEnd();

  assert.deepEqual(
    keysOf(server.sent),
    history(8).map((record) => record.key)
  );
});

/** Two batches in each drain pass; a scan is never stopped at the run limit. */
const SLOW_POLICY = {
  ...POLICY,
  drainBatchSize: 1,
  maxAttempts: 1,
  maxDrainIterations: 2,
  maxEnqueuedBatchesPerRun: 100,
  maxRunDurationMs: 0,
};
const COVERAGE_SPEC = {
  artifactDigest: `sha256:${"b".repeat(64)}`,
  collectionProfileVersion: "0.1.0",
  coverageStoreStreams: ["messages"],
  declaresCoverageStores: true,
  manifestFingerprint: "a".repeat(64),
  protocol_capabilities: ["RUN_COVERAGE_V1"],
  runCoverageVersion: 1,
} as const;

for (const coverage of [true, false]) {
  const kind = coverage ? "with run coverage" : "without run coverage";
  const startSlowFixture = async (t: TestContext) => {
    const fixture = await startFixture(t);
    const { connector } = fixture.config(coverage ? ["", "coverage"] : []);
    const overrides = {
      connector: coverage ? { ...connector, ...COVERAGE_SPEC } : connector,
      outboxPolicy: SLOW_POLICY,
    };
    // Every record differs in every run, so a scan that starts over has all of them to send again.
    const source = Array.from({ length: 7 }, (_, index) => ({ data: { read_at: "$now" }, key: `m-${index}` }));
    await fixture.setSource(source);
    return { ...fixture, run: () => fixture.run(overrides) };
  };

  test(`a scan sent over several runs saves its position after its last batch, ${kind}`, async (t) => {
    const { run, server } = await startSlowFixture(t);

    const first = await run();
    assert.equal(first.done?.status, "succeeded");
    assert.ok(first.outboxSummary.ready > 0, "the fixture must need more than one run to send the scan");
    assert.equal(first.flushedState, null);
    let next = await run();
    while (next.skippedScanForBacklog) {
      // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
      next = await run();
    }

    assert.deepEqual(next.priorState, { messages: "end-of-history" }, "the next scan starts from the saved position");
    assert.equal(server.recordsAtPosition[0], 7, "the position is saved after the last batch, not before");
    assert.ok(server.commits[0], "the split scan still leaves its terminal record");
    for (const fact of server.commits[0].terminal_facts as CoverageFact[]) {
      assert.equal(fact.runtime_accounting.durable_admission, false, "the split scan claims no complete delivery");
    }
  });

  test(`a position does not pass a batch the server refuses, ${kind}`, async (t) => {
    const { queuePath, run, server } = await startSlowFixture(t);
    server.refuseAlways = (records) => records.some((record) => record.record_key === "m-3");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
      await run();
    }
    assert.equal(server.records.size, 6);
    assert.deepEqual(server.state, {});
    assert.deepEqual(server.commits, []);

    server.refuseAlways = null;
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    assert.equal(outbox.requeueDeadLetters({ sourceInstanceId: SOURCE_ID }).requeued, 1);
    outbox.close();
    await run();
    await run();
    assert.equal(server.recordsAtPosition[0], 7);
    assert.deepEqual(server.state, { messages: "end-of-history" });
  });
}

test("a run whose position the server refused is not committed, although its terminal record was accepted", async (t) => {
  const { config, queuePath, run, server, setSource } = await startFixture(t);
  await setSource(history(2));
  const connector = { ...config(["", "coverage"]).connector, ...COVERAGE_SPEC };
  // One failed send keeps the position out of the terminal record, so it is sent in its own request.
  server.refuseOnce = (records) => records.some((record) => record.record_key === "m-1");
  server.refusePosition = true;
  server.gaps.add("connector_child_failure");

  const refused = await run({ connector });

  assert.equal(server.records.size, 2);
  assert.equal(server.commits.length, 1, "the terminal record is accepted");
  assert.deepEqual(server.state, {});
  assert.equal(refused.flushedState, null);
  assert.equal(refused.statePutFailed, true);
  assert.equal(server.gaps.has("connector_child_failure"), true, "an earlier failure stays open");
  assert.notEqual(server.heartbeats.at(-1)?.status, "healthy");

  server.refusePosition = false;
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  assert.equal(outbox.requeueDeadLetters({ sourceInstanceId: SOURCE_ID }).requeued, 1);
  outbox.close();
  const next = await run({ connector });
  assert.deepEqual(next.priorState, { messages: "end-of-history" });
  assert.deepEqual(server.state, { messages: "end-of-history" });
});

test("a server restored while a position still waits gets the whole history, not only the position", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  const source = history(7);
  await setSource(source);
  server.storageEpoch = 1;
  const first = await run({ outboxPolicy: SLOW_POLICY });
  assert.ok(first.outboxSummary.ready > 0, "the position must wait behind unsent records");

  server.records.clear();
  server.storageEpoch = 2;
  for (let attempt = 0; attempt < 12 && Object.keys(server.state).length === 0; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    await run({ outboxPolicy: SLOW_POLICY });
  }

  assert.deepEqual(server.state, { messages: "end-of-history" });
  assert.equal(server.recordsAtPosition[0], source.length, "the position is saved after the last record");
  assert.deepEqual(server.records, sourceContent(source));
});

test("a run that cannot learn whether the server was restored passes no record by", async (t) => {
  const { run, runToEnd, server, setSource } = await startFixture(t);
  const source = history(5);
  await setSource(source);
  server.storageEpoch = 1;
  await run();
  assert.equal(server.records.size, LIMIT);

  server.records.clear();
  server.storageEpoch = 2;
  server.refuseRunStart = true;
  await runToEnd();
  assert.equal(server.recordsAtPosition[0], source.length, "no position without the records that lead up to it");
  server.refuseRunStart = false;
  await runToEnd();

  assert.deepEqual(server.records, sourceContent(source));
  assert.deepEqual(server.state, { messages: "end-of-history" });
});

test("a position waits while the server cannot say whether it was restored", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  await setSource(history(7));
  server.storageEpoch = 1;
  await run({ outboxPolicy: SLOW_POLICY });

  server.refuseRunStart = true;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    assert.equal((await run({ outboxPolicy: SLOW_POLICY })).skippedScanForBacklog, true);
  }
  assert.deepEqual(server.state, {});
  server.refuseRunStart = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    await run({ outboxPolicy: SLOW_POLICY });
  }
  assert.deepEqual(server.state, { messages: "end-of-history" });
});

test("batches refused because the source was removed during a run arrive once after its return", async (t) => {
  const { config, queuePath, run, runToEnd, server, setSource } = await startFixture(t);
  const connector = { ...config(["", "coverage"]).connector, ...COVERAGE_SPEC };
  const source = history(8);
  await setSource(source);
  server.beforeIngest = (store) => {
    store();
    server.removed = server.records.size === 2;
  };

  // The first run is cut by the removal; the later ones stop at their check-in.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    await assert.rejects(run({ connector }), /403/u);
  }

  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const waiting = outbox.summary({ sourceInstanceId: SOURCE_ID });
  outbox.close();
  assert.equal(waiting.deadLetter, 0, "nothing is set aside for good");
  assert.ok(waiting.ready > 0);
  assert.ok(server.askedWhileRemoved <= 14, `${server.askedWhileRemoved} requests while the source was removed`);

  server.removed = false;
  server.beforeIngest = null;
  await runToEnd({ connector });
  assert.deepEqual(server.records, sourceContent(source));
  assert.equal(server.sent.length, source.length, "each record arrives once");
  assert.equal(server.heartbeats.at(-1)?.status, "healthy");
});

test("a source that is back takes the batches an earlier version set aside, with nobody's help", async (t) => {
  const { queuePath, run, runToEnd, server, setSource } = await startFixture(t);
  const source = history(5);
  await setSource(source);
  server.beforeIngest = (store) => {
    store();
    server.removed = true;
  };
  await assert.rejects(run(), /403/u);
  // What an earlier version leaves after its fifth refusal, with the error text as it is stored.
  const db = new DatabaseSync(queuePath);
  const { changes } = db
    .prepare(
      `UPDATE local_device_outbox
          SET status = 'dead_letter', attempt_count = 5,
              last_error = (SELECT last_error FROM local_device_outbox WHERE last_error IS NOT NULL LIMIT 1)
        WHERE status = 'ready' AND kind = 'record_batch'`
    )
    .run();
  db.close();
  assert.ok(Number(changes) > 0);

  server.removed = false;
  server.beforeIngest = null;
  await runToEnd();
  assert.deepEqual(server.records, sourceContent(source));
  assert.equal(server.sent.length, source.length, "each record arrives once");
});

for (const [reason, refusal] of [
  ["the device's sign-in", { code: "permission_error", message: "Device credential is not valid for this device" }],
  ["a field of the batch", { code: "invalid_request", param: "batch_seq" }],
] as const) {
  test(`a refusal because of ${reason} still counts, and the batch is set aside`, async (t) => {
    const { queuePath, run, server, setSource } = await startFixture(t);
    await setSource(history(2));
    server.refusal = { body: { error: refusal }, status: reason === "a field of the batch" ? 400 : 403 };
    const result = await run();
    assert.ok(result.outboxSummary.deadLetter > 0);

    server.refusal = null;
    const again = await run();
    assert.equal(again.autoRecoveredTransientDeadLetters, 0);
    assert.ok(new LocalDeviceOutbox({ path: queuePath }).summary({ sourceInstanceId: SOURCE_ID }).deadLetter > 0);
  });
}

const CONDITIONAL = ["CONDITIONAL_RECORDS"];
const OLD_PHOTO: SourceRecord = { data: { text: "old form" }, key: "old" };
const NEW_PHOTO: SourceRecord = { data: { text: "new form" }, key: "new" };
const OLD_IS_REPLACED: SourceRecord = { conditions: { replaced_by: ["new"] }, key: "old", op: "delete" };
const PARTIAL_COPY: SourceRecord = { conditions: { only_if_absent: true }, data: { text: "part" }, key: "whole" };

test("a server that applies conditions gets them as the connector sent them", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  server.capabilities = CONDITIONAL;
  server.records = sourceContent([OLD_PHOTO, { data: { text: "whole" }, key: "whole" }]);
  await setSource([NEW_PHOTO, OLD_IS_REPLACED, PARTIAL_COPY]);

  await run();

  assert.deepEqual(
    server.sent.map(({ only_if_absent, op, record_key, replaced_by }) => ({
      only_if_absent,
      op,
      record_key,
      replaced_by,
    })),
    [
      { only_if_absent: undefined, op: undefined, record_key: "new", replaced_by: undefined },
      { only_if_absent: undefined, op: "delete", record_key: "old", replaced_by: ["new"] },
      { only_if_absent: true, op: undefined, record_key: "whole", replaced_by: undefined },
    ]
  );
  assert.deepEqual(server.records, sourceContent([{ data: { text: "whole" }, key: "whole" }, NEW_PHOTO]));
});

test("with an older server the connector is not told of conditions, and both photos stay", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  server.records = sourceContent([OLD_PHOTO, { data: { text: "whole" }, key: "whole" }]);
  await setSource([NEW_PHOTO, OLD_IS_REPLACED, PARTIAL_COPY]);

  await run();

  assert.deepEqual(keysOf(server.sent), ["new"]);
  assert.deepEqual(server.records, sourceContent([OLD_PHOTO, { data: { text: "whole" }, key: "whole" }, NEW_PHOTO]));
});

test("entries with conditions wait while the server is taken back to an older version", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  server.capabilities = CONDITIONAL;
  server.records = sourceContent([OLD_PHOTO]);
  await setSource([NEW_PHOTO, OLD_IS_REPLACED]);
  server.ingestStatus = 503;
  await run({ outboxPolicy: { ...POLICY, maxDrainDurationMs: 20 } });
  assert.deepEqual(server.sent, []);

  server.ingestStatus = 201;
  server.capabilities = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each run continues from the one before it.
    const waiting = await run({ outboxPolicy: { ...POLICY, maxDrainDurationMs: 50 } });
    assert.equal(waiting.outboxSummary.deadLetter, 0, "waiting uses up no attempt");
  }
  assert.ok(server.records.has("old"), "the older server never got the delete it would have applied at once");
  assert.ok(server.records.has("new"), "other entries go on");

  server.capabilities = CONDITIONAL;
  await run();
  assert.deepEqual(server.records, sourceContent([NEW_PHOTO]), "the updated server gets it");
});

test("a delete that the server did not apply yet is asked again by the next scan", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  server.capabilities = CONDITIONAL;
  server.records = sourceContent([OLD_PHOTO]);
  // The scan stops at its limit, so no position is committed and the next one reads the same entries again.
  const rest = history(LIMIT + 1);
  await setSource([OLD_IS_REPLACED, ...rest]);
  await run();
  assert.ok(server.records.has("old"), "its replacement is not stored yet");

  await setSource([NEW_PHOTO, OLD_IS_REPLACED, ...rest]);
  await run();
  assert.equal(server.records.has("old"), false);
  assert.ok(server.records.has("new"));
});

test("a rescan sends literal __proto__ fields only after the server advertises support", async (t) => {
  const { run, server, setSource } = await startFixture(t);
  const item = (value: number) => ({
    data: { text: "same", ["__proto__"]: value, nested: [{ ["__proto__"]: null }] },
    key: "literal",
  });
  await setSource([item(1)]);
  await run();
  assert.deepEqual(server.records.get("literal"), { text: "same", nested: [{}] });

  server.capabilities = ["LITERAL_PROTO_FIELD"];
  await run();
  assert.deepEqual(server.records.get("literal"), item(1).data);
  await setSource([item(2)]);
  await run();
  assert.deepEqual(server.records.get("literal"), item(2).data);
});
