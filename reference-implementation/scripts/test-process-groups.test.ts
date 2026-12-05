// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  groupAlive,
  isLifetimeBound,
  isSignalableId,
  killGroup,
  pidAlive,
  ProcessLedger,
  processStartToken,
  sigtermProofSupervisor,
} from "./test-process-groups.ts";

const MODULE = fileURLToPath(new URL("./test-process-groups.ts", import.meta.url));

interface Reported {
  pid: number;
  token: string;
}

/** The grandchild a `sigtermProofSupervisor` child reported on its stdout. */
function reportedGrandchild(child: ChildProcess): Promise<Reported> {
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.stdout?.on("data", (chunk: Buffer) => {
      const found = /GRANDCHILD=(\{.*\})/.exec(chunk.toString());
      if (found) {
        resolve(JSON.parse(found[1] as string) as Reported);
      }
    });
  });
}

function exited(child: ChildProcess): Promise<void> {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once("exit", () => resolve()));
}

async function spawnGroup(ledger: ProcessLedger): Promise<{ grandchild: number; leader: number }> {
  const child = ledger.trackGroup(
    spawn(process.execPath, ["-e", sigtermProofSupervisor(MODULE)], { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  );
  const grandchild = await reportedGrandchild(child);
  assert.ok(child.pid);
  assert.equal(ledger.trackPid(grandchild.pid, grandchild.token), true);
  return { grandchild: grandchild.pid, leader: child.pid };
}

async function gone(done: () => boolean, limitMs = 3000): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline && !done()) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return done();
}

test("killGroup ends a group whose members ignore SIGTERM, grandchild included", async () => {
  const ledger = new ProcessLedger();
  const { grandchild, leader } = await spawnGroup(ledger);
  assert.ok(groupAlive(leader) && pidAlive(grandchild), "the fixture is running");
  // This test holds the child it just spawned, so it vouches for the group.
  await killGroup(leader, () => true, 100);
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
  await killGroup(leader, () => true, 100);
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
    assert.equal(ledger.trackPid(id, "any"), false);
    assert.equal(ledger.trackGroup({ pid: id }).pid, id);
  }
  assert.deepEqual(ledger.alive(), []);
  assert.equal(groupAlive(1), false);
  assert.equal(pidAlive(1), false);
  await assert.rejects(
    killGroup(1, () => true),
    /refusing to signal/
  );
  await ledger.reapAndAssertNoneAlive();
});

test("a pid read from a file is adopted only if its start time is the one captured at spawn", async () => {
  const stranger = spawnStranger();
  const strangerPid = stranger.pid as number;
  try {
    const captured = await new Promise<string>((resolve) => {
      const poll = setInterval(() => {
        const token = processStartToken(strangerPid);
        if (token !== null) {
          clearInterval(poll);
          resolve(token);
        }
      }, 10);
    });
    const ledger = new ProcessLedger();
    // A pid file names this number, but the start time written with it belongs to an earlier process: the number was reused.
    assert.equal(ledger.trackPid(strangerPid, "proc:an-earlier-process"), false);
    await ledger.reapAndAssertNoneAlive();
    assert.equal(pidAlive(strangerPid), true, "a process that is not the recorded one was not signalled");
    // With the start time captured while the process was held, the same number is the recorded process.
    assert.equal(ledger.trackPid(strangerPid, captured), true);
    await ledger.reapAndAssertNoneAlive();
    assert.equal(await gone(() => !pidAlive(strangerPid)), true, "the recorded process was ended");
  } finally {
    if (stranger.exitCode === null && stranger.signalCode === null) {
      stranger.kill("SIGKILL");
    }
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
    assert.equal(ledger.trackPid(strangerPid, "start-recorded"), true);
    await assert.rejects(ledger.reapAndAssertNoneAlive(), new RegExp(`unverifiable: ${strangerPid}`));
    assert.equal(pidAlive(strangerPid), true, "the process with a reused number was not signalled");
  } finally {
    process.kill(-strangerPid, "SIGKILL");
  }
});

test("a group is forgotten when its child exits and no member is left, so a later reap cannot signal the number", async () => {
  const ledger = new ProcessLedger();
  const child = ledger.trackGroup(spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" }));
  await exited(child);
  assert.deepEqual(ledger.alive(), []);
  const stranger = spawnStranger();
  try {
    await ledger.reapAndAssertNoneAlive();
    assert.equal(pidAlive(stranger.pid as number), true);
  } finally {
    process.kill(-(stranger.pid as number), "SIGKILL");
  }
});

/** A leader that exits when told to, leaving its SIGTERM-proof grandchild running. */
function spawnLeaderThatExitsOnCommand(ledger: ProcessLedger): ChildProcess {
  return ledger.trackGroup(
    spawn(process.execPath, ["-e", sigtermProofSupervisor(MODULE, true)], { detached: true, stdio: ["pipe", "pipe", "ignore"] })
  );
}

test("a member recorded while the leader lived is ended after the leader exits", async () => {
  const ledger = new ProcessLedger();
  const child = spawnLeaderThatExitsOnCommand(ledger);
  const grandchild = await reportedGrandchild(child);
  // Recorded with its spawn-time start time before the leader can exit.
  assert.equal(ledger.trackPid(grandchild.pid, grandchild.token), true);
  child.stdin?.write("exit\n");
  await exited(child);
  assert.equal(pidAlive(grandchild.pid), true, "the leader is gone and the grandchild runs");
  assert.deepEqual(ledger.alive(), [grandchild.pid], "the recorded member is still tracked, by its own identity");
  await ledger.reapAndAssertNoneAlive();
  assert.equal(pidAlive(grandchild.pid), false);
  assert.equal(groupAlive(child.pid as number), false);
});

test("a member found only after the leader exits is reported and never signalled", async () => {
  // A second ledger is the backstop that ends the grandchild this one must leave alone.
  const backstop = new ProcessLedger();
  const ledger = new ProcessLedger();
  const child = spawnLeaderThatExitsOnCommand(ledger);
  const grandchild = await reportedGrandchild(child);
  try {
    assert.equal(backstop.trackPid(grandchild.pid, grandchild.token), true);
    // Not recorded in `ledger`: it only turns up in the group after the leader exits.
    child.stdin?.write("exit\n");
    await exited(child);
    await assert.rejects(ledger.reapAndAssertNoneAlive(), new RegExp(`unverifiable: ${grandchild.pid}`));
    assert.equal(pidAlive(grandchild.pid), true, "a process this ledger did not record was not signalled");
  } finally {
    await backstop.reapAndAssertNoneAlive();
  }
  assert.equal(pidAlive(grandchild.pid), false, "the backstop, which recorded it at spawn, ended it");
});

test("with an injected inventory, a member found after the leader exits is reported and no signal is sent", async () => {
  const sent: string[] = [];
  let leaderExit: () => void = () => undefined;
  const ledger = new ProcessLedger({
    members: () => [424242, 424243],
    send: (target, signal) => {
      if (signal !== 0) {
        sent.push(`${signal}:${target}`);
      }
      return true;
    },
    startToken: (pid) => `start-${pid}`,
  });
  ledger.trackGroup({
    once: (_event, listener) => {
      leaderExit = listener;
    },
    pid: 424242,
  });
  leaderExit();
  await assert.rejects(ledger.reapAndAssertNoneAlive(), /unverifiable: 424243/);
  assert.deepEqual(sent, [], "neither the group nor the member found after the exit was signalled");
});

test("the SIGKILL after the grace is not sent when the group is no longer the recorded one", async () => {
  const sent: string[] = [];
  let leaderExit: () => void = () => undefined;
  // The group is "alive" throughout. The leader is reaped during the grace: the group is no longer provably ours, and
  // the number may now name someone else's group.
  const ledger = new ProcessLedger({
    members: () => [424242, 424243],
    send: (target, signal) => {
      if (signal !== 0) {
        sent.push(`${signal}:${target}`);
        if (signal === "SIGTERM") {
          leaderExit();
        }
      }
      return true;
    },
    startToken: (pid) => `start-${pid}`,
  });
  ledger.trackGroup({
    once: (_event, listener) => {
      leaderExit = listener;
    },
    pid: 424242,
  });
  await assert.rejects(ledger.reapAndAssertNoneAlive(), /unverifiable: 424243/);
  assert.deepEqual(sent, ["SIGTERM:-424242"]);
});

test("a start time with one-second precision never authorises a signal: the process is reported", async () => {
  const stranger = spawnStranger();
  const strangerPid = stranger.pid as number;
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    // What the `ps` fallback reads: two different processes can read alike.
    const ledger = new ProcessLedger({ startToken: () => "ps:Thu Dec  3 13:00:00 2026" });
    assert.equal(ledger.trackPid(strangerPid, "ps:Thu Dec  3 13:00:00 2026"), true);
    assert.equal(isLifetimeBound("ps:Thu Dec  3 13:00:00 2026"), false);
    assert.equal(isLifetimeBound("proc:12345"), true);
    await assert.rejects(ledger.reapAndAssertNoneAlive(), new RegExp(`unverifiable: ${strangerPid}`));
    assert.equal(pidAlive(strangerPid), true, "a process identified only by a coarse start time was not signalled");
  } finally {
    stranger.kill("SIGKILL");
  }
});

test("an unreadable group inventory is a failure, not an empty group", async () => {
  const sent: string[] = [];
  let leaderExit: () => void = () => undefined;
  const ledger = new ProcessLedger({
    members: () => null,
    send: (target, signal) => {
      if (signal !== 0) {
        sent.push(`${signal}:${target}`);
      }
      return true;
    },
    startToken: (pid) => `start-${pid}`,
  });
  ledger.trackGroup({
    once: (_event, listener) => {
      leaderExit = listener;
    },
    pid: 424242,
  });
  leaderExit();
  await assert.rejects(ledger.reapAndAssertNoneAlive(), /unverifiable: 424242/);
  assert.deepEqual(sent, [], "nothing was signalled");
});

test("a member whose identity cannot be read is a failure, not absent", async () => {
  let leaderExit: () => void = () => undefined;
  const ledger = new ProcessLedger({
    members: () => [424242, 424243],
    send: () => true,
    startToken: (pid) => (pid === 424243 ? null : `start-${pid}`),
  });
  ledger.trackGroup({
    once: (_event, listener) => {
      leaderExit = listener;
    },
    pid: 424242,
  });
  leaderExit();
  await assert.rejects(ledger.reapAndAssertNoneAlive(), /unverifiable: 424243/);
});

// A stand-in test process: it records a detached supervisor group in a ledger, then waits to be interrupted.
function interruptedTestProcess(withInertListener: boolean, ledgers = 1, swallowSelfSignals = false): string {
  return [
    // Report every signal the process sends itself: a re-raise.
    "const realKill = process.kill;",
    `process.kill = (pid, signal) => {
      if (pid === process.pid && signal !== 0) {
        process.stdout.write('SELFKILL ' + signal + '\\n');
        if (${swallowSelfSignals}) return true;
      }
      return realKill.call(process, pid, signal);
    };`,
    // A listener that does not end the process, as a harness's might not.
    withInertListener ? "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});" : "",
    "const { spawn } = require('node:child_process');",
    `const { ProcessLedger, processStartToken, sigtermProofSupervisor } = require(${JSON.stringify(MODULE)});`,
    "const ledger = new ProcessLedger({ interruptGraceMs: 300 });",
    ...Array.from({ length: ledgers - 1 }, () => "new ProcessLedger({ interruptGraceMs: 300 });"),
    `const supervisor = sigtermProofSupervisor(${JSON.stringify(MODULE)});`,
    "const child = ledger.trackGroup(spawn(process.execPath, ['-e', supervisor], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }));",
    "const leader = JSON.stringify({ pid: child.pid, token: processStartToken(child.pid) });",
    "child.stdout.on('data', (data) => process.stdout.write('LEADER=' + leader + ' ' + data));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
}

for (const [signal, withInertListener] of [
  ["SIGINT", false],
  ["SIGTERM", false],
  ["SIGINT", true],
  ["SIGTERM", true],
] as const) {
  const label = withInertListener ? "another listener that does not end it" : "no other listener";
  test(`${signal} to a test process (${label}) ends the detached groups it recorded and the process still dies of the signal`, async () => {
    // The backstop ends the groups if the interrupted process did not.
    const backstop = new ProcessLedger();
    const inner = spawn(process.execPath, ["-e", interruptedTestProcess(withInertListener)], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const reported = await new Promise<{ grandchild: Reported; leader: Reported }>((resolve, reject) => {
        inner.on("error", reject);
        inner.stdout?.on("data", (chunk: Buffer) => {
          const found = /LEADER=(\{.*?\}) GRANDCHILD=(\{.*\})/.exec(chunk.toString());
          if (found) {
            resolve({ grandchild: JSON.parse(found[2] as string), leader: JSON.parse(found[1] as string) });
          }
        });
      });
      assert.equal(backstop.trackPid(reported.leader.pid, reported.leader.token), true);
      assert.equal(backstop.trackPid(reported.grandchild.pid, reported.grandchild.token), true);
      assert.ok(groupAlive(reported.leader.pid) && pidAlive(reported.grandchild.pid), "the fixture is running");
      const closed = new Promise<void>((resolve) => inner.once("close", () => resolve()));
      inner.kill(signal);
      // A process that outlives the signal fails the test; it does not hang it.
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running 8 s after the signal"), 8000);
      });
      const outcome = await Promise.race([closed.then(() => "closed"), timedOut]);
      clearTimeout(timer);
      assert.equal(outcome, "closed");
      assert.equal(inner.signalCode, signal, "the signal is re-raised, so the process still dies of it");
      assert.equal(await gone(() => !groupAlive(reported.leader.pid)), true, "the detached group was ended");
      assert.equal(pidAlive(reported.grandchild.pid), false, "so was its SIGTERM-proof grandchild");
    } finally {
      if (inner.exitCode === null && inner.signalCode === null) {
        inner.kill("SIGKILL");
      }
      await backstop.reapAndAssertNoneAlive();
    }
  });
}

for (const withInertListener of [false, true]) {
  test(`two ledgers in one process re-raise an interrupt once (${withInertListener ? "with" : "without"} another listener)`, async () => {
    const backstop = new ProcessLedger();
    const inner = spawn(process.execPath, ["-e", interruptedTestProcess(withInertListener, 2, true)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    inner.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    try {
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (/GRANDCHILD=/.test(output)) {
            clearInterval(poll);
            resolve();
          }
        }, 10);
      });
      const found = /LEADER=(\{.*?\}) GRANDCHILD=(\{.*\})/.exec(output);
      const leader = JSON.parse(found?.[1] as string) as Reported;
      const grandchild = JSON.parse(found?.[2] as string) as Reported;
      backstop.trackPid(leader.pid, leader.token);
      backstop.trackPid(grandchild.pid, grandchild.token);
      // The stand-in swallows signals it sends itself, so that it outlives a re-raise and every one can be counted.
      inner.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(output.match(/SELFKILL SIGTERM/g)?.length, 1, `one re-raise, not one per ledger\n${output}`);
    } finally {
      if (inner.exitCode === null && inner.signalCode === null) {
        inner.kill("SIGKILL");
      }
      await backstop.reapAndAssertNoneAlive();
    }
  });
}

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
