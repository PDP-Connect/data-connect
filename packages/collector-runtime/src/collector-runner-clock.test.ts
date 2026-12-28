// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A computer whose clock was a day ahead, and was then set right, keeps a queue file with times that have not come yet.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { runCollectorConnector } from "./collector-runner.ts";
import { buildLocalDeviceRecordEnvelope } from "./local-device-envelope.ts";
import { LocalDeviceOutbox, SERVER_PAUSE_MARK } from "./local-device-outbox.ts";

const SOURCE = "clock-source";
const DAY_MS = 24 * 60 * 60 * 1000;

const CONNECTOR_SCRIPT = `
process.stdin.once("data", () => {
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  send({ type: "RECORD", stream: "messages", key: "new", data: { text: "new" }, emitted_at: "2026-01-01T00:00:00.000Z" });
  send({ type: "STATE", stream: "messages", cursor: "end" });
  send({ type: "DONE", status: "succeeded", records_emitted: 1 });
});
`;

interface Fixture {
  readonly queuePath: string;
  run: () => ReturnType<typeof runCollectorConnector>;
  /** Each batch the server took, and when. */
  readonly sent: { at: number; keys: string[] }[];
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "collector-clock-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const connectorPath = join(root, "connector.mjs");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);
  const sent: Fixture["sent"] = [];
  t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    if (url.pathname.endsWith("/ingest-batches")) {
      const keys = (body.records as { record_key: string }[]).map((record) => record.record_key);
      sent.push({ at: Date.now(), keys });
      return Promise.resolve(
        Response.json({
          accepted_record_count: keys.length,
          object: "device_ingest_batch_result",
          rejected_record_count: 0,
          status: "accepted",
        })
      );
    }
    if (url.pathname.endsWith("/state")) {
      return Promise.resolve(Response.json({ connector_instance_id: "", state: {} }));
    }
    if (url.pathname.includes("/local-collector-gaps")) {
      return Promise.resolve(Response.json({ object: "device_local_collector_gap", status: "pending" }));
    }
    return Promise.resolve(Response.json({ status: "accepted" }));
  });
  const queuePath = join(root, "outbox.sqlite");
  return {
    queuePath,
    run: () =>
      runCollectorConnector({
        baseUrl: "https://collector.invalid",
        connector: {
          args: [connectorPath],
          command: process.execPath,
          connector_id: "fixture-clock",
          protocol_capabilities: [],
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "fixture",
        deviceToken: "fixture",
        executionRoot: root,
        queuePath,
        sourceInstanceId: SOURCE,
      }),
    sent,
  };
}

/** Writes to the queue file as a run did while the clock was `aheadMs` ahead. */
function whileClockWasAhead(queuePath: string, write: (outbox: LocalDeviceOutbox) => void, aheadMs = DAY_MS): void {
  const outbox = new LocalDeviceOutbox({ clock: () => new Date(Date.now() + aheadMs), path: queuePath });
  try {
    write(outbox);
  } finally {
    outbox.close();
  }
}

function queueBatch(outbox: LocalDeviceOutbox): void {
  const batch = {
    batchId: "queued",
    batchSeq: 0,
    connectorId: "fixture-clock",
    deviceId: "fixture",
    sourceInstanceId: SOURCE,
  };
  const record = {
    data: { text: "queued" },
    emitted_at: "2026-01-01T00:00:00.000Z",
    key: "queued",
    stream: "messages",
    type: "RECORD" as const,
  };
  outbox.enqueue({
    id: "queued",
    kind: "record_batch",
    payload: { ...batch, records: [buildLocalDeviceRecordEnvelope({ ...batch, record })] },
    sourceInstanceId: SOURCE,
  });
}

/** The queued batch was sent once and failed, with a wait of `waitMs` before the next try. */
function queueFailedBatch(outbox: LocalDeviceOutbox, error: string, waitMs: number): void {
  queueBatch(outbox);
  const [row] = outbox.claimReady({ holder: "earlier-run", leaseMs: 300_000, limit: 1, sourceInstanceId: SOURCE });
  assert.ok(row);
  outbox.failRetryable({
    error,
    holder: "earlier-run",
    id: row.id,
    leaseEpoch: row.lease_epoch,
    retryBackoffMs: waitMs,
  });
}

const sentKeys = (lane: Fixture) => lane.sent.flatMap((batch) => batch.keys);

function queuedRow(queuePath: string) {
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    return outbox.get("queued");
  } finally {
    outbox.close();
  }
}

test("a batch that a run held when the clock was ahead is sent, and the source is read", async (t) => {
  const lane = await fixture(t);
  whileClockWasAhead(lane.queuePath, (outbox) => {
    queueBatch(outbox);
    outbox.claimReady({ holder: "earlier-run", leaseMs: 300_000, limit: 1, sourceInstanceId: SOURCE });
  });

  const result = await lane.run();

  assert.deepEqual(sentKeys(lane), ["queued", "new"]);
  assert.equal(result.recoveredLeases, 1);
});

test("a batch that waits for its next try until a time written ahead is sent", async (t) => {
  const lane = await fixture(t);
  whileClockWasAhead(lane.queuePath, (outbox) => queueFailedBatch(outbox, "fetch failed", 30_000));

  await lane.run();

  assert.deepEqual(sentKeys(lane), ["queued", "new"]);
});

test("a pause the server asked for keeps its length, counted from now", async (t) => {
  const lane = await fixture(t);
  whileClockWasAhead(lane.queuePath, (outbox) => queueFailedBatch(outbox, `${SERVER_PAUSE_MARK}HTTP 429`, 1500));
  const started = Date.now();

  await lane.run();

  assert.deepEqual(sentKeys(lane), ["queued", "new"]);
  assert.ok((lane.sent[0]?.at ?? 0) - started >= 1500, "not before the pause was over");
});

test("a long pause the server asked for still holds after the clock is set right", async (t) => {
  const lane = await fixture(t);
  const hour = 60 * 60 * 1000;
  whileClockWasAhead(lane.queuePath, (outbox) => queueFailedBatch(outbox, `${SERVER_PAUSE_MARK}HTTP 429`, hour));

  await lane.run();
  await lane.run();

  assert.deepEqual(lane.sent, [], "the server asked to wait");
  const due = Date.parse(queuedRow(lane.queuePath)?.next_attempt_at ?? "");
  assert.ok(due <= Date.now() + hour, "due an hour from the first run, not a day and an hour from now");
  assert.ok(due > Date.now() + hour - 60_000);
});
