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
 */

const DEFAULT_GRACE_MS = 200;
const WAIT_STEP_MS = 20;
const WAIT_LIMIT_MS = 5000;

function sendSignal(target: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    // ESRCH: nothing left. EPERM: it exists, and is not ours to end.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True while any process of the group led by `pid` exists. */
export function groupAlive(pid: number): boolean {
  return sendSignal(-pid, 0);
}

export function pidAlive(pid: number): boolean {
  return sendSignal(pid, 0);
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

/** End a whole process group: SIGTERM, a short grace, then SIGKILL to the negative pid. */
export async function killGroup(pid: number, graceMs = DEFAULT_GRACE_MS): Promise<void> {
  sendSignal(-pid, "SIGTERM");
  if (!(await waitUntil(() => !groupAlive(pid), graceMs))) {
    sendSignal(-pid, "SIGKILL");
  }
  await waitUntil(() => !groupAlive(pid), WAIT_LIMIT_MS);
}

export class ProcessLedger {
  readonly #groups = new Set<number>();
  readonly #pids = new Set<number>();
  readonly #onExit = () => {
    for (const pid of this.#groups) {
      sendSignal(-pid, "SIGKILL");
    }
    for (const pid of this.#pids) {
      sendSignal(pid, "SIGKILL");
    }
  };

  constructor() {
    process.once("exit", this.#onExit);
  }

  /** Record a child spawned with `detached: true`: it leads its own process group. */
  trackGroup<T extends { pid?: number | undefined }>(child: T): T {
    if (child.pid) {
      this.#groups.add(child.pid);
    }
    return child;
  }

  /** Record a single process, such as a grandchild whose pid a fixture reported. */
  trackPid(pid: number): void {
    if (Number.isInteger(pid) && pid > 0) {
      this.#pids.add(pid);
    }
  }

  /** The recorded groups and pids that still have a live process. */
  alive(): number[] {
    return [
      ...[...this.#groups].filter((pid) => groupAlive(pid)),
      ...[...this.#pids].filter((pid) => pidAlive(pid)),
    ];
  }

  async reapAll(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    await Promise.all([...this.#groups].map((pid) => killGroup(pid, graceMs)));
    for (const pid of this.#pids) {
      if (pidAlive(pid)) {
        sendSignal(pid, "SIGKILL");
      }
    }
    await waitUntil(() => this.alive().length === 0, WAIT_LIMIT_MS);
  }

  /** Reap, then fail loudly if anything recorded is still alive. */
  async reapAndAssertNoneAlive(): Promise<void> {
    await this.reapAll();
    const left = this.alive();
    if (left.length > 0) {
      throw new Error(`test left processes running: ${left.join(", ")}`);
    }
    process.removeListener("exit", this.#onExit);
  }
}
