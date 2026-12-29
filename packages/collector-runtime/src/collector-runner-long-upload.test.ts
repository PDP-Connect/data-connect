// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** One start of the collector while much is waiting: how long it sends, when it pauses, and what ends it. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { acquireCollectorRunLock, collectorRunLockPath } from "./collector-run-lock.ts";
import type { CollectorOutboxPolicy, CollectorRunConfig } from "./collector-runner.ts";
import { DEFAULT_COLLECTOR_OUTBOX_POLICY, drainCollectorOutbox, runCollectorConnector } from "./collector-runner.ts";
import { captureBlobArtifact } from "./local-device-blob-capture.ts";
import { LocalDeviceBlobSpool } from "./local-device-blob-spool.ts";
import { LocalDeviceOutbox } from "./local-device-outbox.ts";

const SOURCE_ID = "src-long-upload";
const EXECUTION_ROOT = join(import.meta.dirname, "..");

const CONNECTOR_SCRIPT = `
const count = Number(process.argv[2]);
process.stdin.once("data", () => {
  for (let index = 0; index < count; index += 1) {
    process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-" + index,
      data: { text: "message " + index }, emitted_at: new Date().toISOString() }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "end" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: count }) + "\\n");
});
`;

/** Ends as the command line does: a signal aborts the run, and the process leaves by itself. */
const DRIVER_SCRIPT = `
import { runCollectorConnector } from ${JSON.stringify(join(import.meta.dirname, "collector-runner.ts"))};
const controller = new AbortController();
process.on("SIGTERM", () => controller.abort(new Error("stopped")));
await runCollectorConnector({ ...JSON.parse(process.argv[2]), abortSignal: controller.signal }).catch(() => {
  process.exitCode = 7;
});
`;

interface Arrival {
  at: number;
  key: string;
  status: number;
}

async function startFixture(t: TestContext, records: number, policy: Partial<CollectorOutboxPolicy>) {
  const root = await mkdtemp(join(tmpdir(), "collector-long-upload-"));
  const queuePath = join(root, "outbox.sqlite");
  const connectorPath = join(root, "connector.mjs");
  const driverPath = join(root, "driver.mts");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);
  await writeFile(driverPath, DRIVER_SCRIPT);
  const server = {
    answerMs: 0,
    arrivals: [] as Arrival[],
    /** The answer for the batch with this position in the order of arrival, when it is not taken. */
    refuse: null as ((index: number) => { retryAfter?: string; status: number } | null) | null,
    atOnce: 0,
    peakAtOnce: 0,
    requests: 0,
  };
  const http = createServer(async (req, res) => {
    server.requests += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const url = req.url ?? "";
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (url.includes("/ingest-batches")) {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { records: { record_key: string }[] };
      const refusal = server.refuse?.(server.arrivals.length);
      server.arrivals.push({
        at: performance.now(),
        key: String(body.records[0]?.record_key),
        status: refusal?.status ?? 201,
      });
      server.atOnce += 1;
      server.peakAtOnce = Math.max(server.peakAtOnce, server.atOnce);
      await new Promise((resolve) => setTimeout(resolve, server.answerMs));
      server.atOnce -= 1;
      if (refusal) {
        answer(
          refusal.status,
          { error: { code: "synthetic" } },
          refusal.retryAfter ? { "retry-after": refusal.retryAfter } : {}
        );
        return;
      }
      answer(201, {
        accepted_record_count: body.records.length,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      });
    } else if (url.endsWith("/state")) {
      answer(200, { state: {} });
    } else if (url.endsWith("/heartbeat")) {
      answer(200, { status: "accepted" });
    } else if (url.includes("/local-collector-gaps")) {
      answer(200, { object: "device_local_collector_gap", reason: "synthetic", status: "pending" });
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
  const config: CollectorRunConfig = {
    baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    batchSize: 1,
    connector: {
      args: [connectorPath, String(records)],
      command: process.execPath,
      connector_id: "fixture-long-upload",
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: ["messages"],
    },
    deviceId: "device-1",
    deviceToken: "device-token",
    executionRoot: EXECUTION_ROOT,
    outboxPolicy: policy,
    queuePath,
    sourceInstanceId: SOURCE_ID,
  };
  const taken = () => server.arrivals.filter((arrival) => arrival.status === 201).map((arrival) => arrival.key);
  const batches = () => {
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const rows = outbox.list({ sourceInstanceId: SOURCE_ID }).filter((row) => row.kind === "record_batch");
      return {
        confirmed: rows.filter((row) => row.status === "succeeded").length,
        waiting: rows.filter((row) => row.status === "ready" || row.status === "leased").length,
      };
    } finally {
      outbox.close();
    }
  };
  return { batches, config, driverPath, queuePath, server, taken };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "the expected state was not reached");
    // biome-ignore lint/performance/noAwaitInLoops: polls a condition.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("one start goes on sending past the usual time and iterations of one drain while much is waiting", async (t) => {
  const { config, server, taken } = await startFixture(t, 40, {
    drainBatchSize: 1,
    maxDrainDurationMs: 300,
    maxDrainIterations: 5,
  });
  server.answerMs = 20;

  const result = await runCollectorConnector(config);

  assert.equal(new Set(taken()).size, 40);
  assert.equal(taken().length, 40, "nothing was sent twice");
  assert.equal(result.outboxSummary.ready, 0);
  assert.ok(result.flushedState, "the run also commits its position");
});

test("an upload whose file cannot be looked up does not stop a run from reading and sending", {
  // Neither Windows nor root refuses the lookup below.
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (t) => {
  const { config, queuePath, taken } = await startFixture(t, 3, {});
  // Its own folder: it must be open again before it can be removed.
  const spoolRoot = await mkdtemp(join(tmpdir(), "collector-unreadable-upload-"));
  const spool = new LocalDeviceBlobSpool({ root: spoolRoot });
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  t.after(() => outbox.close());
  const upload = await captureBlobArtifact({
    connectorId: "fixture-long-upload",
    content: [Buffer.from("behind a closed directory")],
    mimeType: "text/plain",
    outbox,
    recordKey: "file:1",
    sourceInstanceId: SOURCE_ID,
    spool,
    stream: "attachments",
  });
  const shardDir = dirname(spool.pathFor(upload.sha256));
  await chmod(shardDir, 0o000);
  t.after(async () => {
    await chmod(shardDir, 0o700);
    await rm(spoolRoot, { force: true, recursive: true });
  });
  await drainCollectorOutbox({
    blobUpload: () => Promise.reject(new Error("unexpected upload")),
    client: {} as Parameters<typeof drainCollectorOutbox>[0]["client"],
    connectorId: "fixture-long-upload",
    holderId: "holder-1",
    outbox,
    policy: DEFAULT_COLLECTOR_OUTBOX_POLICY,
    sourceInstanceId: SOURCE_ID,
    spool,
  });

  // The run must find the upload still waiting, however long this test takes to reach it.
  const db = new DatabaseSync(queuePath);
  db.prepare("UPDATE local_device_outbox SET next_attempt_at = ? WHERE id = ?").run(
    "9999-01-01T00:00:00.000Z",
    upload.outboxId
  );
  db.close();

  const result = await runCollectorConnector(config);

  assert.equal(taken().length, 3, "the run read its source and sent what it read");
  assert.ok(result.flushedState, "and committed its position");
  assert.equal(outbox.get(upload.outboxId)?.status, "ready", "the upload still waits");
});

test("a start that finds a backlog goes on sending it before it scans", async (t) => {
  const { config, server, taken } = await startFixture(t, 40, {});
  server.answerMs = 20;
  // The first start leaves work behind: its time for sending is short.
  await runCollectorConnector({
    ...config,
    outboxPolicy: { drainBatchSize: 1, maxDrainDurationMs: 100, maxRunDurationMs: 0 },
  });
  assert.ok(taken().length < 40, "the fixture must leave a backlog");

  await runCollectorConnector({
    ...config,
    outboxPolicy: { drainBatchSize: 1, maxDrainDurationMs: 300, maxDrainIterations: 5 },
  });

  assert.equal(new Set(taken()).size, 40);
});

test("one start stops sending at its upper limit and leaves the rest in the queue", async (t) => {
  const { batches, config, server, taken } = await startFixture(t, 200, {
    drainBatchSize: 1,
    maxDrainDurationMs: 100,
    maxRunDurationMs: 1500,
  });
  server.answerMs = 20;

  const result = await runCollectorConnector(config);

  const first = server.arrivals[0]?.at ?? 0;
  const last = server.arrivals.at(-1)?.at ?? 0;
  assert.ok(taken().length > 0 && taken().length < 200, `${taken().length} of 200 sent`);
  assert.ok(last - first < 1700, `sent for ${last - first} ms`);
  assert.deepEqual(batches(), { confirmed: taken().length, waiting: 200 - taken().length });
  assert.equal(result.flushedState, null, "the position waits for the batches in front of it");
});

test("the limit for one start leaves room for the drains after a late scan before 15 minutes are over", () => {
  const { maxDrainDurationMs, maxRunDurationMs } = DEFAULT_COLLECTOR_OUTBOX_POLICY;
  assert.ok(maxRunDurationMs && maxRunDurationMs > maxDrainDurationMs);
  assert.ok(maxRunDurationMs + 2 * maxDrainDurationMs < 15 * 60_000);
});

test("a stop signal confirms the batch under way or keeps it, and the next start finishes", async (t) => {
  const { batches, config, driverPath, queuePath, server, taken } = await startFixture(t, 30, {});
  server.answerMs = 100;
  const child = spawn(process.execPath, [driverPath, JSON.stringify(config)], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const exit = once(child, "exit");
  await until(() => server.arrivals.length === 6);
  child.kill("SIGTERM");

  assert.deepEqual(await exit, [7, null], "it ends by itself");
  assert.equal(taken().length, 6, "it sends nothing after the signal");
  assert.deepEqual(batches(), { confirmed: 6, waiting: 24 });

  // A batch that was claimed and not sent is free again when its lease is over.
  const queue = new DatabaseSync(queuePath);
  queue.exec("UPDATE local_device_outbox SET lease_until = '2000-01-01T00:00:00.000Z' WHERE status = 'leased'");
  queue.close();
  server.answerMs = 0;
  await runCollectorConnector(config);
  assert.equal(new Set(taken()).size, 30);
  assert.deepEqual(batches(), { confirmed: 30, waiting: 0 });
});

for (const status of [429, 503]) {
  test(`after a ${status} the whole start waits as long as the server says, then goes on`, async (t) => {
    const { config, server, taken } = await startFixture(t, 12, {
      maxDrainDurationMs: 5000,
      // Shorter than the server's own answer, which must win.
      maxRetryAfterMs: 50,
      retryBackoffMs: 1,
    });
    server.refuse = (index) => (index === 5 ? { retryAfter: "1", status } : null);

    await runCollectorConnector(config);

    const refusedAt = server.arrivals[5]?.at ?? 0;
    const next = server.arrivals[6]?.at ?? 0;
    assert.ok(next - refusedAt >= 990, `the next batch of any kind came after ${next - refusedAt} ms`);
    assert.equal(new Set(taken()).size, 12);
  });
}

test("a server that keeps answering 503 gets few requests, and the start ends", async (t) => {
  const { batches, config, server } = await startFixture(t, 50, {
    maxDrainDurationMs: 1000,
    maxRetryAfterMs: 200,
    retryBackoffMs: 200,
  });
  server.refuse = () => ({ status: 503 });

  await runCollectorConnector(config);

  assert.ok(server.arrivals.length <= 6, `${server.arrivals.length} requests in about a second`);
  assert.deepEqual(batches(), { confirmed: 0, waiting: 50 });
});

test("a small sync ends as soon as its work is done", async (t) => {
  const { config, server, taken } = await startFixture(t, 3, {});
  const startedAt = performance.now();

  await runCollectorConnector(config);

  assert.equal(taken().length, 3);
  const lastBatchAt = server.arrivals.at(-1)?.at ?? startedAt;
  assert.ok(performance.now() - lastBatchAt < 2000, "it does not wait for more work");
});

test("a second start of the same source sends nothing while the first is at work", async (t) => {
  // Row leases would let the second one send other rows side by side: only the lock keeps it out.
  const { config, driverPath, server, taken } = await startFixture(t, 30, {});
  server.answerMs = 50;
  const first = spawn(process.execPath, [driverPath, JSON.stringify(config)], { stdio: "ignore" });
  t.after(() => first.kill("SIGKILL"));
  const exit = once(first, "exit");
  await until(() => server.arrivals.length >= 10);

  const second = await runCollectorConnector(config);

  assert.equal(second.anotherRunActive, true);
  assert.equal(second.sentBatches, 0);
  assert.equal(first.exitCode, null, "the first run was still at work");
  assert.deepEqual(await exit, [0, null]);
  assert.equal(server.peakAtOnce, 1);
  assert.equal(taken().length, 30);
  assert.equal(new Set(taken()).size, 30);

  const third = await runCollectorConnector(config);
  assert.equal(third.anotherRunActive, undefined, "the lock is free once the first run has ended");
});

test("a killed run leaves no lock behind, and another source of the same queue is not held up", async (t) => {
  const { config, driverPath, queuePath, server } = await startFixture(t, 30, {});
  server.answerMs = 50;
  const child = spawn(process.execPath, [driverPath, JSON.stringify(config)], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const exit = once(child, "exit");
  await until(() => server.arrivals.length >= 2);

  assert.equal(acquireCollectorRunLock(queuePath, SOURCE_ID), null);
  const other = acquireCollectorRunLock(queuePath, "src-other");
  assert.ok(other);
  other.release();

  child.kill("SIGKILL");
  await exit;
  const lock = acquireCollectorRunLock(queuePath, SOURCE_ID);
  assert.ok(lock);
  lock.release();
});

test("a look at the run lock, as status takes it, does not make a starting run give up", async (t) => {
  const { queuePath } = await startFixture(t, 1, {});
  acquireCollectorRunLock(queuePath, SOURCE_ID)?.release();
  const reader = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { DatabaseSync } from "node:sqlite";
       const lock = new DatabaseSync(${JSON.stringify(collectorRunLockPath(queuePath, SOURCE_ID))}, { readOnly: true });
       lock.exec("BEGIN");
       lock.prepare("SELECT count(*) FROM sqlite_schema").get();
       process.stdout.write("reading");
       setTimeout(() => lock.close(), 50);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  t.after(() => reader.kill("SIGKILL"));
  await once(reader.stdout, "data");

  const lock = acquireCollectorRunLock(queuePath, SOURCE_ID);

  assert.ok(lock, "the look ends, and the run takes the lock");
  lock.release();
});

test("a long wait the server names also holds for the next start, and for rows it never saw", async (t) => {
  const { batches, config, server } = await startFixture(t, 12, {
    drainBatchSize: 2,
    maxDrainDurationMs: 200,
    maxRetryAfterMs: 1,
    retryBackoffMs: 1,
  });
  server.refuse = () => ({ retryAfter: "3600", status: 429 });
  const startedAt = Date.now();

  await runCollectorConnector(config);
  assert.equal(server.arrivals.length, 1);
  await runCollectorConnector(config);

  assert.equal(server.arrivals.length, 1, "the second start asks nothing");
  assert.deepEqual(batches(), { confirmed: 0, waiting: 12 });
  const outbox = new LocalDeviceOutbox({ path: config.queuePath });
  t.after(() => outbox.close());
  const endsAt = Date.parse(outbox.serverPauseEndsAt(SOURCE_ID) ?? "");
  assert.ok(endsAt >= startedAt + 3_600_000 && endsAt <= Date.now() + 3_600_000);
});

test("a start whose time for sending is over does not send the rest of the rows it took", async (t) => {
  const { batches, config, server, taken } = await startFixture(t, 8, {
    drainBatchSize: 4,
    maxDrainDurationMs: 100,
    maxRunDurationMs: 0,
  });
  // One answer outlasts a whole drain.
  server.answerMs = 150;

  const result = await runCollectorConnector(config);

  assert.ok(result.sentBatches < 4, `${result.sentBatches} batches sent`);
  assert.deepEqual(batches(), { confirmed: taken().length, waiting: 8 - taken().length });
  server.answerMs = 0;
  await runCollectorConnector({ ...config, outboxPolicy: {} });
  assert.equal(taken().length, 8, "nothing was lost or sent twice");
  assert.equal(new Set(taken()).size, 8);
});

test("a lock file that cannot be used is named, with what to do", async (t) => {
  const { config, server } = await startFixture(t, 1, {});
  const path = collectorRunLockPath(config.queuePath, SOURCE_ID);
  await mkdir(path);

  await assert.rejects(runCollectorConnector(config), (error: Error) => error.message.includes(path));
  assert.equal(server.arrivals.length, 0);
});

test("the position still goes out when the last batch is confirmed just after the time for sending", async (t) => {
  const { config, server, taken } = await startFixture(t, 1, { maxDrainDurationMs: 100, maxRunDurationMs: 0 });
  server.answerMs = 150;

  const result = await runCollectorConnector(config);

  assert.equal(taken().length, 1);
  assert.ok(result.flushedState, "nothing waits in front of the position");
  assert.equal(result.statePutFailed, false);
});
