const TOP_LEVEL_REGEX_1 = /forged, stale, or bound to another instance/;
const TOP_LEVEL_REGEX_2 = /forged, stale, or bound to another instance/;
const TOP_LEVEL_REGEX_3 = /forged, stale, or bound to another instance/;

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  ConnectorInstanceAdmissionError,
  type ConnectorInstanceWriteOwnership,
  connectorInstanceWriteCoordinatorStatsForTests,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function withCoordinatorEnvironment<T>(
  values: Record<string, string | number>,
  operation: () => Promise<T>
): Promise<T> {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      process.env[key] = String(value);
    }
    return await operation();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

// `withConnectorInstanceWrite` is now a PURE in-process gate (per-instance
// keyed mutex + global admission slot + ownership capability bookkeeping).
// Cross-process/cross-session exclusion moved to `postgres-storage.ts`'s
// `withPostgresTransaction({ lockConnectorInstanceId })` — see
// postgres-transaction-connector-instance-lock.test.ts for that coverage.
// See harden-connector-instance-write-fence-transaction-native.

test("connector-instance ownership is instance-bound, opaque in practice, and stale after release", async () => {
  let issued: ConnectorInstanceWriteOwnership | undefined;
  await withConnectorInstanceWrite("cin_owner", async (ownership) => {
    issued = ownership;
    await withConnectorInstanceWrite(
      "cin_owner",
      // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
      async (nested) => {
        assert.equal(nested, ownership);
      },
      ownership, { purpose: "other" }
    );
    await assert.rejects(
      () => withConnectorInstanceWrite("cin_other", async () => undefined, ownership, { purpose: "other" }),
      TOP_LEVEL_REGEX_1
    );
  }, undefined, { purpose: "other" });

  await assert.rejects(() => withConnectorInstanceWrite("cin_owner", async () => undefined, issued, { purpose: "other" }), TOP_LEVEL_REGEX_2);
  await assert.rejects(
    () =>
      withConnectorInstanceWrite("cin_owner", async () => undefined, {
        connectorInstanceId: "cin_owner",
        token: Symbol("fake"),
      }, { purpose: "other" }),
    TOP_LEVEL_REGEX_3
  );
  assert.equal(connectorInstanceWriteCoordinatorStatsForTests().activeOwnerships, 0);
});

test("a hot keyed wait expires, removes itself, and leaves the coordinator reusable", async () => {
  await withCoordinatorEnvironment({ PDPP_INGEST_LOCK_WAIT_MS: 20 }, async () => {
    const releaseFirst = deferred();
    const first = withConnectorInstanceWrite("cin_hot", async () => releaseFirst.promise, undefined, { purpose: "other" });
    await new Promise((resolve) => setTimeout(resolve, 1));
    await assert.rejects(
      () => withConnectorInstanceWrite("cin_hot", async () => undefined, undefined, { purpose: "other" }),
      (error: unknown) => error instanceof ConnectorInstanceAdmissionError && error.code === "connector_instance_busy"
    );
    releaseFirst.resolve();
    await first;
    assert.deepEqual(connectorInstanceWriteCoordinatorStatsForTests(), {
      activeOwnerships: 0,
      activeWriters: 0,
      keyedEntries: 0,
      queuedWriters: 0,
    });
    await withConnectorInstanceWrite("cin_hot", async () => undefined, undefined, { purpose: "other" });
  });
});

test("admission saturation rejects a new writer once PDPP_INGEST_ACTIVE_BATCH_LIMIT is exhausted, independent of any Postgres pool", async () => {
  await withCoordinatorEnvironment({ PDPP_INGEST_ACTIVE_BATCH_LIMIT: 1, PDPP_INGEST_LOCK_WAIT_MS: 20 }, async () => {
    const releaseFirst = deferred();
    const first = withConnectorInstanceWrite("cin_admission_a", async () => releaseFirst.promise, undefined, { purpose: "other" });
    await new Promise((resolve) => setTimeout(resolve, 1));
    // A DIFFERENT key: this proves admission (not the per-key gate) is what
    // rejects — the whole point of removing the dedicated lock pool is that
    // admission no longer needs to be clamped to any pool's capacity.
    await assert.rejects(
      () => withConnectorInstanceWrite("cin_admission_b", async () => undefined, undefined, { purpose: "other" }),
      (error: unknown) => error instanceof ConnectorInstanceAdmissionError && error.code === "connector_instance_busy"
    );
    releaseFirst.resolve();
    await first;
    assert.deepEqual(connectorInstanceWriteCoordinatorStatsForTests(), {
      activeOwnerships: 0,
      activeWriters: 0,
      keyedEntries: 0,
      queuedWriters: 0,
    });
  });
});

test("a holder that keeps the writer slot past the slow-hold threshold is logged with its connection and phase, and a quick one is not", async () => {
  const logged: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  try {
    await withCoordinatorEnvironment({ PDPP_INGEST_SLOW_HOLD_LOG_MS: 20 }, async () => {
      await withConnectorInstanceWrite("cin_quick", async () => undefined, undefined, { phase: "ingest", purpose: "other" });
      await withConnectorInstanceWrite(
        "cin_slow",
        () => new Promise((resolve) => setTimeout(resolve, 30)),
        undefined,
        { phase: "lexical-backfill", purpose: "other" }
      );
    });
  } finally {
    console.warn = originalWarn;
  }
  const lines = logged.filter((line) => line.includes("[connector-instance-write] slow hold"));
  assert.equal(lines.length, 1, "only the slow holder is logged");
  const detail = JSON.parse((lines[0] as string).slice((lines[0] as string).indexOf("{"))) as Record<string, unknown>;
  assert.equal(detail.connector_instance_id, "cin_slow");
  assert.equal(detail.phase, "lexical-backfill");
  assert.ok(Number(detail.hold_ms) >= 20);
});

test("a caller that waits past the lock wait behind a slow holder is refused, and the holder is unaffected", async () => {
  await withCoordinatorEnvironment({ PDPP_INGEST_LOCK_WAIT_MS: 20 }, async () => {
    const release = deferred();
    const holder = withConnectorInstanceWrite("cin_wait_timeout", () => release.promise, undefined, { purpose: "other" });
    await assert.rejects(
      withConnectorInstanceWrite("cin_wait_timeout", async () => undefined, undefined, { purpose: "other" }),
      ConnectorInstanceAdmissionError,
      "a queue of one is refused by the wait timeout, not by queue depth"
    );
    release.resolve();
    await holder;
  });
});

test("a write that does not say its purpose is refused, and the type checker rejects it first", async () => {
  // The options argument and its `purpose` are required: a new write path cannot leave the choice out.
  // @ts-expect-error no options at all
  await assert.rejects(withConnectorInstanceWrite("cin_purpose_none", async () => 1, undefined), /must say its purpose/);
  // @ts-expect-error a phase label alone is not a purpose
  await assert.rejects(withConnectorInstanceWrite("cin_purpose_phase", async () => 1, undefined, { phase: "ingest-record" }), /must say its purpose/);
  // @ts-expect-error a purpose that is not one of the two
  await assert.rejects(withConnectorInstanceWrite("cin_purpose_bad", async () => 1, undefined, { purpose: "save" }), /must say its purpose/);
  assert.equal(connectorInstanceWriteCoordinatorStatsForTests().activeOwnerships, 0, "a refused write takes nothing");
});

test("a nested write joins its outer write: it may do less, but it cannot claim to be a record save under a write that is not one", async () => {
  const instance = "cin_purpose_nested";
  const save = { phase: "ingest-record", purpose: "record_save" } as const;
  const other = { phase: "repair", purpose: "other" } as const;
  assert.equal(
    await withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "ok", ownership, save), undefined, save),
    "ok",
    "a save inside a save"
  );
  assert.equal(
    await withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "ok", ownership, other), undefined, save),
    "ok",
    "other work inside a save"
  );
  assert.equal(
    await withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "ok", ownership, other), undefined, other),
    "ok",
    "other work inside other work"
  );
  await assert.rejects(
    withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "no", ownership, save), undefined, other),
    /cannot run inside a connector-instance write that is not a record save/,
    "a save would never hold upkeep back"
  );
  await assert.rejects(
    withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "no", ownership, save), undefined, { background: true }),
    /cannot run inside a connector-instance write that is not a record save/,
    "nor inside upkeep"
  );
  // A nested write that does not say its purpose is refused too.
  await assert.rejects(
    // @ts-expect-error no purpose
    withConnectorInstanceWrite(instance, (ownership) => withConnectorInstanceWrite(instance, async () => "no", ownership, {}), undefined, save),
    /must say its purpose/
  );
});
