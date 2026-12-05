// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The gate's delay settings are timer delays, and a timer cannot run longer than 2^31-1 ms: a larger delay is
 * run after 1 ms. A setting above that, or a sum of settings above it, would turn a long wait into an
 * immediate one and break the deferral and admission order. So such a setting is refused with its name, never
 * clamped or replaced by a default, and the server checks every setting (and the delays derived from them)
 * when it starts.
 */

import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";

import {
  assertConnectorInstanceWriteSettings,
  ConnectorInstanceWriteSettingsError,
  MAX_TIMER_MS,
  withConnectorInstanceWrite,
} from "../server/connector-instance-write-coordinator.ts";

const TIMER_SETTINGS = [
  "PDPP_INGEST_LOCK_WAIT_MS",
  "PDPP_INGEST_BACKGROUND_WAIT_MS",
  "PDPP_INGEST_BACKGROUND_QUIET_MS",
  "PDPP_INGEST_BACKGROUND_MAX_DEFER_MS",
  "PDPP_INGEST_WRITE_HOLD_LIMIT_MS",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of TIMER_SETTINGS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of TIMER_SETTINGS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

test("the longest a timer can run is 2^31-1 ms", () => {
  assert.equal(MAX_TIMER_MS, 2_147_483_647);
});

test("defaults pass", () => {
  assert.doesNotThrow(() => assertConnectorInstanceWriteSettings());
});

for (const name of TIMER_SETTINGS) {
  test(`${name}: a value above the timer range is refused by name, not shortened`, () => {
    process.env[name] = String(MAX_TIMER_MS + 1);
    assert.throws(
      () => assertConnectorInstanceWriteSettings(),
      (error: unknown) => error instanceof ConnectorInstanceWriteSettingsError && error.message.includes(name)
    );
  });

  test(`${name}: values that are not a whole positive number of milliseconds are refused`, () => {
    for (const bad of ["0", "-5", "1.5", "30s", "1e9", "abc", "99999999999999999999"]) {
      process.env[name] = bad;
      assert.throws(() => assertConnectorInstanceWriteSettings(), ConnectorInstanceWriteSettingsError, `${name}=${bad}`);
    }
  });
}

test("a hold limit of exactly the timer range is accepted", () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = String(MAX_TIMER_MS);
  assert.doesNotThrow(() => assertConnectorInstanceWriteSettings());
});

test("a lock wait at the timer range is refused, because a save may wait for upkeep that long and the deferral cap is added to it", () => {
  process.env.PDPP_INGEST_LOCK_WAIT_MS = String(MAX_TIMER_MS);
  assert.throws(
    () => assertConnectorInstanceWriteSettings(),
    (error: unknown) => error instanceof ConnectorInstanceWriteSettingsError && /more than the longest a timer can run/.test(error.message)
  );
});

test("a delay derived from valid settings that passes the timer range is refused, naming the settings it came from", () => {
  // Each is valid alone; upkeep's total wait is the sum of the deferral cap and the longer of it and the wait.
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = String(MAX_TIMER_MS - 10);
  assert.throws(
    () => assertConnectorInstanceWriteSettings(),
    (error: unknown) =>
      error instanceof ConnectorInstanceWriteSettingsError &&
      error.message.includes("PDPP_INGEST_BACKGROUND_MAX_DEFER_MS") &&
      /more than the longest a timer can run/.test(error.message)
  );
  process.env.PDPP_INGEST_BACKGROUND_MAX_DEFER_MS = "1000";
  process.env.PDPP_INGEST_BACKGROUND_WAIT_MS = String(MAX_TIMER_MS);
  assert.throws(() => assertConnectorInstanceWriteSettings(), ConnectorInstanceWriteSettingsError);
  process.env.PDPP_INGEST_BACKGROUND_WAIT_MS = String(MAX_TIMER_MS - 1000);
  assert.doesNotThrow(() => assertConnectorInstanceWriteSettings(), "1000 + (MAX - 1000) fits exactly");
});

test("a write made with a refused setting fails with the settings error and leaves the gate free", async () => {
  process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS = String(MAX_TIMER_MS + 1);
  await assert.rejects(() => withConnectorInstanceWrite("cin_settings", async () => "x", undefined, { purpose: "other" }), ConnectorInstanceWriteSettingsError);
  delete process.env.PDPP_INGEST_WRITE_HOLD_LIMIT_MS;
  assert.equal(await withConnectorInstanceWrite("cin_settings", async () => "x", undefined, { purpose: "other" }), "x", "the gate and its slot were released");
});
