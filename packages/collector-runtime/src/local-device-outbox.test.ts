// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";

import { recordDeliveryDigests } from "./local-device-envelope.ts";
import {
  __setOutboxMigrationV3FaultHookForTest,
  assertSupportedOutboxSchemaVersion,
  buildLocalDeviceOutboxId,
  classifyDeadLetterError,
  LocalDeviceOutbox,
} from "./local-device-outbox.ts";

test("LocalDeviceOutbox persists ready work and reopens from disk", async (t) => {
  const path = await tempOutboxPath(t);
  const clock = fixedClock("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock, path });
  outbox.enqueue({
    id: "src-1:record_batch:1",
    kind: "record_batch",
    payload: { records: [{ key: "m-1" }] },
    sourceInstanceId: "src-1",
  });
  outbox.close();

  const reopened = new LocalDeviceOutbox({ clock, path });
  try {
    const items = reopened.list();
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "src-1:record_batch:1");
    assert.equal(items[0]?.status, "ready");
    assert.deepEqual(items[0]?.payload, { records: [{ key: "m-1" }] });
    assert.match(items[0]?.body_hash ?? "", /^[a-f0-9]{64}$/u);
  } finally {
    reopened.close();
  }
});

test("record operation payload order survives a queue reopen", async (t) => {
  const path = await tempOutboxPath(t);
  const clock = fixedClock("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock, path });
  const payload = {
    records: [
      { record_key: "synthetic-1", data: {} },
      { record_key: "synthetic-1", data: {}, op: "delete" },
    ],
  };
  outbox.enqueue({ id: "synthetic-batch", kind: "record_batch", payload, sourceInstanceId: "source-1" });
  outbox.close();
  const reopened = new LocalDeviceOutbox({ clock, path });
  try {
    assert.deepEqual(reopened.list()[0]?.payload, payload);
  } finally {
    reopened.close();
  }
});

test("acknowledged v2 terminal coverage survives outbox pruning and reopen", async (t) => {
  const path = await tempOutboxPath(t);
  const payload = {
    collection_boundary: "scope-1",
    terminal_facts: [{ scoped: true, stores: [{ status: "collected", store: "messages" }], stream: "messages" }],
    version: 2,
  };
  const outbox = new LocalDeviceOutbox({ path });
  outbox.enqueue({ id: "coverage-1", kind: "terminal_run_commit", payload, sourceInstanceId: "source-1" });
  const [claimed] = outbox.claimReady({ holder: "worker", leaseMs: 60_000 });
  assert.ok(claimed);
  outbox.acknowledge({
    holder: "worker",
    id: claimed.id,
    leaseEpoch: claimed.lease_epoch,
    terminalAck: { collectionRevision: 7, runId: "run-1", runSequence: 1, storageEpoch: 1 },
  });
  outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "source-1" });
  outbox.close();

  const reopened = new LocalDeviceOutbox({ path });
  try {
    assert.equal(reopened.get("coverage-1"), null);
    const receipt = reopened.latestTerminalCoverageReceipt({ sourceInstanceId: "source-1" });
    assert.ok(receipt?.asOf, "the receipt names its as-of");
    assert.deepEqual(receipt, {
      asOf: {
        acknowledgedAt: receipt.asOf.acknowledgedAt,
        collectionRevision: 7,
        runId: "run-1",
        runSequence: 1,
        storageEpoch: 1,
      },
      collectionBoundary: "scope-1",
      terminalFacts: payload.terminal_facts,
    });
    assert.equal(reopened.latestTerminalCoverageReceipt({ sourceInstanceId: "source-2" }), null);
    reopened.enqueue({
      id: "legacy-2",
      kind: "terminal_run_commit",
      payload: { collection_boundary: "scope-2", terminal_facts: [], version: 1 },
      sourceInstanceId: "source-1",
    });
    const [legacy] = reopened.claimReady({ holder: "worker", leaseMs: 60_000 });
    assert.ok(legacy);
    reopened.acknowledge({ holder: "worker", id: legacy.id, leaseEpoch: legacy.lease_epoch });
    assert.equal(reopened.latestTerminalCoverageReceipt({ sourceInstanceId: "source-1" }), null);
  } finally {
    reopened.close();
  }
});

test("LocalDeviceOutbox supports deterministic ids and idempotent enqueue", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    const id = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["messages", 1],
      sourceInstanceId: "src-1",
    });
    const first = outbox.enqueue({
      id,
      kind: "record_batch",
      payload: { records: [{ key: "m-1" }] },
      sourceInstanceId: "src-1",
    });
    const second = outbox.enqueue({
      id,
      kind: "record_batch",
      payload: { records: [{ key: "m-1" }] },
      sourceInstanceId: "src-1",
    });
    assert.equal(second.id, first.id);
    assert.equal(outbox.list().length, 1);
    assert.throws(
      () =>
        outbox.enqueue({
          id,
          kind: "record_batch",
          payload: { records: [{ key: "different" }] },
          sourceInstanceId: "src-1",
        }),
      /id collision/u
    );
  } finally {
    outbox.close();
  }
});

test("schema v3/v4 migration preserves pending v2 work and accepts terminal run commits", async (t) => {
  const path = await tempOutboxPath(t);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE local_device_outbox (
        id TEXT PRIMARY KEY, source_instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('record_batch', 'checkpoint', 'gap', 'blob_upload')),
        status TEXT NOT NULL CHECK (status IN ('ready', 'leased', 'succeeded', 'dead_letter')),
        payload_json TEXT NOT NULL, body_hash TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
        lease_holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until TEXT,
        last_error TEXT, acknowledged_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE local_device_observed_stream (
        outbox_id TEXT NOT NULL, source_instance_id TEXT NOT NULL, stream TEXT NOT NULL,
        PRIMARY KEY (source_instance_id, stream, outbox_id)
      ) WITHOUT ROWID;
      INSERT INTO local_device_outbox VALUES (
        'pending-v2', 'src-v2', 'checkpoint', 'leased', '{"state":{"cursor":"c1"}}', 'hash-v2',
        3, '2026-08-11T12:00:00.000Z', 'old-worker', 7, '2026-08-11T12:05:00.000Z',
        'retry', NULL, '2026-08-11T11:00:00.000Z', '2026-08-11T12:00:00.000Z'
      );
      PRAGMA user_version = 2;
    `);
  } finally {
    db.close();
  }

  const outbox = new LocalDeviceOutbox({ path });
  try {
    const pending = outbox.get("pending-v2");
    assert.deepEqual(
      pending && {
        acknowledged_at: pending.acknowledged_at,
        attempt_count: pending.attempt_count,
        body_hash: pending.body_hash,
        created_at: pending.created_at,
        last_error: pending.last_error,
        lease_epoch: pending.lease_epoch,
        lease_holder: pending.lease_holder,
        lease_until: pending.lease_until,
        next_attempt_at: pending.next_attempt_at,
        status: pending.status,
        updated_at: pending.updated_at,
      },
      {
        acknowledged_at: null,
        attempt_count: 3,
        body_hash: "hash-v2",
        created_at: "2026-08-11T11:00:00.000Z",
        last_error: "retry",
        lease_epoch: 7,
        lease_holder: "old-worker",
        lease_until: "2026-08-11T12:05:00.000Z",
        next_attempt_at: "2026-08-11T12:00:00.000Z",
        status: "leased",
        updated_at: "2026-08-11T12:00:00.000Z",
      }
    );
    assert.deepEqual(pending?.payload, { state: { cursor: "c1" } });
    outbox.enqueue({
      id: "terminal-v3",
      kind: "terminal_run_commit",
      payload: { commit_id: "commit-1" },
      sourceInstanceId: "src-v2",
    });
    assert.equal(outbox.get("terminal-v3")?.kind, "terminal_run_commit");
  } finally {
    outbox.close();
  }

  const migrated = new DatabaseSync(path, { readOnly: true });
  try {
    const version = migrated.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.equal(version.user_version, 7);
  } finally {
    migrated.close();
  }
});

test("an old v2 binary uses the production version fence to refuse a v3 outbox", async (t) => {
  const path = await tempOutboxPath(t);
  const outbox = new LocalDeviceOutbox({ path });
  outbox.enqueue({
    id: "terminal-v3",
    kind: "terminal_run_commit",
    payload: { commit_id: "commit-1" },
    sourceInstanceId: "src-v3",
  });
  outbox.close();

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    assert.throws(() => assertSupportedOutboxSchemaVersion(version.user_version, 2), /newer than supported version 2/u);
  } finally {
    db.close();
  }
});

test("current binary refuses a future v8 outbox before applying schema", async (t) => {
  const path = await tempOutboxPath(t);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 8");
  db.close();
  assert.throws(() => new LocalDeviceOutbox({ path }), /newer than supported version 7/u);
});

/** Enqueue and acknowledge one v2 terminal record whose single store reads `status`. */
function acknowledgeTerminal(
  outbox: LocalDeviceOutbox,
  runId: string,
  ack: { runSequence: number | null; storageEpoch: number | null; collectionRevision: number | null } | null,
  status = "collected"
): void {
  outbox.enqueue({
    id: `terminal-${runId}`,
    kind: "terminal_run_commit",
    payload: {
      collection_boundary: "scope-1",
      run_id: runId,
      terminal_facts: [{ scoped: true, stores: [{ status, store: runId }], stream: "messages" }],
      version: 2,
    },
    sourceInstanceId: "source-1",
  });
  const [claimed] = outbox.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: "source-1" });
  assert.ok(claimed);
  outbox.acknowledge({
    holder: "worker",
    id: claimed.id,
    leaseEpoch: claimed.lease_epoch,
    ...(ack ? { terminalAck: { ...ack, runId } } : {}),
  });
}

function receiptRun(outbox: LocalDeviceOutbox): string | null {
  const receipt = outbox.latestTerminalCoverageReceipt({ sourceInstanceId: "source-1" });
  return receipt ? (receipt.terminalFacts[0]?.stores[0]?.store ?? null) : null;
}

test("an older run's late ACK does not replace a newer run's receipt", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: await tempOutboxPath(t) });
  try {
    acknowledgeTerminal(outbox, "run-b", { collectionRevision: 10, runSequence: 2, storageEpoch: 1 });
    assert.equal(receiptRun(outbox), "run-b");
    // Run A started first, but its terminal record was acknowledged later.
    acknowledgeTerminal(outbox, "run-a", { collectionRevision: 11, runSequence: 1, storageEpoch: 1 });
    assert.equal(receiptRun(outbox), "run-b", "run B's receipt stays");
    assert.equal(outbox.latestTerminalCoverageReceipt({ sourceInstanceId: "source-1" })?.asOf?.runSequence, 2);
    // A newer epoch orders after every sequence of the old one.
    acknowledgeTerminal(outbox, "run-c", { collectionRevision: 3, runSequence: 1, storageEpoch: 2 });
    assert.equal(receiptRun(outbox), "run-c", "a run issued after a restore step is later");
  } finally {
    outbox.close();
  }
});

test("an ACK without a run sequence clears the evidence and keeps the stored order", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: await tempOutboxPath(t) });
  try {
    acknowledgeTerminal(outbox, "run-b", { collectionRevision: 10, runSequence: 2, storageEpoch: 1 });
    acknowledgeTerminal(outbox, "run-unsequenced", null);
    assert.equal(receiptRun(outbox), null, "an unordered run leaves no evidence");
    acknowledgeTerminal(outbox, "run-a", { collectionRevision: 12, runSequence: 1, storageEpoch: 1 });
    assert.equal(receiptRun(outbox), null, "an older run's late ACK does not restore evidence");
    acknowledgeTerminal(outbox, "run-d", { collectionRevision: 13, runSequence: 3, storageEpoch: 1 });
    assert.equal(receiptRun(outbox), "run-d");
  } finally {
    outbox.close();
  }
});

test("a v5 outbox upgrades and keeps its receipt readable without an as-of", async (t) => {
  const path = await tempOutboxPath(t);
  const current = new LocalDeviceOutbox({ path });
  current.close();
  const raw = new DatabaseSync(path);
  try {
    for (const column of ["run_id", "run_sequence", "storage_epoch", "collection_revision"]) {
      raw.exec(`ALTER TABLE local_device_terminal_coverage_receipts DROP COLUMN ${column}`);
    }
    raw
      .prepare(
        `INSERT INTO local_device_terminal_coverage_receipts
           (source_instance_id, collection_boundary, terminal_facts_json, acknowledged_at) VALUES (?, ?, ?, ?)`
      )
      .run(
        "source-1",
        "scope-1",
        JSON.stringify([{ scoped: true, stores: [{ status: "collected", store: "messages" }], stream: "messages" }]),
        "2026-10-01T00:00:00.000Z"
      );
    raw.exec("PRAGMA user_version = 5");
  } finally {
    raw.close();
  }
  const upgraded = new LocalDeviceOutbox({ path });
  try {
    const receipt = upgraded.latestTerminalCoverageReceipt({ sourceInstanceId: "source-1" });
    assert.equal(receipt?.collectionBoundary, "scope-1", "the v5 receipt stays readable");
    assert.equal(receipt?.asOf, null, "a v5 receipt names no as-of");
    // The first sequenced ACK replaces a receipt that has no sequence.
    acknowledgeTerminal(upgraded, "run-a", { collectionRevision: 4, runSequence: 1, storageEpoch: 1 });
    assert.equal(receiptRun(upgraded), "run-a");
  } finally {
    upgraded.close();
  }
  const version = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal((version.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 7);
  } finally {
    version.close();
  }
});

test("a v6 outbox upgrades, trusts no earlier delivery, and keeps the order of batches that still wait", async (t) => {
  const path = await tempOutboxPath(t);
  const record = (key: string, text: string): Parameters<typeof recordDeliveryDigests>[0] => ({
    data: { text },
    record_key: key,
    stream: "notes",
  });
  const removal = (key: string) => ({ data: {}, op: "delete" as const, record_key: key, stream: "notes" });
  const old = new LocalDeviceOutbox({ path });
  const add = (id: string, kind: "record_batch", payload: unknown) =>
    old.enqueue({ id, kind, payload, sourceInstanceId: "source-1" });
  add("delivered", "record_batch", { records: [record("kept", "a")] });
  const [delivered] = old.claimReady({ holder: "worker", leaseMs: 60_000, limit: 1 });
  assert.ok(delivered);
  old.acknowledge({ holder: "worker", id: delivered.id, leaseEpoch: delivered.lease_epoch });
  add("refused", "record_batch", { records: [removal("back")] });
  const [refused] = old.claimReady({ holder: "worker", leaseMs: 60_000, limit: 1 });
  assert.ok(refused);
  old.deadLetter({ holder: "worker", id: refused.id, error: "refused", leaseEpoch: refused.lease_epoch });
  add("newer", "record_batch", { records: [record("back", "a")] });
  add("unrelated", "record_batch", { records: [record("other", "a")] });
  old.close();
  const raw = new DatabaseSync(path);
  try {
    raw.exec(`
      DROP TABLE local_device_delivered_record;
      DROP TABLE local_device_delivery_destination;
      ALTER TABLE local_device_outbox DROP COLUMN after_earlier_batches;
      PRAGMA user_version = 6;
    `);
  } finally {
    raw.close();
  }

  const upgraded = new LocalDeviceOutbox({ path });
  try {
    const status = (key: string, text: string) =>
      upgraded.deliveryStatus({ digests: recordDeliveryDigests(record(key, text)), sourceInstanceId: "source-1" });
    const send = () => {
      const [item] = upgraded.claimReady({ holder: "worker", leaseMs: 60_000, limit: 1 });
      if (item) {
        upgraded.acknowledge({ holder: "worker", id: item.id, leaseEpoch: item.lease_epoch });
      }
      return item?.id;
    };
    assert.equal(status("kept", "a"), "new", "the file does not say which server holds it");
    assert.equal(send(), "unrelated");
    assert.equal(send(), undefined, "the newer record waits for the refused delete, which may be sent again");
    assert.equal(upgraded.requeueDeadLetters({ sourceInstanceId: "source-1" }).requeued, 1);
    assert.equal(send(), "refused");
    assert.equal(send(), "newer", "the record that came back is what the server ends with");
    assert.equal(status("back", "a"), "same");
    assert.equal(status("back", "b"), "changed_after_delete");

    let runs = 0;
    const bind = (connectorInstanceId: string | null, storageEpoch: number | "unread") => {
      runs += 1;
      return upgraded.bindDeliveredRecords({
        connectorInstanceId,
        runId: `run-${runs}`,
        sourceInstanceId: "source-1",
        start: storageEpoch === "unread" ? storageEpoch : { runSequence: runs, storageEpoch },
      });
    };
    assert.equal(bind("connection-1", "unread"), "unverified");
    assert.equal(status("back", "a"), "same", "a server that could not be asked changes nothing");
    bind("connection-1", 1);
    assert.equal(bind("connection-1", 1), "same");
    upgraded.enqueue({
      id: "position",
      kind: "checkpoint",
      payload: { connectorId: "connector-1", sourceInstanceId: "source-1", state: { messages: "end" } },
      sourceInstanceId: "source-1",
    });
    assert.equal(bind("connection-1", 1), "same");
    assert.ok(upgraded.get("position"), "the same server still gets it");
    assert.equal(bind("connection-1", 2), "moved");
    assert.equal(upgraded.get("position"), null, "a position for the earlier storage goes in the same step");
    assert.equal(status("back", "a"), "new", "a restored server may not hold it");
  } finally {
    upgraded.close();
  }
});

test("a run number the server gives a second time means that the server was restored", async (t) => {
  const path = await tempOutboxPath(t);
  let outbox = new LocalDeviceOutbox({ path });
  const bind = (runId: string, runSequence: number | null | "unread") =>
    outbox.bindDeliveredRecords({
      connectorInstanceId: "connection-1",
      runId,
      sourceInstanceId: "source-1",
      start: typeof runSequence === "number" ? { runSequence, storageEpoch: 1 } : runSequence,
    });
  assert.equal(bind("run-a", 4), "same");
  assert.equal(bind("run-a", 4), "same", "the same run asked again");
  assert.equal(bind("run-b", 7), "same", "other computers had runs in between");
  assert.equal(bind("run-c", "unread"), "unverified");
  assert.equal(bind("run-d", 7), "moved", "the number of run-b, also after a start that was not answered");
  assert.equal(bind("run-e", 5), "moved");
  assert.equal(bind("run-f", 6), "same", "the restored server counts on from there");
  assert.equal(bind("run-g", null), "moved", "an older server names no storage");
  assert.equal(bind("run-h", null), "same");
  assert.equal(bind("run-i", 3), "moved");
  outbox.close();

  // A queue file from before the number was kept.
  const raw = new DatabaseSync(path);
  raw.exec(`
    ALTER TABLE local_device_delivery_destination DROP COLUMN run_id;
    ALTER TABLE local_device_delivery_destination DROP COLUMN run_sequence;
  `);
  raw.close();
  outbox = new LocalDeviceOutbox({ path });
  assert.equal(bind("run-j", 1), "same", "there is no number to compare with yet");
  assert.equal(bind("run-k", 1), "moved");
  outbox.close();
});

test("schema v3 migration failure rolls back, closes, and reopens with v2 bytes and metadata intact", async (t) => {
  const path = await tempOutboxPath(t);
  const db = new DatabaseSync(path);
  const payloadJson = '{"state":{"cursor":"c1\\u0000byte"}}';
  db.exec(`
    CREATE TABLE local_device_outbox (
      id TEXT PRIMARY KEY, source_instance_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('record_batch', 'checkpoint', 'gap', 'blob_upload')),
      status TEXT NOT NULL CHECK (status IN ('ready', 'leased', 'succeeded', 'dead_letter')),
      payload_json TEXT NOT NULL, body_hash TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
      lease_holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until TEXT,
      last_error TEXT, acknowledged_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    PRAGMA user_version = 2;
  `);
  db.prepare("INSERT INTO local_device_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "pending-v2-fault",
    "src-v2",
    "checkpoint",
    "leased",
    payloadJson,
    "hash-original",
    4,
    "2026-08-12T12:00:00.000Z",
    "worker-original",
    9,
    "2026-08-12T12:05:00.000Z",
    "error-original",
    null,
    "2026-08-12T11:00:00.000Z",
    "2026-08-12T12:00:00.000Z"
  );
  db.close();

  __setOutboxMigrationV3FaultHookForTest(() => {
    throw new Error("injected migration failure");
  });
  assert.throws(() => new LocalDeviceOutbox({ path }), /injected migration failure/u);
  __setOutboxMigrationV3FaultHookForTest(null);

  const unchanged = new DatabaseSync(path, { readOnly: true });
  const version = unchanged.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  const row = unchanged.prepare("SELECT * FROM local_device_outbox WHERE id = ?").get("pending-v2-fault") as Record<
    string,
    unknown
  >;
  assert.equal(version.user_version, 2);
  assert.equal(row.payload_json, payloadJson);
  assert.equal(row.body_hash, "hash-original");
  assert.equal(row.lease_holder, "worker-original");
  assert.equal(row.lease_epoch, 9);
  assert.equal(row.attempt_count, 4);
  assert.equal(row.last_error, "error-original");
  unchanged.close();

  const reopened = new LocalDeviceOutbox({ path });
  try {
    assert.equal(reopened.get("pending-v2-fault")?.body_hash, "hash-original");
  } finally {
    reopened.close();
    __setOutboxMigrationV3FaultHookForTest(null);
  }
});

test("LocalDeviceOutbox claims ready work with holder, epoch, and lease deadline", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:checkpoint:1",
      kind: "checkpoint",
      payload: { state: "cursor-1", stream: "messages" },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-2:gap:1",
      kind: "gap",
      payload: { reason: "policy_budget" },
      sourceInstanceId: "src-2",
    });

    const claimed = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 30_000,
      sourceInstanceId: "src-1",
    });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]?.id, "src-1:checkpoint:1");
    assert.equal(claimed[0]?.status, "leased");
    assert.equal(claimed[0]?.lease_holder, "worker-a");
    assert.equal(claimed[0]?.lease_epoch, 1);
    assert.equal(claimed[0]?.lease_until, "2026-05-19T12:00:30.000Z");

    // The src-2 item remains ready and independently claimable.
    assert.equal(outbox.summary({ sourceInstanceId: "src-2" }).ready, 1);

    now = new Date("2026-05-19T12:00:31.000Z");
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).staleLeases, 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox can exclude checkpoint rows while batch-claiming ready work", () => {
  const outbox = new LocalDeviceOutbox({
    clock: () => new Date("2026-05-19T12:00:00.000Z"),
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { records: [1] },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-1:checkpoint:1",
      kind: "checkpoint",
      payload: { state: { cursor: "c1" } },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-1:record_batch:2",
      kind: "record_batch",
      payload: { records: [2] },
      sourceInstanceId: "src-1",
    });

    const claimed = outbox.claimReady({
      excludeKinds: ["checkpoint"],
      holder: "worker-a",
      leaseMs: 30_000,
      limit: 4,
      sourceInstanceId: "src-1",
    });

    assert.deepEqual(
      claimed.map((item) => item.id),
      ["src-1:record_batch:1", "src-1:record_batch:2"]
    );
    assert.equal(outbox.get("src-1:checkpoint:1")?.status, "ready");
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox recovers expired leases and fences stale acknowledgements", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-1",
    });
    const firstClaim = outbox.claimReady({ holder: "worker-a", leaseMs: 1000 });
    assert.equal(firstClaim[0]?.lease_epoch, 1);

    now = new Date("2026-05-19T12:00:02.000Z");
    assert.equal(outbox.recoverExpiredLeases(), 1);
    const secondClaim = outbox.claimReady({
      holder: "worker-b",
      leaseMs: 60_000,
    });
    assert.equal(secondClaim[0]?.lease_holder, "worker-b");
    assert.equal(secondClaim[0]?.lease_epoch, 2);

    assert.throws(
      () =>
        outbox.acknowledge({
          holder: "worker-a",
          id: "src-1:record_batch:1",
          leaseEpoch: 1,
        }),
      /lease not current/u
    );

    outbox.acknowledge({
      holder: "worker-b",
      id: "src-1:record_batch:1",
      leaseEpoch: 2,
    });
    const item = outbox.get("src-1:record_batch:1");
    assert.equal(item?.status, "succeeded");
    assert.equal(item?.acknowledged_at, "2026-05-19T12:00:02.000Z");
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox handles retry and dead-letter transitions", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:blob_upload:1",
      kind: "blob_upload",
      payload: { blob: "b1" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000 });
    assert.ok(claim);
    outbox.failRetryable({
      error: "temporary 503",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
      retryBackoffMs: 15_000,
    });

    let item = outbox.get(claim.id);
    assert.equal(item?.status, "ready");
    assert.equal(item?.attempt_count, 1);
    assert.equal(item?.next_attempt_at, "2026-05-19T12:00:15.000Z");
    assert.equal(item?.last_error, "temporary 503");
    assert.equal(outbox.claimReady({ holder: "worker-a", leaseMs: 60_000 }).length, 0);

    now = new Date("2026-05-19T12:00:16.000Z");
    const [retryClaim] = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 60_000,
    });
    assert.ok(retryClaim);
    outbox.deadLetter({
      error: "parse failure",
      holder: "worker-a",
      id: retryClaim.id,
      leaseEpoch: retryClaim.lease_epoch,
    });
    item = outbox.get(retryClaim.id);
    assert.equal(item?.status, "dead_letter");
    assert.equal(item?.attempt_count, 2);
    assert.equal(item?.last_error, "parse failure");
    assert.equal(outbox.summary().deadLetter, 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox requeues dead letters by source, kind, and limit", () => {
  const outbox = new LocalDeviceOutbox({
    clock: fixedClock("2026-05-19T12:00:00.000Z"),
    path: ":memory:",
  });
  try {
    for (const [id, kind, sourceInstanceId] of [
      ["src-1:record_batch:1", "record_batch", "src-1"],
      ["src-1:record_batch:2", "record_batch", "src-1"],
      ["src-1:gap:1", "gap", "src-1"],
      ["src-2:record_batch:1", "record_batch", "src-2"],
    ] as const) {
      outbox.enqueue({
        id,
        kind,
        payload: { id, secret: "not surfaced" },
        sourceInstanceId,
      });
      const [claim] = outbox.claimReady({
        holder: "worker-a",
        leaseMs: 60_000,
        sourceInstanceId,
      });
      assert.ok(claim);
      outbox.deadLetter({
        error: "terminal",
        holder: "worker-a",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    }

    assert.deepEqual(
      outbox.requeueDeadLetters({
        dryRun: true,
        kind: "record_batch",
        limit: 1,
        sourceInstanceId: "src-1",
      }),
      { matched: 1, requeued: 0 }
    );
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).deadLetter, 3);

    assert.deepEqual(
      outbox.requeueDeadLetters({
        kind: "record_batch",
        limit: 1,
        sourceInstanceId: "src-1",
      }),
      { matched: 1, requeued: 1 }
    );

    const summary = outbox.summary({ sourceInstanceId: "src-1" });
    assert.equal(summary.ready, 1);
    assert.equal(summary.deadLetter, 2);
    const requeued = outbox.get("src-1:record_batch:1");
    assert.equal(requeued?.status, "ready");
    assert.equal(requeued?.attempt_count, 0);
    assert.equal(requeued?.last_error, null);

    assert.equal(outbox.summary({ sourceInstanceId: "src-2" }).deadLetter, 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox only retires rejected terminal evidence after an accepted replacement", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const path = ":memory:";
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  const oldId = "src-terminal:old-terminal";
  const replacementId = "src-terminal:new-terminal";
  const terminalIdentity = {
    collection_boundary: "scope-1",
    connector_id: "claude-code",
    connector_instance_id: "cin-1",
    device_id: "device-1",
    run_id: "run-old",
    source_instance_id: "src-terminal",
  };
  try {
    outbox.enqueue({
      id: oldId,
      kind: "terminal_run_commit",
      payload: { ...terminalIdentity, commit_id: "old-commit", state_delta: {}, terminal_facts: [], version: 1 },
      sourceInstanceId: "src-terminal",
    });
    const [oldClaim] = outbox.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: "src-terminal" });
    assert.ok(oldClaim);
    outbox.deadLetter({
      error: "local device request failed: 400 invalid_request",
      holder: "worker",
      id: oldClaim.id,
      leaseEpoch: oldClaim.lease_epoch,
    });

    assert.deepEqual(
      outbox.requeueDeadLetters({ kind: "terminal_run_commit", sourceInstanceId: "src-terminal" }),
      { matched: 0, requeued: 0 },
      "blind retry must not resend the invalid terminal bytes"
    );
    assert.equal(outbox.get(oldId)?.status, "dead_letter");

    now = new Date("2026-05-19T12:01:00.000Z");
    outbox.enqueue({
      id: replacementId,
      kind: "terminal_run_commit",
      payload: {
        ...terminalIdentity,
        commit_id: "new-commit",
        run_id: "run-new",
        state_delta: {},
        terminal_facts: [],
        version: 1,
      },
      sourceInstanceId: "src-terminal",
    });
    assert.throws(
      () =>
        outbox.retireDeadLetteredTerminalCommits({
          collectionBoundary: "scope-1",
          connectorId: "claude-code",
          connectorInstanceId: "cin-1",
          replacementId,
          sourceInstanceId: "src-terminal",
        }),
      /not acknowledged/u
    );
    assert.equal(outbox.isTerminalCommitSuperseded(oldId), false);
    assert.equal(outbox.summary({ sourceInstanceId: "src-terminal" }).deadLetter, 1);

    const [replacementClaim] = outbox.claimReady({
      holder: "worker",
      leaseMs: 60_000,
      sourceInstanceId: "src-terminal",
    });
    assert.ok(replacementClaim);
    outbox.acknowledge({ holder: "worker", id: replacementClaim.id, leaseEpoch: replacementClaim.lease_epoch });
    assert.equal(
      outbox.retireDeadLetteredTerminalCommits({
        collectionBoundary: "scope-1",
        connectorId: "claude-code",
        connectorInstanceId: "cin-1",
        replacementId,
        sourceInstanceId: "src-terminal",
      }),
      1
    );

    const retained = outbox.get(oldId);
    assert.equal(retained?.status, "dead_letter");
    assert.deepEqual(retained?.payload, {
      ...terminalIdentity,
      commit_id: "old-commit",
      state_delta: {},
      terminal_facts: [],
      version: 1,
    });
    assert.equal(outbox.isTerminalCommitSuperseded(oldId), true);
    assert.equal(outbox.summary({ sourceInstanceId: "src-terminal" }).deadLetter, 0);
    assert.equal(outbox.deadLetterErrorSummary({ sourceInstanceId: "src-terminal" }).dead_letter_count, 0);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox requeues dead letters by redacted error class", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  const sourceInstanceId = "src-1";
  try {
    for (const [id, error] of [
      ["src-1:record_batch:502", "local device request failed: 502"],
      ["src-1:record_batch:timeout", "local device request timed out after 30000ms"],
      ["src-1:record_batch:400", "local device request failed: 400 invalid_request"],
    ] as const) {
      outbox.enqueue({
        id,
        kind: "record_batch",
        payload: { id },
        sourceInstanceId,
      });
      const [claim] = outbox.claimReady({
        holder: "worker-a",
        leaseMs: 60_000,
        sourceInstanceId,
      });
      assert.ok(claim);
      outbox.deadLetter({
        error,
        holder: "worker-a",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    }

    const transientClassPattern =
      /^(?:local device request failed: (?:408|429|5\d\d)(?:\b|$)|local device request timed out after\b)/iu;

    assert.deepEqual(
      outbox.requeueDeadLetters({
        dryRun: true,
        errorClassPattern: transientClassPattern,
        sourceInstanceId,
      }),
      { matched: 2, requeued: 0 }
    );

    assert.deepEqual(
      outbox.requeueDeadLetters({
        errorClassPattern: transientClassPattern,
        sourceInstanceId,
      }),
      { matched: 2, requeued: 2 }
    );

    assert.equal(outbox.get("src-1:record_batch:502")?.status, "ready");
    assert.equal(outbox.get("src-1:record_batch:timeout")?.status, "ready");
    assert.equal(outbox.get("src-1:record_batch:400")?.status, "dead_letter");
    assert.equal(outbox.summary({ sourceInstanceId }).deadLetter, 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox reopens only a succeeded row, as ready, and leaves other rows alone", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    outbox.enqueue({
      id: "src-1:gap:first",
      kind: "gap",
      payload: { reason: "connector_child_failure" },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-1:gap:second",
      kind: "gap",
      payload: { reason: "connector_child_failure" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 60_000,
      limit: 1,
      sourceInstanceId: "src-1",
    });
    assert.ok(claim);
    outbox.acknowledge({
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
    const otherId = claim.id === "src-1:gap:first" ? "src-1:gap:second" : "src-1:gap:first";

    assert.equal(outbox.reopenSucceeded(otherId), false, "a ready row is not reopened");
    assert.equal(outbox.get(otherId)?.status, "ready");
    assert.equal(outbox.reopenSucceeded(claim.id), true);
    assert.equal(outbox.get(claim.id)?.status, "ready");
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).ready, 2);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox deletes only succeeded rows by id", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    outbox.enqueue({
      id: "src-1:gap:succeeded",
      kind: "gap",
      payload: { reason: "policy_budget" },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-1:gap:ready",
      kind: "gap",
      payload: { reason: "policy_budget" },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 60_000,
      limit: 1,
      sourceInstanceId: "src-1",
    });
    assert.ok(claim);
    outbox.acknowledge({
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
    const otherId = claim.id === "src-1:gap:succeeded" ? "src-1:gap:ready" : "src-1:gap:succeeded";

    assert.equal(outbox.deleteSucceeded(claim.id), true);
    assert.equal(outbox.get(claim.id), null);
    assert.equal(outbox.deleteSucceeded(otherId), false);
    assert.equal(outbox.get(otherId)?.status, "ready");
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox rejects lease transitions after expiry even before recovery", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 1000 });
    assert.ok(claim);

    now = new Date("2026-05-19T12:00:02.000Z");
    assert.throws(
      () =>
        outbox.acknowledge({
          holder: "worker-a",
          id: claim.id,
          leaseEpoch: claim.lease_epoch,
        }),
      /lease not current/u
    );
    assert.throws(
      () =>
        outbox.failRetryable({
          error: "late retry",
          holder: "worker-a",
          id: claim.id,
          leaseEpoch: claim.lease_epoch,
          retryBackoffMs: 1000,
        }),
      /lease not current/u
    );
    assert.throws(
      () =>
        outbox.deadLetter({
          error: "late dead-letter",
          holder: "worker-a",
          id: claim.id,
          leaseEpoch: claim.lease_epoch,
        }),
      /lease not current/u
    );

    assert.equal(outbox.recoverExpiredLeases({ sourceInstanceId: "src-1" }), 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox renews only the current unexpired lease holder", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 1000 });
    assert.ok(claim);
    const renewed = outbox.renewLease({
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
      leaseMs: 60_000,
    });
    assert.equal(renewed.lease_until, "2026-05-19T12:01:00.000Z");

    assert.throws(
      () =>
        outbox.renewLease({
          holder: "worker-b",
          id: claim.id,
          leaseEpoch: claim.lease_epoch,
          leaseMs: 60_000,
        }),
      /lease not current/u
    );

    now = new Date("2026-05-19T12:01:01.000Z");
    assert.throws(
      () =>
        outbox.renewLease({
          holder: "worker-a",
          id: claim.id,
          leaseEpoch: claim.lease_epoch,
          leaseMs: 60_000,
        }),
      /lease not current/u
    );
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox can recover expired leases by source instance", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    for (const sourceInstanceId of ["src-1", "src-2"]) {
      outbox.enqueue({
        id: `${sourceInstanceId}:record_batch:1`,
        kind: "record_batch",
        payload: { records: [] },
        sourceInstanceId,
      });
      outbox.claimReady({
        holder: "worker-a",
        leaseMs: 1000,
        sourceInstanceId,
      });
    }

    now = new Date("2026-05-19T12:00:02.000Z");
    assert.equal(outbox.recoverExpiredLeases({ sourceInstanceId: "src-1" }), 1);
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).ready, 1);
    assert.equal(outbox.summary({ sourceInstanceId: "src-2" }).leased, 1);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox.summary aggregates large queues with one SQL pass", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: ":memory:",
  });
  try {
    const sourceInstanceId = "src-bulk";
    const futureBackoff = new Date("2026-05-19T13:00:00.000Z");
    for (let index = 0; index < 250; index += 1) {
      outbox.enqueue({
        id: `${sourceInstanceId}:record_batch:${index}`,
        kind: "record_batch",
        payload: { records: [{ key: `m-${index}` }] },
        sourceInstanceId,
      });
    }
    // 50 of them get pushed into "retrying" (status=ready, next_attempt_at in the future)
    for (let index = 0; index < 50; index += 1) {
      const [claim] = outbox.claimReady({
        holder: "worker-bulk",
        leaseMs: 60_000,
        sourceInstanceId,
      });
      assert.ok(claim);
      outbox.failRetryable({
        error: "503",
        holder: "worker-bulk",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
        retryBackoffMs: futureBackoff.getTime() - now.getTime(),
      });
    }
    // 20 succeed.
    for (let index = 0; index < 20; index += 1) {
      const [claim] = outbox.claimReady({
        holder: "worker-bulk",
        leaseMs: 60_000,
        sourceInstanceId,
      });
      assert.ok(claim);
      outbox.acknowledge({
        holder: "worker-bulk",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    }
    // 5 currently leased; advance clock so 3 of them become stale.
    const longLease: { id: string; epoch: number }[] = [];
    for (let index = 0; index < 5; index += 1) {
      const [claim] = outbox.claimReady({
        holder: "worker-bulk",
        leaseMs: index < 3 ? 1000 : 60_000,
        sourceInstanceId,
      });
      assert.ok(claim);
      longLease.push({ epoch: claim.lease_epoch, id: claim.id });
    }
    now = new Date("2026-05-19T12:00:02.000Z");

    const summary = outbox.summary({ sourceInstanceId });
    // 250 enqueued total
    assert.equal(summary.total, 250);
    // 20 succeeded
    assert.equal(summary.succeeded, 20);
    // 5 still leased
    assert.equal(summary.leased, 5);
    // 3 of the leases have expired
    assert.equal(summary.staleLeases, 3);
    // 50 retrying (their next_attempt_at is in the future)
    assert.equal(summary.retrying, 50);
    // ready = total - succeeded - leased - deadLetter = 250 - 20 - 5 = 225
    assert.equal(summary.ready, 225);
    assert.equal(summary.deadLetter, 0);
    assert.ok(summary.oldestReadyAt);
    // oldestReadyAt covers all 225 ready rows (175 never-failed + 50 retried);
    // oldestRetryingAt is scoped to only the 50 that actually failed once via
    // failRetryable (attempt_count > 0) and must not be null here.
    assert.ok(summary.oldestRetryingAt);
    // The aggregate summary must agree with the slow per-row computation:
    const items = outbox.list({ sourceInstanceId });
    const slow = {
      deadLetter: items.filter((i) => i.status === "dead_letter").length,
      leased: items.filter((i) => i.status === "leased").length,
      ready: items.filter((i) => i.status === "ready").length,
      succeeded: items.filter((i) => i.status === "succeeded").length,
    };
    assert.equal(summary.ready, slow.ready);
    assert.equal(summary.leased, slow.leased);
    assert.equal(summary.succeeded, slow.succeeded);
    assert.equal(summary.deadLetter, slow.deadLetter);
    // Avoid unused-var warning
    assert.equal(longLease.length, 5);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox.summary: a never-failed backlog has oldestReadyAt but no oldestRetryingAt", () => {
  // Simulates a large healthy first drain: rows enqueued and still ready,
  // none of them has ever failed (attempt_count stays 0 for all of them).
  // oldestReadyAt ages with the queue; oldestRetryingAt must stay null,
  // since age alone is not retry/failure evidence.
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    const sourceInstanceId = "src-never-failed";
    for (let index = 0; index < 10; index += 1) {
      outbox.enqueue({
        id: `${sourceInstanceId}:record_batch:${index}`,
        kind: "record_batch",
        payload: { records: [{ key: `m-${index}` }] },
        sourceInstanceId,
      });
    }
    const summary = outbox.summary({ sourceInstanceId });
    assert.equal(summary.ready, 10);
    assert.ok(summary.oldestReadyAt);
    assert.equal(summary.oldestRetryingAt, null);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox.summary: a row that fails once then a fresh row is enqueued keeps oldestRetryingAt scoped to the failed row", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    const sourceInstanceId = "src-mixed";
    outbox.enqueue({
      id: `${sourceInstanceId}:record_batch:failed`,
      kind: "record_batch",
      payload: { records: [{ key: "m-failed" }] },
      sourceInstanceId,
    });
    const [claim] = outbox.claimReady({
      holder: "w1",
      leaseMs: 60_000,
      sourceInstanceId,
    });
    assert.ok(claim);
    outbox.failRetryable({
      error: "503",
      holder: "w1",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
      retryBackoffMs: 0,
    });
    outbox.enqueue({
      id: `${sourceInstanceId}:record_batch:fresh`,
      kind: "record_batch",
      payload: { records: [{ key: "m-fresh" }] },
      sourceInstanceId,
    });
    const summary = outbox.summary({ sourceInstanceId });
    assert.equal(summary.ready, 2);
    // Both rows are ready, so oldestReadyAt is the earlier of the two
    // (the failed row, enqueued first).
    assert.ok(summary.oldestReadyAt);
    // oldestRetryingAt must equal oldestReadyAt here since the failed row
    // IS the oldest ready row — but critically it is derived independently,
    // scoped by attempt_count > 0, not merely copied from oldestReadyAt.
    assert.equal(summary.oldestRetryingAt, summary.oldestReadyAt);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox.summary scopes by source instance without scanning others", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    outbox.enqueue({
      id: "src-a:r:1",
      kind: "record_batch",
      payload: { x: 1 },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "src-a:r:2",
      kind: "record_batch",
      payload: { x: 2 },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "src-b:r:1",
      kind: "record_batch",
      payload: { x: 3 },
      sourceInstanceId: "src-b",
    });
    assert.equal(outbox.summary({ sourceInstanceId: "src-a" }).total, 2);
    assert.equal(outbox.summary({ sourceInstanceId: "src-b" }).total, 1);
    assert.equal(outbox.summary().total, 3);
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox exposes payload-light production queries for large retained queues", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    outbox.enqueue({
      id: "src-a:batch:1",
      kind: "record_batch",
      payload: {
        batchSeq: 41,
        records: [{ key: "a", value: "x".repeat(10_000) }],
      },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "src-a:batch:2",
      kind: "record_batch",
      payload: {
        batchSeq: 42,
        records: [{ key: "b", value: "y".repeat(10_000) }],
      },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "src-a:gap:1",
      kind: "gap",
      payload: { reason: "policy_budget", retryable: true },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "src-b:batch:1",
      kind: "record_batch",
      payload: { batchSeq: 99, records: [{ key: "other-source" }] },
      sourceInstanceId: "src-b",
    });

    const [first] = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 60_000,
      sourceInstanceId: "src-a",
    });
    assert.ok(first);
    outbox.acknowledge({
      holder: "worker-a",
      id: first.id,
      leaseEpoch: first.lease_epoch,
    });

    assert.equal(outbox.maxRecordBatchSeq({ sourceInstanceId: "src-a" }), 42);
    assert.equal(outbox.countOpenGaps({ sourceInstanceId: "src-a" }), 1);
    assert.equal(
      outbox.hasNonSucceededWork({
        excludeKinds: ["gap"],
        sourceInstanceId: "src-a",
      }),
      true
    );
    assert.equal(
      outbox.hasNonSucceededPredecessor({
        beforeInsertOrder: Number.MAX_SAFE_INTEGER,
        kinds: ["record_batch", "gap"],
        sourceInstanceId: "src-a",
      }),
      true
    );
    assert.deepEqual(
      outbox
        .listByKind({
          kind: "gap",
          sourceInstanceId: "src-a",
          statuses: ["ready", "leased"],
        })
        .map((item) => item.id),
      ["src-a:gap:1"]
    );
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox preserves gap rows durably with source-instance scoping and lifecycle transitions", async (t) => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const path = await tempOutboxPath(t);
  const outbox = new LocalDeviceOutbox({ clock: () => now, path });
  try {
    outbox.enqueue({
      id: "src-1:gap:policy-budget",
      kind: "gap",
      payload: {
        connectorId: "fixture",
        firstSeenAt: now.toISOString(),
        nextAttemptBackoffMs: 60_000,
        reason: "policy_budget",
        retryable: true,
        sourceInstanceId: "src-1",
      },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-2:gap:other",
      kind: "gap",
      payload: {
        connectorId: "fixture",
        firstSeenAt: now.toISOString(),
        nextAttemptBackoffMs: 60_000,
        reason: "connector_child_failure",
        retryable: true,
        sourceInstanceId: "src-2",
      },
      sourceInstanceId: "src-2",
    });

    // Source-instance scoping: claims only see the right instance's gap row.
    const claimedOther = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 30_000,
      sourceInstanceId: "src-1",
    });
    assert.equal(claimedOther.length, 1);
    assert.equal(claimedOther[0]?.kind, "gap");
    assert.equal(claimedOther[0]?.id, "src-1:gap:policy-budget");

    // Retryable transition: a gap row can be failed retryable like any other kind.
    const [firstClaim] = claimedOther;
    assert.ok(firstClaim, "expected claimed gap row");
    outbox.failRetryable({
      error: "destination not ready",
      holder: "worker-a",
      id: firstClaim.id,
      leaseEpoch: firstClaim.lease_epoch,
      retryBackoffMs: 60_000,
    });
    const afterFail = outbox.get("src-1:gap:policy-budget");
    assert.equal(afterFail?.status, "ready");
    assert.equal(afterFail?.attempt_count, 1);
    assert.equal(afterFail?.next_attempt_at, "2026-05-19T12:01:00.000Z");

    // Dead-letter transition is reachable when terminal (e.g. malformed gap).
    now = new Date("2026-05-19T12:01:01.000Z");
    const reclaimed = outbox.claimReady({
      holder: "worker-a",
      leaseMs: 30_000,
      sourceInstanceId: "src-1",
    });
    const [reclaim] = reclaimed;
    assert.ok(reclaim, "expected reclaim of the gap row");
    assert.equal(reclaim.kind, "gap");
    outbox.deadLetter({
      error: "terminal",
      holder: "worker-a",
      id: reclaim.id,
      leaseEpoch: reclaim.lease_epoch,
    });
    const afterDead = outbox.get("src-1:gap:policy-budget");
    assert.equal(afterDead?.status, "dead_letter");
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).deadLetter, 1);
    assert.equal(outbox.summary({ sourceInstanceId: "src-2" }).ready, 1);

    outbox.close();
    // Durable: a fresh process must observe both gap rows.
    const reopened = new LocalDeviceOutbox({ clock: () => now, path });
    try {
      const items = reopened.list();
      assert.equal(items.length, 2);
      const kinds = items
        .map((i) => i.kind)
        .sort((a, b) => {
          if (a < b) {
            return -1;
          }
          return a > b ? 1 : 0;
        });
      assert.deepEqual(kinds, ["gap", "gap"]);
      const payload = items.find((i) => i.id === "src-2:gap:other")?.payload as { reason: string };
      assert.equal(payload.reason, "connector_child_failure");
    } finally {
      reopened.close();
    }
  } catch (err) {
    outbox.close();
    throw err;
  }
});

test("LocalDeviceOutbox.deadLetterErrorSummary groups by redacted error class with counts", () => {
  const outbox = new LocalDeviceOutbox({
    clock: fixedClock("2026-05-19T12:00:00.000Z"),
    path: ":memory:",
  });
  try {
    // Three rows fail with the same server-rejection shape, one with a
    // distinct transport error, one with a host path that must be scrubbed.
    const rows: [string, string][] = [
      ["src-1:record_batch:1", "local device request failed: 400 invalid_request"],
      ["src-1:record_batch:2", "local device request failed: 400 invalid_request"],
      ["src-1:record_batch:3", "local device request failed: 400 invalid_request"],
      ["src-1:record_batch:4", "fetch failed: ECONNREFUSED"],
      ["src-1:record_batch:5", "ENOENT: no such file /home/user/.local/state/pdpp/x.sqlite"],
    ];
    for (const [id, error] of rows) {
      outbox.enqueue({
        id,
        kind: "record_batch",
        payload: { id },
        sourceInstanceId: "src-1",
      });
      const [claim] = outbox.claimReady({
        holder: "w",
        leaseMs: 60_000,
        sourceInstanceId: "src-1",
      });
      assert.ok(claim);
      outbox.deadLetter({
        error,
        holder: "w",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    }

    const summary = outbox.deadLetterErrorSummary({
      sourceInstanceId: "src-1",
    });
    assert.equal(summary.dead_letter_count, 5);
    assert.equal(summary.null_error_count, 0);
    // Most common class first, with its count collapsed across the 3 rows.
    assert.equal(summary.top_classes[0]?.error_class, "local device request failed: 400 invalid_request");
    assert.equal(summary.top_classes[0]?.count, 3);
    // The host path must be scrubbed in the surfaced class.
    const pathClass = summary.top_classes.find((c) => c.error_class.includes("ENOENT"));
    assert.ok(pathClass, "expected an ENOENT class");
    assert.ok(!pathClass?.error_class.includes("/home/user"), "host path must be redacted");
    assert.ok(pathClass?.error_class.includes("[PATH]"), "host path must be replaced with [PATH]");
  } finally {
    outbox.close();
  }
});

test("LocalDeviceOutbox.deadLetterErrorSummary is empty on a clean outbox", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { k: 1 },
      sourceInstanceId: "src-1",
    });
    const summary = outbox.deadLetterErrorSummary({
      sourceInstanceId: "src-1",
    });
    assert.equal(summary.dead_letter_count, 0);
    assert.equal(summary.null_error_count, 0);
    assert.deepEqual(summary.top_classes, []);
  } finally {
    outbox.close();
  }
});

test("classifyDeadLetterError preserves status shape and scrubs secrets, paths, and volatile ids", () => {
  // HTTP status code (3 digits) survives so the class stays readable.
  assert.equal(
    classifyDeadLetterError("local device request failed: 400 invalid_request"),
    "local device request failed: 400 invalid_request"
  );
  assert.equal(
    classifyDeadLetterError("request token=abc password=def Ktoken=xyz"),
    "request token=[REDACTED] password=[REDACTED] Ktoken=[REDACTED]"
  );
  // Credential markers are redacted.
  assert.equal(
    classifyDeadLetterError("auth error authorization=Bearer-supersecretvalue123456789 denied").includes("supersecret"),
    false
  );
  assert.equal(classifyDeadLetterError("Kabcdef123456"), "K[ID]");
  // 6-digit OTP-shaped runs are redacted.
  assert.ok(classifyDeadLetterError("otp mismatch 482913").includes("[REDACTED_OTP]"));
  // Long volatile ids and multi-digit sequence numbers collapse so classes group.
  const a = classifyDeadLetterError("batch 1780341172584 rejected for run abcdef0123456789");
  const b = classifyDeadLetterError("batch 1780341199999 rejected for run 99887766aabbccdd");
  assert.equal(a, b, "structurally identical errors must collapse to one class");
  assert.equal(a, "batch [ID] rejected for run [ID]");
  // Only the first line is used.
  assert.equal(classifyDeadLetterError("first line\nsecond line with /root/secret"), "first line");
});

test("a record_batch carrying no records is indexed (sentinel) and never treated as legacy unindexed", async (t) => {
  const path = await tempOutboxPath(t);
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "rb-empty",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-1",
    });
  } finally {
    outbox.close();
  }
  const raw = new DatabaseSync(path);
  try {
    const count = raw
      .prepare("SELECT COUNT(*) AS n FROM local_device_observed_stream WHERE outbox_id = ?")
      .get("rb-empty") as { n: number | bigint };
    assert.equal(Number(count.n), 1, "an empty-records batch must still carry one sentinel index row");
  } finally {
    raw.close();
  }
});

function seedFatSucceededRows(path: string, sourceInstanceId: string, count: number): void {
  new LocalDeviceOutbox({ path }).close();
  const db = new DatabaseSync(path);
  try {
    const blob = "x".repeat(2000);
    const payload = JSON.stringify({ blob });
    const stamp = "2026-06-04T00:00:00.000Z";
    const insert = db.prepare(
      `INSERT INTO local_device_outbox (
         id, source_instance_id, kind, status, payload_json, body_hash,
         attempt_count, next_attempt_at, acknowledged_at, created_at, updated_at
       ) VALUES (?, ?, 'record_batch', 'succeeded', ?, 'hash', 0, ?, ?, ?, ?)`
    );
    db.exec("BEGIN");
    for (let index = 0; index < count; index += 1) {
      insert.run(`${sourceInstanceId}:fat:${index}`, sourceInstanceId, payload, stamp, stamp, stamp, stamp);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

test("compact reclaims the freelist a prune leaves behind (file shrinks) and preserves all rows", async (t) => {
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-compact";
  // 4,000 fat succeeded rows (~8 MiB of payload) so the freelist after prune is
  // unmistakably large.
  seedFatSucceededRows(path, sourceInstanceId, 4000);
  const outbox = new LocalDeviceOutbox({ path });
  try {
    const sizeFull = statSync(path).size;

    // Prune all but the most-recent 100. The file does NOT shrink: deleted rows
    // become freelist pages (auto_vacuum=NONE), which is the whole motivation.
    const pruned = outbox.pruneSent({
      dryRun: false,
      keepCount: 100,
      sourceInstanceId,
    });
    assert.equal(pruned.pruned, 3900);
    const sizeAfterPrune = statSync(path).size;
    assert.equal(sizeAfterPrune, sizeFull, "prune alone must NOT shrink the file (auto_vacuum=NONE)");

    const before = outbox.pageStats();
    assert.ok(before.freelistPages > 0, "prune must leave reclaimable free pages");
    assert.equal(before.reclaimableBytes, before.freelistPages * before.pageSizeBytes);

    const result = outbox.compact();
    assert.ok(result.reclaimedBytes > 0, "compact must return bytes to the filesystem");
    assert.ok(result.after.pageCount < result.before.pageCount, "page count must drop");
    assert.equal(result.after.freelistPages, 0, "freelist is emptied by the rebuild");

    const sizeAfterCompact = statSync(path).size;
    assert.ok(sizeAfterCompact < sizeAfterPrune, "compact must shrink the on-disk file");

    // Every retained row survived the rebuild.
    assert.equal(outbox.summary({ sourceInstanceId }).succeeded, 100);
  } finally {
    outbox.close();
  }
});

test("compact preserves unsent (ready/leased/dead-letter) rows — VACUUM is lossless", async (t) => {
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-compact-unsent";
  const holder = "holder-compact";
  const outbox = new LocalDeviceOutbox({
    clock: () => new Date("2026-06-04T00:00:00.000Z"),
    path,
  });
  try {
    // Fat succeeded rows to create a freelist, then prune them.
    seedFatSucceededRows(path, sourceInstanceId, 1000);
    const reopened = new LocalDeviceOutbox({ path });
    reopened.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId });
    reopened.close();

    // Live unsent work that must survive the rebuild.
    outbox.enqueue({
      id: "u:ready",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId,
    });
    outbox.enqueue({
      id: "u:dead",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId,
    });
    const claimed = outbox.claimReady({
      holder,
      leaseMs: 600_000,
      limit: 2,
      sourceInstanceId,
    });
    const dead = claimed.find((item) => item.id === "u:dead");
    const ready = claimed.find((item) => item.id === "u:ready");
    assert.ok(dead && ready);
    outbox.deadLetter({
      error: "terminal",
      holder,
      id: dead.id,
      leaseEpoch: dead.lease_epoch,
    });
    // Leave u:ready leased (in flight) so a leased row is present at compact time.

    assert.ok(outbox.countNonSucceeded() >= 2, "ready/leased/dead-letter rows are counted as non-succeeded");

    outbox.compact();

    const after = outbox.summary({ sourceInstanceId });
    assert.equal(after.deadLetter, 1, "dead-letter row survives the rebuild");
    assert.equal(after.leased, 1, "leased row survives the rebuild");
    // The leased row's payload is intact and re-readable.
    const readyRow = outbox.get("u:ready");
    assert.ok(readyRow, "leased row is still present by id after compact");
    assert.equal(readyRow.status, "leased");
  } finally {
    outbox.close();
  }
});

test("countNonSucceeded counts ready/leased/dead-letter across all sources, ignoring succeeded", () => {
  const path = ":memory:";
  const outbox = new LocalDeviceOutbox({
    clock: () => new Date("2026-06-04T00:00:00.000Z"),
    path,
  });
  try {
    // One succeeded row on src-a (does not count).
    outbox.enqueue({
      id: "a:sent",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-a",
    });
    const [sent] = outbox.claimReady({
      holder: "w",
      leaseMs: 600_000,
      sourceInstanceId: "src-a",
    });
    assert.ok(sent);
    outbox.acknowledge({
      holder: "w",
      id: sent.id,
      leaseEpoch: sent.lease_epoch,
    });
    // Ready rows on two different sources (both count).
    outbox.enqueue({
      id: "a:ready",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-a",
    });
    outbox.enqueue({
      id: "b:ready",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId: "src-b",
    });

    assert.equal(outbox.countNonSucceeded(), 2, "both ready rows count; the succeeded row does not");
  } finally {
    outbox.close();
  }
});

test("compact on an already-tight file reclaims ~nothing and keeps every row", async (t) => {
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-tight";
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "keep-1",
      kind: "record_batch",
      payload: { records: [] },
      sourceInstanceId,
    });
    const before = outbox.pageStats();
    const result = outbox.compact();
    // Nothing was deleted, so there is no meaningful freelist to reclaim.
    assert.equal(result.reclaimedBytes >= 0, true);
    assert.ok(result.after.pageCount <= before.pageCount + 1, "tight file does not grow materially");
    assert.equal(outbox.summary({ sourceInstanceId }).ready, 1, "the one row survives");
  } finally {
    outbox.close();
  }
});

async function tempOutboxPath(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pdpp-local-outbox-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return join(root, "outbox.sqlite");
}

test("temporary outbox roots register their own removal before the path is returned", async (t) => {
  const sibling = await mkdtemp(join(tmpdir(), "pdpp-local-outbox-sibling-"));
  t.after(() => rm(sibling, { force: true, recursive: true }));
  // node:test runs t.after hooks when a test fails too, so registering before
  // returning is what makes cleanup survive a failed assertion.
  const cleanups: Array<() => unknown> = [];
  const path = await tempOutboxPath({ after: (fn: () => unknown) => cleanups.push(fn) } as unknown as TestContext);
  const root = dirname(path);
  assert.equal(cleanups.length, 1);
  assert.doesNotThrow(() => statSync(root));

  const [cleanup] = cleanups;
  assert.ok(cleanup);
  await cleanup();
  await cleanup();
  assert.throws(() => statSync(root), { code: "ENOENT" });
  assert.doesNotThrow(() => statSync(sibling));
});

function fixedClock(iso: string): () => Date {
  return () => new Date(iso);
}

/**
 * Bulk-insert `count` succeeded `record_batch` rows directly into a current
 * (v2) outbox file, fast enough to seed past SQLite's per-statement variable
 * limit. Opening a `LocalDeviceOutbox` first creates the v2 schema; the raw
 * inserts then mirror what an acknowledged drain leaves behind, without the
 * per-row hashing/index cost of 30k+ real enqueues.
 */
function seedSucceededRows(path: string, sourceInstanceId: string, count: number): void {
  new LocalDeviceOutbox({ path }).close();
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare(
      `INSERT INTO local_device_outbox (
         id, source_instance_id, kind, status, payload_json, body_hash,
         attempt_count, next_attempt_at, acknowledged_at, created_at, updated_at
       ) VALUES (?, ?, 'record_batch', 'succeeded', '{"records":[]}', 'hash', 0, ?, ?, ?, ?)`
    );
    const stamp = "2026-05-19T12:00:00.000Z";
    db.exec("BEGIN");
    for (let index = 0; index < count; index += 1) {
      insert.run(`${sourceInstanceId}:row:${index}`, sourceInstanceId, stamp, stamp, stamp, stamp);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

test("pruneSent keeps only a newest UTF-8 byte prefix and protects unsent rows and open gaps", async (t) => {
  const sourceInstanceId = "src-byte-tail";
  const outbox = new LocalDeviceOutbox({ path: await tempOutboxPath(t) });
  const holder = "fixture";
  const olderPayload = { blob: "old" };
  const largePayload = { blob: "🌲".repeat(4096) };
  // The old small row could still fit after the first overflow; do not backfill it.
  const keepBytes =
    2 * Buffer.byteLength(JSON.stringify(largePayload)) + Buffer.byteLength(JSON.stringify(olderPayload));
  function enqueueSucceeded(
    id: string,
    source: string,
    payload: unknown,
    kind: "record_batch" | "gap" = "record_batch"
  ) {
    outbox.enqueue({ id, kind, payload, sourceInstanceId: source });
    const [claimed] = outbox.claimReady({ holder, leaseMs: 60_000, sourceInstanceId: source });
    assert.equal(claimed?.id, id);
    assert.ok(claimed);
    outbox.acknowledge({ holder, id, leaseEpoch: claimed.lease_epoch });
  }
  try {
    enqueueSucceeded("old-small", sourceInstanceId, olderPayload);
    for (let index = 0; index < 16; index += 1) {
      enqueueSucceeded(`batch-${index}`, sourceInstanceId, largePayload);
    }
    enqueueSucceeded("other-source", "other-source", largePayload);
    enqueueSucceeded("open-gap", sourceInstanceId, olderPayload, "gap");

    outbox.enqueue({ id: "leased-checkpoint", kind: "checkpoint", payload: olderPayload, sourceInstanceId });
    const [leased] = outbox.claimReady({ holder, leaseMs: 60_000, sourceInstanceId });
    assert.equal(leased?.id, "leased-checkpoint");
    outbox.enqueue({ id: "dead", kind: "record_batch", payload: olderPayload, sourceInstanceId });
    const [dead] = outbox.claimReady({ holder, leaseMs: 60_000, sourceInstanceId });
    assert.equal(dead?.id, "dead");
    assert.ok(dead);
    outbox.deadLetter({ error: "fixture", holder, id: dead.id, leaseEpoch: dead.lease_epoch });
    outbox.enqueue({ id: "ready", kind: "record_batch", payload: olderPayload, sourceInstanceId });

    assert.deepEqual(outbox.pruneSent({ dryRun: false, keepBytes, keepCount: 64, sourceInstanceId }), {
      matched: 15,
      pruned: 15,
    });
    assert.deepEqual(
      outbox.list({ sourceInstanceId }).map((item) => [item.id, item.status]),
      [
        ["batch-14", "succeeded"],
        ["batch-15", "succeeded"],
        ["open-gap", "succeeded"],
        ["leased-checkpoint", "leased"],
        ["dead", "dead_letter"],
        ["ready", "ready"],
      ]
    );
    assert.equal(outbox.get("other-source")?.status, "succeeded");
  } finally {
    outbox.close();
  }
});

test("pruneSent does not query payloads when live pages are below the byte cap", async (t) => {
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-free-pages";
  seedFatSucceededRows(path, sourceInstanceId, 128);
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.pruneSent({ dryRun: false, keepCount: 2, sourceInstanceId });
    const { freelistPages, pageCount, pageSizeBytes } = outbox.pageStats();
    const keepBytes = (pageCount - freelistPages) * pageSizeBytes + 1;
    assert.ok(pageCount * pageSizeBytes > keepBytes, "allocated size is over the cap");
    const pageStats = t.mock.method(outbox, "pageStats");
    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");

    assert.deepEqual(outbox.pruneSent({ dryRun: false, keepBytes, keepCount: 1, sourceInstanceId }), {
      matched: 1,
      pruned: 1,
    });
    assert.equal(pageStats.mock.callCount(), 1);
    assert.ok(prepare.mock.calls.every(({ arguments: [sql] }) => !sql.includes("payload_json")));
  } finally {
    outbox.close();
  }
});

test("pruneSent keeps a delivered failure gap until recovery deletes it", async (t) => {
  // Delivery marks a gap succeeded; only recovery removes it. Pruning the
  // acknowledged tail must not close a barrier the server still holds open.
  const path = await tempOutboxPath(t);
  const outbox = new LocalDeviceOutbox({ path });
  try {
    outbox.enqueue({
      id: "gap-1",
      kind: "gap",
      payload: {
        connectorId: "connector-1",
        firstSeenAt: "2026-10-22T11:00:00.000Z",
        nextAttemptBackoffMs: 60_000,
        reason: "connector_child_failure",
        retryable: true,
        sourceInstanceId: "source-1",
      },
      sourceInstanceId: "source-1",
    });
    outbox.enqueue({
      id: "batch-1",
      kind: "record_batch",
      payload: { batchSeq: 1, records: [{ key: "m-1" }] },
      sourceInstanceId: "source-1",
    });
    for (let claims = 0; claims < 2; claims += 1) {
      const [claimed] = outbox.claimReady({ holder: "worker", leaseMs: 60_000, sourceInstanceId: "source-1" });
      assert.ok(claimed);
      outbox.acknowledge({ holder: "worker", id: claimed.id, leaseEpoch: claimed.lease_epoch });
    }
    assert.equal(outbox.get("gap-1")?.status, "succeeded");

    const result = outbox.pruneSent({ dryRun: false, keepCount: 0, sourceInstanceId: "source-1" });
    assert.equal(result.pruned, 1, "only the acknowledged record batch is prunable");
    assert.equal(outbox.get("gap-1")?.status, "succeeded", "a delivered gap survives pruning");
    assert.equal(outbox.countOpenGaps({ sourceInstanceId: "source-1" }), 1);
  } finally {
    outbox.close();
  }
});

test("pruneSent deletes a backlog larger than SQLite's per-statement variable limit", async (t) => {
  // The live incident shape: ~170k succeeded rows. A single
  // `DELETE ... WHERE id IN (...)` over that set throws "too many SQL
  // variables" (limit ~32,766). pruneSent must chunk and delete them all.
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-huge";
  // One over the variable limit is enough to force >1 chunk and prove the
  // single-statement path would have failed.
  const total = 32_767 + 10;
  seedSucceededRows(path, sourceInstanceId, total);

  const outbox = new LocalDeviceOutbox({ path });
  try {
    assert.equal(outbox.summary({ sourceInstanceId }).succeeded, total);
    const result = outbox.pruneSent({
      dryRun: false,
      keepCount: 0,
      sourceInstanceId,
    });
    assert.equal(result.matched, total);
    assert.equal(result.pruned, total);
    assert.equal(outbox.summary({ sourceInstanceId }).succeeded, 0);
  } finally {
    outbox.close();
  }
});

test("requeueDeadLetters requeues a backlog larger than the per-statement variable limit", async (t) => {
  const path = await tempOutboxPath(t);
  const sourceInstanceId = "src-dl-huge";
  const total = 32_767 + 5;
  // Seed dead-letter rows directly (status override) on the current schema.
  new LocalDeviceOutbox({ path }).close();
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare(
      `INSERT INTO local_device_outbox (
         id, source_instance_id, kind, status, payload_json, body_hash,
         attempt_count, next_attempt_at, last_error, created_at, updated_at
       ) VALUES (?, ?, 'record_batch', 'dead_letter', '{"records":[]}', 'hash', 5, ?, '400', ?, ?)`
    );
    const stamp = "2026-05-19T12:00:00.000Z";
    db.exec("BEGIN");
    for (let index = 0; index < total; index += 1) {
      insert.run(`${sourceInstanceId}:dl:${index}`, sourceInstanceId, stamp, stamp, stamp);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  const outbox = new LocalDeviceOutbox({ path });
  try {
    const result = outbox.requeueDeadLetters({ sourceInstanceId });
    assert.equal(result.matched, total);
    assert.equal(result.requeued, total);
    assert.equal(outbox.summary({ sourceInstanceId }).deadLetter, 0);
    assert.equal(outbox.summary({ sourceInstanceId }).ready, total);
  } finally {
    outbox.close();
  }
});

test("clearing delivered records keeps a batch that still waits ahead of a later delete", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    const record = (text: string) => ({ data: { text }, record_key: "kept", stream: "notes" });
    const send = () => {
      const [item] = outbox.claimReady({ holder: "worker", leaseMs: 60_000, limit: 10 });
      if (item) {
        outbox.acknowledge({ holder: "worker", id: item.id, leaseEpoch: item.lease_epoch });
      }
      return item?.id;
    };
    outbox.enqueue({
      id: "delivered",
      kind: "record_batch",
      payload: { records: [record("a")] },
      sourceInstanceId: "source-1",
    });
    assert.equal(send(), "delivered");
    outbox.enqueue({
      id: "waiting",
      kind: "record_batch",
      payload: { records: [record("b")] },
      sourceInstanceId: "source-1",
    });

    // A completed import forgets what was delivered, but the waiting batch
    // has not reached the server yet, so it is not forgotten with it.
    outbox.clearDeliveredRecords({ sourceInstanceId: "source-1" });
    assert.equal(
      outbox.deliveryStatus({ digests: recordDeliveryDigests(record("b")), sourceInstanceId: "source-1" }),
      "changed",
      "the waiting content is still known to be on its way, not read as never sent"
    );

    outbox.enqueue({
      id: "removal",
      kind: "record_batch",
      payload: { records: [{ data: {}, op: "delete", record_key: "kept", stream: "notes" }] },
      sourceInstanceId: "source-1",
    });
    assert.equal(send(), "waiting", "the delete does not overtake the batch that still waits");
    assert.equal(send(), "removal");
  } finally {
    outbox.close();
  }
});

test("a refusal that says nothing about the row does not burn one of its attempts", () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({ clock: () => now, path: ":memory:" });
  try {
    outbox.enqueue({
      id: "batch-1",
      kind: "record_batch",
      payload: { records: [{ key: "m-1" }] },
      sourceInstanceId: "src-1",
    });
    const [claim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000 });
    assert.ok(claim);
    // The source is not active: the refusal is about the source, not this
    // row, so the row keeps all of its attempts for when sending resumes.
    outbox.failRetryable({
      countsAttempt: false,
      error: "source not active",
      holder: "worker-a",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
      retryBackoffMs: 60_000,
    });
    assert.equal(outbox.get("batch-1")?.status, "ready");
    assert.equal(outbox.get("batch-1")?.attempt_count, 0);
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).oldestRetryingAt, null);

    now = new Date("2026-05-19T12:02:00.000Z");
    const [retryClaim] = outbox.claimReady({ holder: "worker-a", leaseMs: 60_000 });
    assert.ok(retryClaim);
    outbox.failRetryable({
      error: "temporary 503",
      holder: "worker-a",
      id: retryClaim.id,
      leaseEpoch: retryClaim.lease_epoch,
      retryBackoffMs: 60_000,
    });
    assert.equal(outbox.get("batch-1")?.attempt_count, 1, "a real failure still counts as the first attempt");
  } finally {
    outbox.close();
  }
});

test("a moved server drops a leased position, not only a ready one", () => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  try {
    const bind = (runId: string, runSequence: number, storageEpoch: number) =>
      outbox.bindDeliveredRecords({
        connectorInstanceId: "connection-1",
        runId,
        sourceInstanceId: "source-1",
        start: { runSequence, storageEpoch },
      });
    assert.equal(bind("run-a", 1, 1), "same");
    outbox.enqueue({
      id: "position",
      kind: "checkpoint",
      payload: { connectorId: "connector-1", sourceInstanceId: "source-1", state: { messages: "end" } },
      sourceInstanceId: "source-1",
    });
    outbox.enqueue({
      id: "commit",
      kind: "terminal_run_commit",
      payload: { connector_id: "connector-1", sourceInstanceId: "source-1" },
      sourceInstanceId: "source-1",
    });
    // Both rows are leased to a drain that is about to send them when the
    // next run learns the server was restored to an earlier storage.
    const claimed = outbox.claimReady({ holder: "worker", leaseMs: 60_000, limit: 10 });
    assert.deepEqual(
      claimed.map((item) => item.id),
      ["position", "commit"]
    );
    assert.equal(bind("run-b", 2, 2), "moved");
    assert.equal(outbox.get("position"), null, "a leased position for the earlier storage goes too");
    assert.equal(outbox.get("commit"), null, "a leased commit for the earlier storage goes too");
  } finally {
    outbox.close();
  }
});
