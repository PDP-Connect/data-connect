// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Teardown for a test that spawns processes which may ignore SIGTERM.
 *
 * A test that spawns a detached child (a process group of its own) and a
 * grandchild that traps SIGTERM leaves both running if the test fails, times
 * out, or its process is interrupted before the code that kills them runs. A
 * ledger records every group and pid the file spawns. `reapAll` ends them
 * with a short SIGTERM grace and then SIGKILL on the whole group, and the
 * file's `after` hook asserts none is alive. An `exit` listener kills the
 * recorded groups once more when the test process ends normally.
 *
 * A number is not a process: the operating system reuses pids, and a checkout
 * can be shared by overlapping runs. So the ledger never signals a bare
 * number. A process's identity is its start time, read while the caller holds
 * the process (at spawn): `trackGroup` reads it from the child it was handed,
 * and `trackPid` takes the start time the spawner captured, never one read
 * later. The ledger signals a target only while its start time still matches,
 * and signals nothing, and reports the target, when it cannot tell. The same
 * check runs again before each later signal, SIGKILL included. A start time
 * counts as identity only if it is lifetime-bound (`isLifetimeBound`): Linux's
 * /proc clock ticks are; the `ps` fallback has one-second precision and is not,
 * so on such a platform a recorded process is reported and never signalled.
 *
 * Authority over a group is its leader's: while the leader child is unreaped
 * its group id cannot be reused, so the whole group is the ledger's to signal.
 * When the leader exits that authority ends. A member that outlives its leader
 * is the ledger's only if the spawner recorded it with `trackPid` and its start
 * time while the group was still the ledger's. A process found in the group only
 * after the leader exited is never adopted: it may have joined the group, or
 * taken the number, since. It is reported and not signalled.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DEFAULT_GRACE_MS = 200;
const WAIT_STEP_MS = 20;
const WAIT_LIMIT_MS = 5000;

type Signaller = (target: number, signal: NodeJS.Signals | 0) => boolean;

function sendSignal(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    // ESRCH: nothing left. EPERM: it exists, and is not ours to end.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A pid or process-group id that can be signalled: an integer above 1. 0, 1 and negatives address everything. */
export function isSignalableId(id: unknown): id is number {
  return typeof id === "number" && Number.isInteger(id) && id > 1;
}

/**
 * The process's identity for one lifetime of its number, or null when it is gone or cannot be read.
 * `proc:<ticks>` is /proc/<pid>/stat field 22: the start time in clock ticks since boot. Two reads that agree are the
 * same process. `ps:<lstart>` is the fallback where /proc is missing; `ps` prints the start time to the second only,
 * so two different processes can read alike, and it is never enough to signal on (see `isLifetimeBound`).
 */
export function processStartToken(pid: number): string | null {
  if (!isSignalableId(pid)) {
    return null;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 counts from the field after the parenthesised command name, which may itself contain spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = fields[19];
    if (start) {
      return `proc:${start}`;
    }
  } catch {
    // no /proc here, or the process is gone: ask ps
  }
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  const token = ps.status === 0 ? ps.stdout.trim() : "";
  return token === "" ? null : `ps:${token}`;
}

/** True when equal tokens prove the same process lifetime. The `ps:` fallback has one-second precision and does not. */
export function isLifetimeBound(token: string): boolean {
  return !token.startsWith("ps:");
}

/** True while any process of the group led by `pid` exists. */
export function groupAlive(pid: number): boolean {
  return isSignalableId(pid) && sendSignal(-pid, 0);
}

export function pidAlive(pid: number): boolean {
  return isSignalableId(pid) && sendSignal(pid, 0);
}

async function waitUntil(done: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (done()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  return done();
}

/**
 * End a whole process group: SIGTERM, a short grace, then SIGKILL to the negative pid. `stillOurs` is asked before
 * each signal, so the SIGKILL after the grace is sent only if the group is still the one the caller recorded: a
 * group that ended during the grace may have its number reused by someone else's.
 */
export async function killGroup(
  pid: number,
  stillOurs: () => boolean,
  graceMs = DEFAULT_GRACE_MS,
  send: Signaller = sendSignal
): Promise<void> {
  if (!isSignalableId(pid)) {
    throw new Error(`refusing to signal process group ${String(pid)}`);
  }
  if (!stillOurs()) {
    return;
  }
  send(-pid, "SIGTERM");
  if (!(await waitUntil(() => !send(-pid, 0), graceMs))) {
    if (!stillOurs()) {
      return;
    }
    send(-pid, "SIGKILL");
  }
  await waitUntil(() => !send(-pid, 0), WAIT_LIMIT_MS);
}

/** The pids whose process group is `pgid`, from `ps` (the same flags work on Linux and macOS). Null when `ps` fails. */
function groupMembers(pgid: number): number[] | null {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
  if (ps.error || ps.status !== 0) {
    return null;
  }
  const members: number[] = [];
  for (const line of ps.stdout.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const [pid, group] = line.trim().split(/\s+/).map(Number);
    if (!(Number.isInteger(pid) && Number.isInteger(group))) {
      return null;
    }
    if (group === pgid) {
      members.push(pid as number);
    }
  }
  return members;
}

/**
 * A supervisor that leads a process group, with a grandchild in it: both ignore SIGTERM. It prints
 * `GRANDCHILD=<json {pid, token}>`, the token read while it holds the live grandchild. Pass `exitOnStdin` for a
 * leader that exits when its stdin receives data, and leaves the grandchild running. `module` is the path of this file.
 */
export function sigtermProofSupervisor(module: string, exitOnStdin = false): string {
  return [
    "const { spawn } = require('node:child_process');",
    `const { processStartToken } = require(${JSON.stringify(module)});`,
    "const grandchild = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { stdio: 'ignore' });",
    "process.on('SIGTERM', () => {});",
    "process.stdout.write('GRANDCHILD=' + JSON.stringify({ pid: grandchild.pid, token: processStartToken(grandchild.pid) }) + '\\n');",
    exitOnStdin ? "process.stdin.once('data', () => process.exit(0));" : "setInterval(() => {}, 1000);",
  ].join("\n");
}

export interface ProcessLedgerOptions {
  /** Replaces `process.kill`, so a test can stand in a process that cannot be ended. */
  send?: Signaller;
  /** Replaces the start-time lookup, so a test can stand in the OS reusing a number. */
  startToken?: (pid: number) => string | null;
  /** Replaces the process-group inventory (null: unreadable), so a test can stand in members found after a leader exits. */
  members?: (pgid: number) => number[] | null;
  /** How long a handled SIGINT or SIGTERM may leave the process running before the ledger re-raises it. */
  interruptGraceMs?: number;
}

interface GroupRecord {
  leader: number;
  leaderToken: string;
  /** Set when the leader child's `exit` event fires: the child was reaped, so its number is no longer held. */
  leaderExited: boolean;
}

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
const INTERRUPT_GRACE_MS = 2000;
const STRANGER_WAIT_MS = 1000;

// Process-wide, not per ledger: a file may hold several ledgers, and one interrupt must be re-raised once.
const ownSignalHandlers = new Set<(signal: NodeJS.Signals) => void>();
let interruptHandled = false;

export class ProcessLedger {
  /** Groups whose leader child has not exited: the only groups the ledger signals as a whole. */
  readonly #groups = new Map<number, GroupRecord>();
  /** Single processes, with the start time the spawner read while it held them. */
  readonly #pids = new Map<number, string>();
  /** Processes found in a group only after its leader exited, with their start times. Reported, never signalled. */
  readonly #discovered = new Map<number, string>();
  /** Targets the ledger would not signal, or could not inspect, because it cannot confirm what they are. */
  readonly #unverified = new Set<number>();
  readonly #send: Signaller;
  readonly #token: (pid: number) => string | null;
  readonly #members: (pgid: number) => number[] | null;
  readonly #interruptGraceMs: number;
  /** SIGKILL everything recorded that is still provably ours. Synchronous: it runs as the process ends. */
  readonly #killRecorded = () => {
    for (const record of this.#groups.values()) {
      if (this.#groupState(record) === "ours") {
        this.#send(-record.leader, "SIGKILL");
      }
    }
    for (const [pid, token] of this.#pids) {
      if (this.#pidState(pid, token) === "ours") {
        this.#send(pid, "SIGKILL");
      }
    }
  };
  readonly #onExit = () => this.#killRecorded();
  // The runner is detached, so a terminal SIGINT or a SIGTERM reaches only this process: it ends without `after`, and
  // not every harness turns the signal into an `exit` event. End the recorded processes, then let the signal finish
  // its work, once per process. With no listener of anyone else's, re-raise it: the default action ends the process.
  // Another listener (the test runner's) may or may not end it, so the ledger does not rely on that: if the process
  // is still running after a grace, it drops the other listeners and re-raises.
  readonly #onSignal = (signal: NodeJS.Signals) => {
    this.#killRecorded();
    this.#detach();
    if (interruptHandled) {
      return;
    }
    // Every ledger's listener runs inside this one emit; the flag lasts until it ends.
    interruptHandled = true;
    process.nextTick(() => {
      interruptHandled = false;
    });
    const foreign = process.listeners(signal).filter((listener) => !ownSignalHandlers.has(listener as never));
    if (foreign.length === 0) {
      // After this emit, so that every ledger has detached: a signal raised while a listener is attached is swallowed.
      process.nextTick(() => process.kill(process.pid, signal));
      return;
    }
    setTimeout(() => {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }, this.#interruptGraceMs).unref();
  };

  constructor(options: ProcessLedgerOptions = {}) {
    this.#send = options.send ?? sendSignal;
    this.#token = options.startToken ?? processStartToken;
    this.#members = options.members ?? groupMembers;
    this.#interruptGraceMs = options.interruptGraceMs ?? INTERRUPT_GRACE_MS;
    process.once("exit", this.#onExit);
    ownSignalHandlers.add(this.#onSignal);
    for (const signal of SIGNALS) {
      process.on(signal, this.#onSignal);
    }
  }

  #detach(): void {
    process.removeListener("exit", this.#onExit);
    ownSignalHandlers.delete(this.#onSignal);
    for (const signal of SIGNALS) {
      process.removeListener(signal, this.#onSignal);
    }
  }

  /**
   * Record a child spawned with `detached: true`: it leads its own process group. The whole group is the ledger's to
   * signal while that child has not exited: until the child is reaped its number cannot be reused. The leader's start
   * time is read here too, and checked again before each signal where it is lifetime-bound. A member that may outlive
   * the leader must be recorded with `trackPid` before the leader exits.
   */
  trackGroup<
    T extends {
      pid?: number | undefined;
      exitCode?: number | null;
      signalCode?: string | null;
      once?: (event: "exit", listener: () => void) => unknown;
    },
  >(child: T): T {
    const { pid } = child;
    if (!isSignalableId(pid)) {
      return child;
    }
    if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) {
      // Reaped already: its number is free to be someone else's.
      return child;
    }
    const leaderToken = this.#token(pid);
    if (leaderToken === null) {
      // Unreadable: nothing to confirm a later signal against. If it is alive, say so rather than ignore it.
      if (this.#send(-pid, 0)) {
        this.#unverified.add(pid);
      }
      return child;
    }
    const record: GroupRecord = { leader: pid, leaderExited: false, leaderToken };
    this.#groups.set(pid, record);
    child.once?.("exit", () => this.#leaderExited(record));
    return child;
  }

  /**
   * The leader was reaped, so the group is no longer provably the ledger's. Whatever else is in it now was not
   * recorded as a member: note it so the assertion reports it, and never signal it. A group inventory or a member
   * identity that cannot be read is not "nobody there": it is reported too.
   */
  #leaderExited(record: GroupRecord): void {
    record.leaderExited = true;
    this.#groups.delete(record.leader);
    if (!this.#send(-record.leader, 0)) {
      return;
    }
    const members = this.#members(record.leader);
    if (members === null) {
      this.#unverified.add(record.leader);
      return;
    }
    for (const member of members) {
      if (member === record.leader || this.#pids.has(member)) {
        continue;
      }
      const token = this.#token(member);
      if (token !== null) {
        this.#discovered.set(member, token);
      } else if (this.#send(member, 0)) {
        this.#unverified.add(member);
      }
    }
  }

  /**
   * Record a single process, such as a grandchild whose pid a fixture reported. `startToken` is its start time as
   * `processStartToken` read it while the spawner held the process; a number read from a file proves nothing alone.
   * Returns whether it was recorded: false when the process is gone or the number now belongs to another process. A
   * token that is not lifetime-bound is recorded, but the process is only ever reported, never signalled.
   */
  trackPid(pid: number, startToken: string): boolean {
    if (!isSignalableId(pid) || this.#token(pid) !== startToken) {
      return false;
    }
    this.#pids.set(pid, startToken);
    return true;
  }

  /** "ours": present and proven the recorded group. "gone": no member left. "unknown": present, not provable. */
  #groupState(record: GroupRecord): "gone" | "ours" | "unknown" {
    if (record.leaderExited || !this.#send(-record.leader, 0)) {
      return "gone";
    }
    if (!isLifetimeBound(record.leaderToken)) {
      // The unreaped child holds the number; a one-second token adds nothing, and does not take it away.
      return "ours";
    }
    return this.#token(record.leader) === record.leaderToken ? "ours" : "unknown";
  }

  #pidState(pid: number, token: string): "gone" | "ours" | "unknown" {
    if (!this.#send(pid, 0)) {
      return "gone";
    }
    return isLifetimeBound(token) && this.#token(pid) === token ? "ours" : "unknown";
  }

  /** True while the group is provably ours. A group present but not provable is set aside and reported. */
  #groupOurs(record: GroupRecord): boolean {
    const state = this.#groupState(record);
    if (state === "unknown") {
      this.#unverified.add(record.leader);
    }
    return state === "ours";
  }

  /** The recorded groups and pids that are provably still alive. */
  alive(): number[] {
    return [
      ...[...this.#groups.values()].filter((r) => this.#groupState(r) === "ours").map((r) => r.leader),
      ...[...this.#pids].filter(([pid, token]) => this.#pidState(pid, token) === "ours").map(([pid]) => pid),
    ];
  }

  /**
   * Processes found in a group after its leader exited that are alive, unrecorded, and either still the same process
   * or of an identity that cannot be read now. A number that now reads as a different process is not one of them.
   */
  #strangers(): number[] {
    return [...this.#discovered]
      .filter(([pid, token]) => {
        if (this.#pids.has(pid) || !this.#send(pid, 0)) {
          return false;
        }
        const now = this.#token(pid);
        return now === null || now === token;
      })
      .map(([pid]) => pid);
  }

  async reapAll(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    const groups = [...this.#groups.values()].filter((record) => this.#groupOurs(record));
    await Promise.all(
      groups.map((record) => killGroup(record.leader, () => this.#groupOurs(record), graceMs, this.#send))
    );
    // A member that outlived its leader is ended by its own recorded identity, one process at a time.
    for (const [pid, token] of this.#pids) {
      const state = this.#pidState(pid, token);
      if (state === "ours") {
        this.#send(pid, "SIGKILL");
      } else if (state === "unknown") {
        this.#unverified.add(pid);
      }
    }
    await waitUntil(() => this.alive().length === 0, WAIT_LIMIT_MS);
    // An unrecorded process found after a leader exited may be a helper still winding down: let it, but never signal it.
    await waitUntil(() => this.#strangers().length === 0, STRANGER_WAIT_MS);
    // What is confirmed gone is forgotten, so a later reap cannot meet a reused number.
    for (const record of [...this.#groups.values()]) {
      if (this.#groupState(record) === "gone") {
        this.#groups.delete(record.leader);
      }
    }
    for (const [pid, token] of [...this.#pids]) {
      if (this.#pidState(pid, token) === "gone") {
        this.#pids.delete(pid);
      }
    }
  }

  /** Reap, then fail loudly if anything recorded is still alive, could not be confirmed, or was found unrecorded. */
  async reapAndAssertNoneAlive(): Promise<void> {
    await this.reapAll();
    const left = [...this.alive(), ...this.#unverified, ...this.#strangers()];
    if (left.length > 0) {
      throw new Error(`test left processes running or unverifiable: ${[...new Set(left)].join(", ")}`);
    }
    this.#detach();
  }
}
