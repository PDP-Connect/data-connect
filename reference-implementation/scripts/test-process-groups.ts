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
 * number. It records each process's start time when it is recorded, signals a
 * target only while that start time still matches, and signals nothing, and
 * reports the target, when it cannot tell.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DEFAULT_GRACE_MS = 200;
const WAIT_STEP_MS = 20;
const WAIT_LIMIT_MS = 5000;
/** `ps` reports the start time to the second. */
const START_TOLERANCE_MS = 2000;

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

/** The process's start time as `ps` prints it, or null when it is gone or cannot be read. */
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

/** The start time in milliseconds, from `ps`, or null. Used only to rule out a process older than the one expected. */
function psStartMs(pid: number): number | null {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  if (ps.status !== 0 || ps.stdout.trim() === "") {
    return null;
  }
  const parsed = Date.parse(ps.stdout.trim());
  return Number.isNaN(parsed) ? null : parsed;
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

/** End a whole process group: SIGTERM, a short grace, then SIGKILL to the negative pid. The caller vouches for the id. */
export async function killGroup(pid: number, graceMs = DEFAULT_GRACE_MS, send: Signaller = sendSignal): Promise<void> {
  if (!isSignalableId(pid)) {
    throw new Error(`refusing to signal process group ${String(pid)}`);
  }
  send(-pid, "SIGTERM");
  if (!(await waitUntil(() => !send(-pid, 0), graceMs))) {
    send(-pid, "SIGKILL");
  }
  await waitUntil(() => !send(-pid, 0), WAIT_LIMIT_MS);
}

export interface ProcessLedgerOptions {
  /** Replaces `process.kill`, so a test can stand in a process that cannot be ended. */
  send?: Signaller;
  /** Replaces the start-time lookup, so a test can stand in the OS reusing a number. */
  startToken?: (pid: number) => string | null;
}

export interface TrackPidOptions {
  /** Ignore a process that started before this time (ms since the epoch): it cannot be the one the caller started. */
  notStartedBefore?: number;
}

export class ProcessLedger {
  /** Group leader pid to the leader's start token. A group is recorded only while its leader child has not exited. */
  readonly #groups = new Map<number, string>();
  readonly #pids = new Map<number, string>();
  /** Targets the ledger would not signal because it could not confirm they are the recorded process. */
  readonly #unverified = new Set<number>();
  readonly #send: Signaller;
  readonly #token: (pid: number) => string | null;
  readonly #onExit = () => {
    for (const [pid, token] of this.#groups) {
      if (this.#token(pid) === token) {
        this.#send(-pid, "SIGKILL");
      }
    }
    for (const [pid, token] of this.#pids) {
      if (this.#token(pid) === token) {
        this.#send(pid, "SIGKILL");
      }
    }
  };

  constructor(options: ProcessLedgerOptions = {}) {
    this.#send = options.send ?? sendSignal;
    this.#token = options.startToken ?? processStartToken;
    process.once("exit", this.#onExit);
  }

  /**
   * Record a child spawned with `detached: true`: it leads its own process group. The record ends with the child's
   * `exit` event: from then on its number may belong to someone else, so a member that outlives the leader is recorded
   * with `trackPid`.
   */
  trackGroup<T extends { pid?: number | undefined; once?: (event: "exit", listener: () => void) => unknown }>(
    child: T
  ): T {
    const pid = child.pid;
    if (!isSignalableId(pid)) {
      return child;
    }
    const token = this.#token(pid);
    if (token === null) {
      // Already gone, or unreadable: there is nothing to confirm a later signal against.
      return child;
    }
    this.#groups.set(pid, token);
    child.once?.("exit", () => {
      this.#groups.delete(pid);
    });
    return child;
  }

  /** Record a single process, such as a grandchild whose pid a fixture reported. Returns whether it was recorded. */
  trackPid(pid: number, options: TrackPidOptions = {}): boolean {
    if (!isSignalableId(pid)) {
      return false;
    }
    const token = this.#token(pid);
    if (token === null) {
      return false;
    }
    if (options.notStartedBefore !== undefined) {
      const started = psStartMs(pid);
      if (started === null || started < options.notStartedBefore - START_TOLERANCE_MS) {
        return false;
      }
    }
    this.#pids.set(pid, token);
    return true;
  }

  /** The recorded groups and pids that still have a live process. */
  alive(): number[] {
    return [
      ...[...this.#groups.keys()].filter((pid) => this.#send(-pid, 0)),
      ...[...this.#pids.keys()].filter((pid) => this.#send(pid, 0)),
    ];
  }

  async reapAll(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    const groups = [...this.#groups].filter(([pid, token]) => this.#confirmed(pid, token, true));
    await Promise.all(groups.map(([pid]) => killGroup(pid, graceMs, this.#send)));
    for (const [pid, token] of this.#pids) {
      if (this.#send(pid, 0) && this.#confirmed(pid, token)) {
        this.#send(pid, "SIGKILL");
      }
    }
    await waitUntil(() => this.alive().length === 0, WAIT_LIMIT_MS);
    // What is confirmed gone is forgotten, so a later reap cannot meet a reused number.
    for (const pid of [...this.#groups.keys()]) {
      if (!this.#send(-pid, 0)) {
        this.#groups.delete(pid);
      }
    }
    for (const pid of [...this.#pids.keys()]) {
      if (!this.#send(pid, 0)) {
        this.#pids.delete(pid);
      }
    }
  }

  /** True when `pid` is still the process recorded; otherwise it is set aside and reported, never signalled. */
  #confirmed(pid: number, token: string, group = false): boolean {
    const now = this.#token(pid);
    if (now === token) {
      return true;
    }
    // Gone entirely is not doubt: there is nothing left to signal.
    const present = group ? this.#send(-pid, 0) : this.#send(pid, 0);
    if (now === null && !present) {
      return false;
    }
    this.#unverified.add(pid);
    return false;
  }

  /** Reap, then fail loudly if anything recorded is still alive or could not be confirmed. */
  async reapAndAssertNoneAlive(): Promise<void> {
    await this.reapAll();
    const left = [...this.alive(), ...this.#unverified];
    if (left.length > 0) {
      throw new Error(`test left processes running or unverifiable: ${[...new Set(left)].join(", ")}`);
    }
    process.removeListener("exit", this.#onExit);
  }
}
