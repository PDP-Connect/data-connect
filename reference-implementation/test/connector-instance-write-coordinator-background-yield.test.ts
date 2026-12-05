// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Saving a source's records and building the index for them (search, meaning) both write
 * through one gate per source. On the live instance a first sync of about 181,000 records
 * stopped because the index upkeep for that source held the gate for up to 14 seconds at a
 * time while each record being saved waited only 2 seconds: 34 of the sync's 37 failed
 * writes landed while its own upkeep held the gate.
 *
 * The rule these tests pin: saving records goes first. Upkeep waits for a quiet moment
 * before it takes the gate, and a record being saved waits out an upkeep step that already
 * holds it. Upkeep is still never starved: it takes the gate after a bounded delay.
 *
 * The timing values are set small through the same environment variables the server reads.
 */

import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";

import {
  __lastSaveSourceCountForTest,
  ConnectorInstanceAdmissionError,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";

const ENV = [
  "PDPP_INGEST_LOCK_WAIT_MS",
  "PDPP_INGEST_BACKGROUND_WAIT_MS",
  "PDPP_INGEST_BACKGROUND_QUIET_MS",
  "PDPP_INGEST_BACKGROUND_MAX_DEFER_MS",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV) saved[name] = process.env[name];
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "50";
  process.env.PDPP_INGEST_BACKGROUND_WAIT_MS = "3000";
  process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "150";
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "600";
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
const upkeep = { background: true } as const;

test("a record being saved waits out an upkeep step on the same source instead of failing busy", async () => {
  const instance = "cin_yield_hold";
  const gate = hold();
  const upkeepStep = withConnectorInstanceWrite(instance, () => gate.held, undefined, { ...upkeep, phase: "semantic-backfill" });
  await delay(30); // the upkeep step holds the gate; the lock wait is 50 ms
  setTimeout(gate.release, 45); // the step ends after the save has waited past the lock wait
  const save = await withConnectorInstanceWrite(instance, async () => "saved", undefined, { phase: "ingest-record", purpose: "record_save" }).then(
    (value) => value,
    (error: unknown) => error
  );
  await upkeepStep;
  assert.ok(
    !(save instanceof ConnectorInstanceAdmissionError),
    "the save failed busy while the same source's own upkeep held the gate"
  );
  assert.equal(save, "saved");
});

test("another writer that is not upkeep still fails busy after the normal wait", async () => {
  const instance = "cin_yield_control";
  const gate = hold();
  const holder = withConnectorInstanceWrite(instance, () => gate.held, undefined, { phase: "ingest-record", purpose: "record_save" });
  await delay(30);
  const second = await withConnectorInstanceWrite(instance, async () => "x", undefined, { phase: "ingest-record", purpose: "record_save" }).then(
    () => null,
    (error: unknown) => error
  );
  gate.release();
  await holder;
  assert.ok(second instanceof ConnectorInstanceAdmissionError, "foreground waits keep the short bound");
});

test("upkeep waits for a quiet moment: a save that arrives first goes first", async () => {
  const instance = "cin_yield_order";
  const order: string[] = [];
  await withConnectorInstanceWrite(instance, async () => order.push("save-1"), undefined, { phase: "ingest-record", purpose: "record_save" });
  const step = withConnectorInstanceWrite(
    instance,
    async () => {
      order.push("upkeep");
    },
    undefined,
    { ...upkeep, phase: "lexical-backfill" }
  );
  // the save arrives inside the quiet window: upkeep has not started
  const save2 = withConnectorInstanceWrite(instance, async () => order.push("save-2"), undefined, { phase: "ingest-record", purpose: "record_save" });
  await save2;
  await step;
  assert.deepEqual(order, ["save-1", "save-2", "upkeep"]);
});

test("upkeep is never starved: after the bounded delay it takes the gate even under constant saving", async () => {
  const instance = "cin_yield_starve";
  let running = true;
  let upkeepRanAt: number | null = null;
  const started = Date.now();
  const saver = (async () => {
    while (running) {
      await withConnectorInstanceWrite(instance, () => delay(5), undefined, { phase: "ingest-record", purpose: "record_save" }).catch(() => undefined);
      await delay(20);
    }
  })();
  await withConnectorInstanceWrite(
    instance,
    async () => {
      upkeepRanAt = Date.now() - started;
    },
    undefined,
    { ...upkeep, phase: "semantic-backfill" }
  );
  running = false;
  await saver;
  assert.ok(upkeepRanAt !== null && upkeepRanAt < 2000, `upkeep ran after ${upkeepRanAt} ms`);
});

test("a save that queues behind two upkeep steps is handed the gate before the second one", async () => {
  const instance = "cin_yield_handover";
  const order: string[] = [];
  const gate = hold();
  const first = withConnectorInstanceWrite(instance, async () => { order.push("upkeep-1"); await gate.held; }, undefined, { ...upkeep, phase: "lexical-backfill" });
  await delay(30);
  const second = withConnectorInstanceWrite(instance, async () => { order.push("upkeep-2"); await delay(50); }, undefined, { ...upkeep, phase: "semantic-backfill" });
  await delay(30); // upkeep-2 is queued behind upkeep-1
  const save = withConnectorInstanceWrite(instance, async () => order.push("save"), undefined, { phase: "ingest-record", purpose: "record_save" });
  gate.release();
  await Promise.all([first, second, save]);
  assert.deepEqual(order, ["upkeep-1", "save", "upkeep-2"], "upkeep yields the gate to the waiting save");
});

test("a foreground write that is not a record save does not make upkeep wait for the quiet window", async () => {
  // Upkeep writes its own progress through the gate too. If that counted as a record save, every upkeep step
  // would wait out the quiet window behind the step before it, and a source's index would take minutes to build.
  process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "400";
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "600";
  const instance = "cin_yield_not_a_save";
  await withConnectorInstanceWrite(instance, async () => "progress", undefined, { phase: "backfill-progress", purpose: "other" });
  const startedAt = performance.now();
  await withConnectorInstanceWrite(instance, async () => "step", undefined, { ...upkeep, phase: "semantic-backfill" });
  const waitedMs = performance.now() - startedAt;
  assert.ok(waitedMs < 300, `the upkeep step waited ${waitedMs} ms behind a write that saved no record`);
});

test("upkeep stays out while another write holds the gate, but only a record save leaves a quiet window behind it", async () => {
  process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "400";
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "600";
  const waitedBehind = async (instance: string, purpose: "other" | "record_save") => {
    const gate = hold();
    const holder = withConnectorInstanceWrite(instance, () => gate.held, undefined, { phase: "held", purpose });
    await delay(10);
    const step = withConnectorInstanceWrite(instance, async () => performance.now(), undefined, { ...upkeep, phase: "semantic-backfill" });
    gate.release();
    const startedAt = await step;
    await holder;
    return startedAt;
  };
  const releasedAt = performance.now();
  const afterOther = await waitedBehind("cin_yield_hold_other", "other");
  assert.ok(afterOther - releasedAt < 300, `upkeep waited ${afterOther - releasedAt} ms after a write that saved no record`);
  const savedAt = performance.now();
  const afterSave = await waitedBehind("cin_yield_hold_save", "record_save");
  assert.ok(afterSave - savedAt >= 300, `upkeep started ${afterSave - savedAt} ms after a record save, inside its quiet window`);
});

test("the record of when each source last saved keeps only sources inside the quiet window", async () => {
  process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "30";
  await withConnectorInstanceWrite("cin_prune_a", async () => "a", undefined, { phase: "ingest-record", purpose: "record_save" });
  await withConnectorInstanceWrite("cin_prune_b", async () => "b", undefined, { phase: "ingest-record", purpose: "record_save" });
  await delay(45); // past the 30 ms quiet window
  await withConnectorInstanceWrite("cin_prune_c", async () => "c", undefined, { phase: "ingest-record", purpose: "record_save" });
  assert.equal(__lastSaveSourceCountForTest(), 1, "the two sources that went quiet were forgotten; only the one that just saved is kept");
});
