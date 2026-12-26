// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { CollectorRunConfig } from "./collector-runner.ts";
import {
  buildCollectorGapPayload,
  DEFAULT_COLLECTOR_OUTBOX_POLICY,
  runCollectorConnector,
} from "./collector-runner.ts";
import type { TerminalRunCommitRequest } from "./local-device-client.ts";
import { LocalDeviceClient } from "./local-device-client.ts";
import { canonicalTerminalRunCommitEnvelope, hashCanonicalJson } from "./local-device-envelope.ts";
import { LocalDeviceOutbox } from "./local-device-outbox.ts";

const CAP_SETTING = "PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN";
const CAP_SETTING_ERROR = /PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN must be a positive integer/u;
const STATE_READ_REACHED = /fixture reached state read after scan admission/u;

test("an acknowledged scan-budget gap lets the next run scan with any configured enqueue cap", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "collector-enqueue-cap-"));
  const previous = process.env[CAP_SETTING];
  t.after(async () => {
    if (previous === undefined) {
      delete process.env[CAP_SETTING];
    } else {
      process.env[CAP_SETTING] = previous;
    }
    await rm(root, { force: true, recursive: true });
  });

  t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected network call from the cap fixture")));
  const heartbeat = t.mock.method(LocalDeviceClient.prototype, "heartbeat", async () => ({ ok: true as const }));
  // Stop between scan admission and the connector spawn; this fixture never scans or ingests.
  const stateRead = t.mock.method(LocalDeviceClient.prototype, "getSourceInstanceState", () =>
    Promise.reject(new Error("fixture reached state read after scan admission"))
  );
  const sourceInstanceId = "cap-test-source";
  const connectorId = "cap-test-connector";
  const queuePath = join(root, "outbox.sqlite");
  const recordedCap = DEFAULT_COLLECTOR_OUTBOX_POLICY.maxEnqueuedBatchesPerRun;
  const queue = new LocalDeviceOutbox({ path: queuePath });
  try {
    queue.enqueue({
      id: "cap-test-gap",
      kind: "gap",
      payload: buildCollectorGapPayload(
        {
          connectorId,
          details: `enqueued ${recordedCap} batches >= run batch limit ${recordedCap}`,
          reason: "policy_budget",
          retryable: true,
          sourceInstanceId,
        },
        "2026-01-01T00:00:00.000Z"
      ),
      sourceInstanceId,
    });
    const [claim] = queue.claimReady({ holder: "cap-test", leaseMs: 10_000, sourceInstanceId });
    assert.ok(claim);
    queue.acknowledge({ holder: "cap-test", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    queue.close();
  }
  const config: CollectorRunConfig = {
    autoPrune: { enabled: false },
    baseUrl: "https://collector.invalid",
    connector: {
      args: [],
      command: "must-not-launch",
      connector_id: connectorId,
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: ["records"],
    },
    deviceId: "fixture",
    deviceToken: "",
    executionRoot: root,
    // Each stopped run leaves a failure report that the next run tries to send first.
    outboxPolicy: { maxRetryAfterMs: 1, retryBackoffMs: 1 },
    queuePath,
    sourceInstanceId,
  };

  delete process.env[CAP_SETTING];
  await assert.rejects(runCollectorConnector(config), STATE_READ_REACHED);
  process.env[CAP_SETTING] = String(recordedCap - 1);
  await assert.rejects(runCollectorConnector(config), STATE_READ_REACHED);
  process.env[CAP_SETTING] = String(recordedCap + 1);
  await assert.rejects(runCollectorConnector(config), STATE_READ_REACHED);
  assert.equal(stateRead.mock.callCount(), 3);

  const heartbeats = heartbeat.mock.callCount();
  for (const invalid of ["", "0", "-1", "1.5", "not-a-number", "9007199254740992"]) {
    process.env[CAP_SETTING] = invalid;
    // biome-ignore lint/performance/noAwaitInLoops: Keep each process environment setting stable until the awaited validation returns.
    await assert.rejects(runCollectorConnector(config), CAP_SETTING_ERROR);
  }
  assert.equal(heartbeat.mock.callCount(), heartbeats);

  const readBack = new LocalDeviceOutbox({ path: queuePath });
  try {
    assert.equal(readBack.get("cap-test-gap")?.status, "succeeded");
  } finally {
    readBack.close();
  }
});

interface CapRecord {
  data: Record<string, unknown>;
  key: string;
  op?: "delete";
}

/** A local synthetic history and a recording fetch fixture; no external server. */
async function runCapFixture(t: TestContext, recordCount: number) {
  const root = await mkdtemp(join(tmpdir(), "collector-exact-cap-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const connectorPath = join(root, "connector.mjs");
  const sourcePath = join(root, "source.json");
  const setSource = (records: readonly CapRecord[]) => writeFile(sourcePath, JSON.stringify(records));
  await setSource(Array.from({ length: recordCount }, (_, i) => ({ key: `r-${i}`, data: { value: i } })));
  await writeFile(
    connectorPath,
    `
    import { readFileSync } from "node:fs";
    process.stdin.once("data", () => {
      const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
      const records = JSON.parse(readFileSync(process.argv[2], "utf8"));
      for (const record of records) {
        send({
          type: "RECORD", stream: "records", ...record,
          emitted_at: "2026-01-01T00:00:00.000Z",
        });
      }
      send({ type: "STATE", stream: "records", cursor: "end" });
      send({ type: "DONE", status: "succeeded", records_emitted: records.length });
    });
  `
  );
  let sequence = 0;
  let state: Record<string, unknown> = {};
  const received: string[] = [];
  const operations: { record_key: string; op?: "delete" }[] = [];
  const gaps: string[] = [];
  const commits: TerminalRunCommitRequest[] = [];
  const answer = (value: unknown) => Promise.resolve(Response.json(value));
  t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, "collector.invalid");
    const body = JSON.parse(String(init.body ?? "{}"));
    if (url.pathname.endsWith("/heartbeat")) {
      return answer({ status: "accepted" });
    }
    if (url.pathname.endsWith("/state")) {
      if (init.method === "PUT") {
        ({ state } = body);
      }
      return answer({ connector_instance_id: "fixture-connection", state });
    }
    if (url.pathname.endsWith("/run-starts")) {
      sequence += 1;
      return answer({ object: "device_run_start", run_id: body.run_id, run_sequence: sequence, storage_epoch: 1 });
    }
    if (url.pathname.endsWith("/ingest-batches")) {
      const records = body.records as { record_key: string; op?: "delete" }[];
      received.push(...records.map((record) => record.record_key));
      operations.push(...records.map(({ record_key, op }) => ({ record_key, ...(op === undefined ? {} : { op }) })));
      return answer({
        accepted_record_count: body.records.length,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      });
    }
    if (url.pathname.endsWith("/local-collector-gaps/recovered")) {
      return answer({ object: "device_local_collector_gap", reason: body.reason, status: "recovered" });
    }
    if (url.pathname.endsWith("/local-collector-gaps")) {
      gaps.push(body.reason);
      return answer({ object: "device_local_collector_gap", reason: body.reason, status: "pending" });
    }
    if (url.pathname.endsWith("/terminal-run-commits")) {
      commits.push(body);
      state = { ...state, ...body.state_delta };
      return answer({
        commit_id: body.commit_id,
        envelope_hash: hashCanonicalJson(canonicalTerminalRunCommitEnvelope(body)),
        object: "device_terminal_run_commit",
        run_id: body.run_id,
        terminal_event_id: "fixture-event",
      });
    }
    throw new Error(`unexpected cap-fixture request: ${url.pathname}`);
  });
  const run = () =>
    runCollectorConnector({
      autoPrune: { enabled: false },
      baseUrl: "https://collector.invalid",
      batchSize: 2,
      connector: {
        args: [connectorPath, sourcePath],
        command: process.execPath,
        connector_id: "exact-cap-fixture",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["records"],
      },
      deviceId: "fixture",
      deviceToken: "fixture-token",
      executionRoot: root,
      outboxPolicy: { maxEnqueuedBatchesPerRun: 2 },
      queuePath: join(root, "outbox.sqlite"),
      sourceInstanceId: "fixture-source",
    });
  return { run, received, gaps, commits, operations, setSource, state: () => state };
}

test("an exact fit reaches DONE and commits STATE without opening a budget gap", async (t) => {
  const f = await runCapFixture(t, 4);
  const result = await f.run();
  assert.equal(result.enqueuedBatches, 2);
  assert.equal(result.recordsQueued, 4);
  assert.equal(result.scanBudgetExceeded, false);
  assert.equal(result.reading?.state, "complete");
  assert.ok(result.reading?.last_complete_read_at);
  assert.equal(result.done?.status, "succeeded");
  assert.deepEqual(f.gaps, []);
  assert.deepEqual(f.received, ["r-0", "r-1", "r-2", "r-3"]);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.state(), { records: "end" });
});

test("one new record over the cap opens one gap and the next scan sends only the remainder", async (t) => {
  const f = await runCapFixture(t, 5);
  const first = await f.run();
  assert.equal(first.enqueuedBatches, 2);
  assert.equal(first.recordsQueued, 4);
  assert.equal(first.scanBudgetExceeded, true);
  assert.equal(first.reading?.state, "limited");
  assert.equal(first.reading?.last_complete_read_at, null);
  assert.ok(first.reading?.last_progress_at);
  assert.equal(first.flushedState, null);
  assert.deepEqual(f.gaps, ["policy_budget"]);
  assert.deepEqual(f.received, ["r-0", "r-1", "r-2", "r-3"]);
  assert.equal(f.commits.length, 0);
  const next = await f.run();
  assert.equal(next.recordsQueued, 1);
  assert.equal(next.scanBudgetExceeded, false);
  assert.equal(next.reading?.state, "complete");
  assert.ok(next.reading?.last_complete_read_at);
  assert.equal(next.done?.status, "succeeded");
  assert.deepEqual(f.gaps, ["policy_budget"]);
  assert.deepEqual(f.received, ["r-0", "r-1", "r-2", "r-3", "r-4"]);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.state(), { records: "end" });
});

test("a trailing partial batch may use the last available new-record batch", async (t) => {
  const f = await runCapFixture(t, 3);
  const result = await f.run();
  assert.equal(result.enqueuedBatches, 2);
  assert.equal(result.recordsQueued, 3);
  assert.equal(result.scanBudgetExceeded, false);
  assert.deepEqual(f.gaps, []);
  assert.deepEqual(f.received, ["r-0", "r-1", "r-2"]);
  assert.deepEqual(f.state(), { records: "end" });
});

test("a held delete after the last new batch leaves a gap and is delivered on the next scan", async (t) => {
  const f = await runCapFixture(t, 0);
  const remove = { key: "held", data: {}, op: "delete" as const };
  const restored = { key: "held", data: { value: "restored" } };
  const records = Array.from({ length: 6 }, (_, i) => ({ key: `r-${i}`, data: { value: i } }));
  await f.setSource([remove, restored, ...records]);
  const first = await f.run();
  assert.equal(first.scanBudgetExceeded, true);
  assert.equal(f.commits.length, 0);
  const before = f.operations.length;

  await f.setSource([remove, ...records]);
  const capped = await f.run();
  assert.equal(capped.scanBudgetExceeded, true, "the deferred delete still needs delivery");
  assert.equal(capped.enqueuedBatches, 2);
  assert.equal(f.commits.length, 0);
  assert.equal(
    f.operations.slice(before).some((record) => record.record_key === "held"),
    false
  );

  const final = await f.run();
  assert.equal(final.scanBudgetExceeded, false);
  assert.equal(final.done?.status, "succeeded");
  assert.deepEqual(
    f.operations.slice(before).filter((record) => record.record_key === "held"),
    [{ record_key: "held", op: "delete" }]
  );
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.state(), { records: "end" });
});
