// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { groupAlive, isSignalableId, killGroup, pidAlive, ProcessLedger } from "./test-process-groups.ts";

// A group leader and a grandchild that both ignore SIGTERM and report the grandchild's pid.
const SUPERVISOR = [
  "const { spawn } = require('node:child_process');",
  "const grandchild = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { stdio: 'ignore' });",
  "process.on('SIGTERM', () => {});",
  "process.stdout.write('GRANDCHILD_PID=' + grandchild.pid + '\\n');",
  "setInterval(() => {}, 1000);",
].join("\n");

async function spawnGroup(ledger: ProcessLedger): Promise<{ grandchild: number; leader: number }> {
  const child = ledger.trackGroup(
    spawn(process.execPath, ["-e", SUPERVISOR], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  );
  const grandchild = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.stdout?.on("data", (chunk: Buffer) => {
      const found = /GRANDCHILD_PID=(\d+)/.exec(chunk.toString());
      if (found) {
        resolve(Number(found[1]));
      }
    });
  });
  assert.ok(child.pid);
  ledger.trackPid(grandchild);
  return { grandchild, leader: child.pid };
}

test("killGroup ends a group whose members ignore SIGTERM, grandchild included", async () => {
  const ledger = new ProcessLedger();
  const { grandchild, leader } = await spawnGroup(ledger);
  assert.ok(groupAlive(leader) && pidAlive(grandchild), "the fixture is running");
  await killGroup(leader, 100);
  assert.equal(groupAlive(leader), false);
  assert.equal(pidAlive(grandchild), false);
  await ledger.reapAndAssertNoneAlive();
});

test("the ledger reaps what a failed test left behind, and a file can assert none is alive", async () => {
  const ledger = new ProcessLedger();
  const groups: { grandchild: number; leader: number }[] = [];
  // A test body that spawns two groups and then throws before any cleanup of its own.
  await assert.rejects(async () => {
    groups.push(await spawnGroup(ledger), await spawnGroup(ledger));
    throw new Error("the test body failed");
  }, /the test body failed/);
  assert.equal(ledger.alive().length > 0, true, "without teardown the groups are still running");
  await ledger.reapAndAssertNoneAlive();
  for (const { grandchild, leader } of groups) {
    assert.equal(groupAlive(leader), false);
    assert.equal(pidAlive(grandchild), false);
  }
});

test("reaping groups that are already gone is not an error", async () => {
  const ledger = new ProcessLedger();
  const { leader } = await spawnGroup(ledger);
  await killGroup(leader, 100);
  await ledger.reapAndAssertNoneAlive();
});

// A process that belongs to nobody in this file: another run's, or one the OS gave a number this file once recorded.
function spawnStranger() {
  return spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
    detached: true,
    stdio: "ignore",
  });
}

test("ids that address everything are refused: 0, 1, negatives and non-integers are never recorded or signalled", async () => {
  for (const id of [0, 1, -1, -1234, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isSignalableId(id), false, String(id));
  }
  const ledger = new ProcessLedger();
  for (const id of [0, 1, -1, 2.5]) {
    assert.equal(ledger.trackPid(id), false);
    assert.equal(ledger.trackGroup({ pid: id }).pid, id);
  }
  assert.deepEqual(ledger.alive(), []);
  assert.equal(groupAlive(1), false);
  assert.equal(pidAlive(1), false);
  await assert.rejects(killGroup(1), /refusing to signal/);
  await ledger.reapAndAssertNoneAlive();
});

test("a process that started before the caller's own start is ignored, not recorded and not signalled", async () => {
  const stranger = spawnStranger();
  const strangerPid = stranger.pid as number;
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const ledger = new ProcessLedger();
    // A fixture directory left by an overlapping or earlier run names this pid: the caller started ten seconds ago.
    assert.equal(ledger.trackPid(strangerPid, { notStartedBefore: Date.now() + 10_000 }), false);
    await ledger.reapAndAssertNoneAlive();
    assert.equal(pidAlive(strangerPid), true, "the other run's process was not signalled");
  } finally {
    process.kill(-strangerPid, "SIGKILL");
  }
});

test("a recorded number that now names a different process is reported and never signalled", async () => {
  const stranger = spawnStranger();
  const strangerPid = stranger.pid as number;
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Stand in for the OS reusing the number: the start time read at reap time is not the one read when recording.
    let reads = 0;
    const ledger = new ProcessLedger({ startToken: () => `start-${reads++ === 0 ? "recorded" : "someone-else"}` });
    assert.equal(ledger.trackPid(strangerPid), true);
    await assert.rejects(ledger.reapAndAssertNoneAlive(), new RegExp(`unverifiable: ${strangerPid}`));
    assert.equal(pidAlive(strangerPid), true, "the process with a reused number was not signalled");
  } finally {
    process.kill(-strangerPid, "SIGKILL");
  }
});

test("a group is forgotten when its child exits, so a later reap cannot signal the number", async () => {
  const ledger = new ProcessLedger();
  const child = ledger.trackGroup(spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" }));
  await new Promise((resolve) => child.once("exit", resolve));
  assert.deepEqual(ledger.alive(), []);
  const stranger = spawnStranger();
  try {
    await ledger.reapAndAssertNoneAlive();
    assert.equal(pidAlive(stranger.pid as number), true);
  } finally {
    process.kill(-(stranger.pid as number), "SIGKILL");
  }
});

test("a group that cannot be ended fails the assertion", async () => {
  // The signaller drops SIGTERM and SIGKILL, so the group stays alive however it is reaped.
  const ledger = new ProcessLedger({ send: (target, signal) => (signal === 0 ? probe(target) : true) });
  const child = ledger.trackGroup(spawnStranger());
  const pid = child.pid as number;
  try {
    await assert.rejects(ledger.reapAndAssertNoneAlive(), new RegExp(`${pid}`));
  } finally {
    process.kill(-pid, "SIGKILL");
  }
});

function probe(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch {
    return false;
  }
}
