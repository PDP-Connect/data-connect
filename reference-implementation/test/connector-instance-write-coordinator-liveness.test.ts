// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the writer gate promises a sync that meets contention.
 *
 * 1. Upkeep progresses. Index upkeep (search and meaning indexes) yields to record saves, but constant saving
 *    must not keep it out: a queue full of saves must not stop it joining, and a small wait setting must not
 *    drop it before it can be promoted.
 * 2. A writer that stops finishing is told apart from a busy source. A writer past its hold limit is cancelled
 *    where it can be, everyone waiting behind it is refused with the stalled code (never busy), and the gate
 *    is never handed to the next writer while the stalled one is still running. When it settles, the gate is
 *    usable again.
 * 3. Only a gate a live writer holds answers busy.
 */

import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";

import {
  ConnectorInstanceAdmissionError,
  ConnectorInstanceStalledError,
  currentConnectorInstanceWriteSignal,
  withConnectorInstanceControlPlaneWrite,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";

const ENV = [
  "PDPP_INGEST_LOCK_WAIT_MS",
  "PDPP_INGEST_ADMISSION_QUEUE_LIMIT",
  "PDPP_INGEST_ACTIVE_BATCH_LIMIT",
  "PDPP_INGEST_BACKGROUND_WAIT_MS",
  "PDPP_INGEST_BACKGROUND_QUIET_MS",
  "PDPP_INGEST_BACKGROUND_MAX_DEFER_MS",
  "PDPP_INGEST_WRITE_HOLD_LIMIT_MS",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV) saved[name] = process.env[name];
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "50";
  process.env.PDPP_INGEST_BACKGROUND_WAIT_MS = "3000";
  process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "100";
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "400";
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "60000";
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A holder that keeps the gate until the test lets it go: no real wait stands in for "a long write". */
function hold() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}
const upkeep = { background: true, phase: "semantic-backfill" } as const;
const save = { phase: "ingest-record", purpose: "record_save" } as const;

/** Savers that keep the gate and its queue occupied the whole time: each save starts as soon as the last one ends. */
function constantSaving(instance: string, savers: number) {
  let running = true;
  const loops = Array.from({ length: savers }, async () => {
    while (running) {
      // A refused save (queue full) comes back after a moment, as a client's retry does; never in a tight loop.
      await withConnectorInstanceWrite(instance, () => delay(15), undefined, save).catch(() => delay(2));
    }
  });
  return async () => {
    running = false;
    await Promise.all(loops);
  };
}

/** The 400 ms deferral cap, one save's 15 ms hold, and scheduling slack. */
const DEFERRAL_BOUND_MS = 400 + 15 + 600;

async function whileSaving(instance: string, savers: number, body: () => Promise<unknown>): Promise<void> {
  const stop = constantSaving(instance, savers);
  try {
    await delay(50);
    await body();
  } finally {
    await stop();
  }
}

async function upkeepRunsWithin(instance: string, boundMs: number): Promise<number> {
  const started = Date.now();
  let ranAt: number | null = null;
  await withConnectorInstanceWrite(
    instance,
    async () => {
      ranAt = Date.now() - started;
    },
    undefined,
    upkeep
  );
  assert.ok(ranAt !== null && ranAt <= boundMs, `upkeep ran after ${ranAt} ms, bound ${boundMs} ms`);
  return ranAt as number;
}

test("saves arrive continuously and upkeep still runs within its deferral bound", async () => {
  await whileSaving("cin_live_constant", 3, () => upkeepRunsWithin("cin_live_constant", DEFERRAL_BOUND_MS));
});

test("a wait setting below the deferral cap does not drop upkeep before it can be promoted", async () => {
  process.env.PDPP_INGEST_BACKGROUND_WAIT_MS = "10";
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "10";
  await whileSaving("cin_live_small_wait", 3, () => upkeepRunsWithin("cin_live_small_wait", DEFERRAL_BOUND_MS));
});

test("a queue full of saves does not keep upkeep out, and upkeep does not fill the saves' queue", async () => {
  process.env.PDPP_INGEST_ADMISSION_QUEUE_LIMIT = "2";
  // more savers than the queue holds: some are refused busy and try again
  await whileSaving("cin_live_full_queue", 6, () => upkeepRunsWithin("cin_live_full_queue", DEFERRAL_BOUND_MS));
});

test("upkeep that asked first is promoted before a save that asked later", async () => {
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "5000";
  const instance = "cin_live_aged";
  const order: string[] = [];
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "30";
  const gate = hold();
  const holder = withConnectorInstanceWrite(instance, () => gate.held, undefined, save);
  await delay(10);
  const step = withConnectorInstanceWrite(instance, async () => void order.push("upkeep"), undefined, upkeep);
  await delay(45); // the upkeep step has now waited past the 30 ms deferral cap
  const later = withConnectorInstanceWrite(instance, async () => void order.push("save"), undefined, save);
  gate.release();
  await Promise.all([holder, step, later]);
  assert.deepEqual(order, ["upkeep", "save"]);
});

test("a writer past its hold limit is cancelled, waiters get the stalled code at once, and the gate is not taken from it", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "150";
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "5000"; // far longer than the hold limit: the refusal must not wait for it
  const instance = "cin_live_stalled";
  let signal: AbortSignal | undefined;
  let settle: (() => void) | undefined;
  const stuck = withConnectorInstanceWrite(
    instance,
    () => {
      signal = currentConnectorInstanceWriteSignal();
      // Stays pending after it is cancelled: the worst case, work that does not listen to the signal.
      return new Promise<void>((resolve) => {
        settle = resolve;
      });
    },
    undefined,
    save
  );
  await delay(20);
  const startedWaiting = Date.now();
  let secondRan = false;
  const waiter = withConnectorInstanceWrite(instance, async () => void (secondRan = true), undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  const refusal = await waiter;
  assert.ok(refusal instanceof ConnectorInstanceStalledError, `waiter got ${String(refusal)}`);
  assert.equal((refusal as ConnectorInstanceStalledError).code, "connector_instance_storage_stalled");
  assert.ok(Date.now() - startedWaiting < 1000, "refused when the limit passed, not when the lock wait ran out");
  assert.equal(signal?.aborted, true, "the stalled write was told to stop");

  // A writer that arrives later is refused at once with the same code, and the gate still is not handed over.
  const lateStarted = Date.now();
  const late = await withConnectorInstanceWrite(instance, async () => void (secondRan = true), undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(late instanceof ConnectorInstanceStalledError);
  assert.ok(Date.now() - lateStarted < 100);
  assert.equal(secondRan, false, "no other writer ran while the stalled writer was still running");

  // Recovery: when the stalled work does settle the gate is free again.
  settle?.();
  await stuck.catch(() => undefined);
  assert.equal(await withConnectorInstanceWrite(instance, async () => "ok", undefined, save), "ok");
});

test("a cancelled writer that throws is reported as stalled, so its caller does not wait on it as busy", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "100";
  const instance = "cin_live_cancelled";
  const outcome = await withConnectorInstanceWrite(
    instance,
    () =>
      new Promise<void>((_resolve, reject) => {
        currentConnectorInstanceWriteSignal()?.addEventListener(
          "abort",
          () => reject(new Error("connection terminated")),
          { once: true }
        );
      }),
    undefined,
    save
  ).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(outcome instanceof ConnectorInstanceStalledError);
  assert.equal(
    (outcome as Error).cause instanceof Error && ((outcome as Error).cause as Error).message,
    "connection terminated"
  );
  assert.equal(await withConnectorInstanceWrite(instance, async () => "free", undefined, save), "free");
});

test("a control-plane write has the same hold limit", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "30";
  const instance = "cin_live_control_plane";
  let settle: (() => void) | undefined;
  const stuck = withConnectorInstanceControlPlaneWrite(
    instance,
    () => new Promise<void>((resolve) => void (settle = resolve))
  ).then(
    () => null,
    (error: unknown) => error
  );
  await delay(45); // past the 30 ms limit
  const refusal = await withConnectorInstanceControlPlaneWrite(instance, async () => undefined).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(refusal instanceof ConnectorInstanceStalledError);
  settle?.();
  assert.ok((await stuck) instanceof ConnectorInstanceStalledError, "the caller of a write past its limit is answered as stalled");
});

test("a stuck writer's caller is answered at the limit, its source stays closed until the work settles, and another source still gets in with every slot taken", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "30";
  process.env.PDPP_INGEST_ACTIVE_BATCH_LIMIT = "1"; // one slot: the stuck writer would take it all
  const stuckSource = "cin_live_stuck_a";
  let settle = () => {};
  let workEnded = false;
  const stuck = withConnectorInstanceWrite(
    stuckSource,
    () =>
      new Promise<void>((resolve) => {
        settle = () => {
          workEnded = true;
          resolve();
        };
      }),
    undefined,
    save
  ).then(
    () => null,
    (error: unknown) => error
  );
  // The caller is answered stalled at the limit while its work is still pending.
  assert.ok((await stuck) instanceof ConnectorInstanceStalledError);
  assert.equal(workEnded, false);
  // The same source stays closed: a new writer is refused and does not run.
  let ranOnStuckSource = false;
  const sameSource = await withConnectorInstanceWrite(stuckSource, async () => void (ranOnStuckSource = true), undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(sameSource instanceof ConnectorInstanceStalledError);
  assert.equal(ranOnStuckSource, false);
  // Another source is not held back by the stuck one, though the only slot was the stuck writer's.
  assert.equal(await withConnectorInstanceWrite("cin_live_stuck_b", async () => "other source", undefined, save), "other source");
  // When the work ends the source opens again.
  settle();
  for (let attempt = 0; attempt < 50 && !ranOnStuckSource; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each attempt follows the refusal of the one before.
    await withConnectorInstanceWrite(stuckSource, async () => void (ranOnStuckSource = true), undefined, save).catch(() => delay(1));
  }
  assert.equal(ranOnStuckSource, true);
});

test("a writer that waits for a slot longer than the hold limit is not answered as stalled, and its work then runs with the slot", async () => {
  process.env.PDPP_INGEST_ACTIVE_BATCH_LIMIT = "1";
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "5000";
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "60000";
  const gate = hold();
  // Another source holds the only slot (admitted under the long limit above).
  const slotHolder = withConnectorInstanceWrite("cin_live_slot_a", () => gate.held, undefined, save);
  await delay(10);
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = "30"; // shorter than the wait for the slot
  let ran = false;
  const waiting = withConnectorInstanceWrite("cin_live_slot_b", async () => {
    await new Promise((resolve) => setImmediate(resolve)); // the work takes a moment, as work does
    ran = true;
    return "ran";
  }, undefined, save).then(
    (value) => value,
    (error: unknown) => error
  );
  await delay(45); // past the 30 ms limit, still queued for the slot
  assert.equal(ran, false, "the work does not start without a slot");
  gate.release();
  assert.equal(await waiting, "ran", "queued time does not count against the hold limit");
  assert.equal(ran, true);
  await slotHolder;
});

test("a writer whose wait for a slot ends is not kept in the queue and never runs", async () => {
  process.env.PDPP_INGEST_ACTIVE_BATCH_LIMIT = "1";
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "20";
  const gate = hold();
  const slotHolder = withConnectorInstanceWrite("cin_live_queue_a", () => gate.held, undefined, save);
  await delay(10);
  let ran = false;
  const refused = await withConnectorInstanceWrite("cin_live_queue_b", async () => void (ran = true), undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(refused instanceof ConnectorInstanceAdmissionError, "answered at its wait bound");
  gate.release();
  await slotHolder;
  await delay(10);
  assert.equal(ran, false, "a writer that was refused is not admitted later");
  // The slot is intact: two writers in a row on the single slot both run.
  assert.equal(await withConnectorInstanceWrite("cin_live_queue_c", async () => "c", undefined, save), "c");
  assert.equal(await withConnectorInstanceWrite("cin_live_queue_d", async () => "d", undefined, save), "d");
});

test("a gate held by a writer within its limit answers busy, with the reason", async () => {
  const instance = "cin_live_busy";
  const gate = hold();
  const holder = withConnectorInstanceWrite(instance, () => gate.held, undefined, save);
  await delay(10);
  const refusal = await withConnectorInstanceWrite(instance, async () => undefined, undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(refusal instanceof ConnectorInstanceAdmissionError);
  assert.equal((refusal as ConnectorInstanceAdmissionError).code, "connector_instance_busy");
  assert.equal((refusal as ConnectorInstanceAdmissionError).reason, "gate_held");
  gate.release();
  await holder;
});

test("a full queue behind a live writer is busy with its own reason", async () => {
  process.env.PDPP_INGEST_ADMISSION_QUEUE_LIMIT = "1";
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "2000";
  const instance = "cin_live_queue_full";
  const gate = hold();
  const holder = withConnectorInstanceWrite(instance, () => gate.held, undefined, save);
  await delay(10);
  const queued = withConnectorInstanceWrite(instance, async () => "queued", undefined, save);
  await delay(10);
  const refusal = await withConnectorInstanceWrite(instance, async () => undefined, undefined, save).then(
    () => null,
    (error: unknown) => error
  );
  assert.ok(refusal instanceof ConnectorInstanceAdmissionError);
  assert.equal((refusal as ConnectorInstanceAdmissionError).reason, "queue_full");
  gate.release();
  assert.equal(await queued, "queued");
  await holder;
});

test("the ingest classifier keeps the refusals apart: busy (a live holder), stalled (a holder past its limit), and a storage lock that is not the gate", async () => {
  const { classifyIngestFailure } = await import("../server/records.ts");
  const {
    ConnectorInstanceAdmissionError: Admission,
    ConnectorInstanceStalledError: Stalled,
    StorageLockTimeoutError: Lock,
  } = await import("../server/connector-instance-write-coordinator.ts");
  const busy = classifyIngestFailure(new Admission("gate_held"));
  const full = classifyIngestFailure(new Admission("queue_full"));
  const stalled = classifyIngestFailure(new Stalled());
  const lock = classifyIngestFailure(new Lock());
  assert.equal(busy.code, "connector_instance_busy");
  assert.equal(stalled.code, "connector_instance_storage_stalled");
  assert.equal(lock.code, "storage_lock_timeout");
  assert.equal(full.code, "connector_instance_busy", "a full queue behind a live holder is still a held gate");
  for (const c of [busy, full, stalled, lock]) assert.equal(c.retryable, true);
});
