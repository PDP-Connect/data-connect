// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { groupAlive, killGroup, pidAlive, ProcessLedger } from "./test-process-groups.ts";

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
