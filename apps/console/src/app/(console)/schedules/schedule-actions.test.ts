// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

const calls: string[] = [];
let status = "paused";
mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
mock.module(new URL("../lib/operator-runs.ts", import.meta.url).href, {
  namedExports: {
    pauseConnection: async (id: string) => { calls.push(`pause ${id}`); return { status }; },
    resumeConnection: async (id: string) => { calls.push(`resume ${id}`); return { status }; },
    deleteConnectionSchedule: async () => {},
    deleteConnectorSchedule: async () => {},
    pauseConnectionSchedule: async () => {},
    pauseConnectorSchedule: async () => {},
    saveConnectionSchedule: async () => {},
    saveConnectorSchedule: async () => {},
  },
});

test("Pause and Resume on Schedules act on the connection, and report an answer that changed nothing", async () => {
  const { pauseSyncingAction, resumeSyncingAction } = await import("./actions.ts");
  assert.deepEqual(await pauseSyncingAction("source-1"), { ok: true });
  status = "resumed";
  assert.deepEqual(await resumeSyncingAction("source-1"), { ok: true });
  status = "not_active";
  assert.equal((await pauseSyncingAction("source-1")).ok, false);
  assert.deepEqual(calls, ["pause source-1", "resume source-1", "pause source-1"]);
});
