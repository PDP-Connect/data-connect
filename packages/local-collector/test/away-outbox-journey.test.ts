// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_COLLECTOR_OUTBOX_POLICY,
  drainCollectorOutbox,
  transformRecordsToCollectorEnvelopes,
} from "../../collector-runtime/src/collector-runner.ts";
import { LocalDeviceHttpError, type IngestBatchRequest, type LocalDeviceClient } from "../../collector-runtime/src/local-device-client.ts";
import { buildLocalDeviceIngestBatchRequest } from "../../collector-runtime/src/local-device-envelope.ts";
import { LocalDeviceOutbox } from "../../collector-runtime/src/local-device-outbox.ts";
import { canonicalCollectorQueuePath } from "../src/durable-state.ts";

const MIN = 60_000;
const SOURCE = "fixture-source";
const CONNECTOR = "fixture_connector";
const DEVICE = "fixture-device";

test("a three-week absence keeps confirmed and ambiguous batches distinct across queue restarts", async t => {
  const root = await mkdtemp(join(tmpdir(), "collector-away-"));
  const files = join(root, "input");
  await mkdir(files);
  const queuePath = canonicalCollectorQueuePath({ stateRoot: root, connectorId: CONNECTOR, sourceInstanceId: SOURCE });
  let now = Date.parse("2026-01-01T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  const open = () => new LocalDeviceOutbox({ path: queuePath, clock: () => new Date(now) });
  let outbox = open();
  // One clean-up in this order: Windows does not delete a queue file that is still open.
  t.after(async () => {
    outbox.close();
    await rm(root, { recursive: true, force: true });
  });
  const server = new Map<string, unknown>();
  const arrivals = new Map<string, number>();
  const deliveries = new Map<string, number>();
  const records = new Map<string, unknown>();
  const known = new Set<string>();
  let sequence = 0;
  let outage = false;
  let refuseOldOnce = false;
  let oldBatch = "";
  const ledger = (request: IngestBatchRequest) => {
    deliveries.set(request.batch_id, (deliveries.get(request.batch_id) ?? 0) + 1);
    for (const row of request.records) {
      const previous = server.get(row.record_key);
      if (previous !== undefined) assert.deepEqual(previous, row.data);
      else {
        server.set(row.record_key, row.data);
        arrivals.set(row.record_key, (arrivals.get(row.record_key) ?? 0) + 1);
      }
    }
  };
  const client: Pick<LocalDeviceClient, "ingestBatch" | "putSourceInstanceState" | "ackLocalCollectorGap"> = {
    ingestBatch: async request => {
      if (outage) throw new LocalDeviceHttpError(503, "");
      if (refuseOldOnce && request.batch_id === oldBatch) {
        refuseOldOnce = false;
        throw new LocalDeviceHttpError(429, "");
      }
      ledger(request);
      return {
        accepted_record_count: request.records.length, rejected_record_count: 0,
        object: "device_ingest_batch_result", status: "accepted", fixture_new_field: "new-server",
      };
    },
    putSourceInstanceState: async () => { throw new Error("unexpected state write"); },
    ackLocalCollectorGap: async () => { throw new Error("unexpected gap write"); },
  };
  const policy = {
    ...DEFAULT_COLLECTOR_OUTBOX_POLICY, drainBatchSize: 1, maxDrainIterations: 1,
    maxDrainDurationMs: 1000, leaseMs: MIN, retryBackoffMs: MIN,
  };
  const pass = () => drainCollectorOutbox({ client, connectorId: CONNECTOR, holderId: "fixture-current", outbox, policy, sourceInstanceId: SOURCE });

  // An invented connector: each input line has a stable record ID. This is
  // deliberately not a claim about any particular connector's file cursor.
  const scan = async () => {
    for (const name of (await readdir(files)).sort()) {
      for (const key of (await readFile(join(files, name), "utf8")).trim().split("\n").filter(Boolean)) {
        if (known.has(key)) continue;
        known.add(key);
        const data = { id: key };
        records.set(key, data);
        const batchId = "fixture-batch-" + (++sequence);
        const batchSeq = sequence;
        const messages = [{ type: "RECORD" as const, data, key, stream: "messages", emitted_at: new Date(now).toISOString() }];
        const envelopes = transformRecordsToCollectorEnvelopes({ batchId, batchSeq, connectorId: CONNECTOR, deviceId: DEVICE, messages, sourceInstanceId: SOURCE });
        outbox.enqueue({
          id: batchId, kind: "record_batch", sourceInstanceId: SOURCE,
          payload: { batchId, batchSeq, connectorId: CONNECTOR, deviceId: DEVICE, records: envelopes, sourceInstanceId: SOURCE },
        });
      }
    }
  };
  const assertAcknowledged = () => {
    for (const row of outbox.list({ sourceInstanceId: SOURCE })) {
      if (row.status !== "succeeded") continue;
      const payload = row.payload as { records: { record_key: string; data: unknown }[] };
      for (const record of payload.records) assert.deepEqual(server.get(record.record_key), record.data, "acknowledged without server record");
    }
  };
  const restart = () => {
    assertAcknowledged();
    outbox.close();
    outbox = open();
    assertAcknowledged();
  };

  await writeFile(join(files, "a"), "old-a\nold-b\n");
  await writeFile(join(files, "b"), "replaced-original\n");
  await writeFile(join(files, "c"), "removed-original\n");
  await scan();
  assert.equal((await pass()).sent, 1);
  // Crash cut: batch reached the fake server, but its acknowledgement never
  // reached the queue. The real persisted lease remains, not a synthetic sent row.
  const [uncertain] = outbox.claimReady({ sourceInstanceId: SOURCE, holder: "fixture-crashed", limit: 1, leaseMs: MIN });
  assert.ok(uncertain);
  oldBatch = uncertain.id;
  const body = uncertain.payload as Parameters<typeof buildLocalDeviceIngestBatchRequest>[0];
  ledger(buildLocalDeviceIngestBatchRequest(body));
  assert.equal(outbox.summary({ sourceInstanceId: SOURCE }).succeeded, 1);
  assertAcknowledged();
  outbox.close();

  now += 21 * 24 * 60 * MIN;
  await writeFile(join(files, "a"), "old-a\nold-b\ngrown\n");
  await writeFile(join(files, "b"), "replaced-new\n");
  await rm(join(files, "c")); // only an invented local fixture
  await writeFile(join(files, "d"), "new-file\n");
  outbox = open();
  assert.equal(outbox.recoverExpiredLeases({ sourceInstanceId: SOURCE }), 1);
  await scan();
  outage = true;
  assert.equal((await pass()).sent, 0);
  assertAcknowledged();
  now += 5 * MIN;
  outage = false;
  refuseOldOnce = true;
  assert.equal((await pass()).sent, 0);
  assert.equal(refuseOldOnce, false, "the old batch encountered the selective retryable refusal");
  assertAcknowledged();
  restart();
  now += 5 * MIN;
  let passes = 0;
  while (passes < 16 && outbox.summary({ sourceInstanceId: SOURCE }).ready > 0) {
    await pass();
    passes += 1;
    assertAcknowledged();
    if (passes === 2) {
      const [cut] = outbox.claimReady({ sourceInstanceId: SOURCE, holder: "fixture-second-crash", limit: 1, leaseMs: MIN });
      assert.ok(cut, "another batch must remain when the second crash cuts the pass");
      ledger(buildLocalDeviceIngestBatchRequest(cut.payload as Parameters<typeof buildLocalDeviceIngestBatchRequest>[0]));
      restart();
      now += 5 * MIN;
      assert.equal(outbox.recoverExpiredLeases({ sourceInstanceId: SOURCE }), 1);
      assertAcknowledged();
    }
    now += 5 * MIN;
  }
  assert.ok(passes < 16);
  const summary = outbox.summary({ sourceInstanceId: SOURCE });
  assert.equal(summary.ready + summary.leased + summary.deadLetter, 0);
  assert.equal(summary.succeeded, records.size);
  assert.deepEqual([...server.entries()].sort(), [...records.entries()].sort());
  assert.ok([...arrivals.values()].every(n => n === 1));
  assert.equal(deliveries.get(oldBatch), 2, "the ambiguous original was actually replayed once");
  assert.equal((await pass()).sent, 0, "an empty drain must report no sent batch");
  assertAcknowledged();
});
