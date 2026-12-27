// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One sending run per source.
 *
 * Row leases keep two runs from sending the same row, but not from sending
 * different rows of one source side by side, and a lease ends by the clock. This
 * lock has no time limit: it is an exclusive SQLite lock on a file of its own,
 * and the operating system drops it when its holder exits, however it exits. So
 * a run may last longer than its timer, and a killed run leaves nothing behind.
 *
 * The file stays on disk. It is the thing the lock is on: if it were removed, two
 * runs could lock two different files.
 */

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface CollectorRunLock {
  release: () => void;
}

/** SQLITE_BUSY, possibly with extended bits above the low byte. */
const SQLITE_BUSY = 5;

function isSqliteBusy(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "errcode" in error && Number(error.errcode) % 256 === SQLITE_BUSY
  );
}

/** Next to the queue file, one per source: a queue file can hold several sources, and each has its own timer. */
export function collectorRunLockPath(queuePath: string, sourceInstanceId: string): string {
  const source = createHash("sha256").update(sourceInstanceId).digest("hex").slice(0, 16);
  return `${queuePath}.${source}.run-lock`;
}

/** Takes the lock, or returns null at once when another run of this source holds it. */
export function acquireCollectorRunLock(queuePath: string, sourceInstanceId: string): CollectorRunLock | null {
  // A queue in memory belongs to one run only.
  if (queuePath === ":memory:") {
    return { release: () => undefined };
  }
  const path = collectorRunLockPath(queuePath, sourceInstanceId);
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(path, { timeout: 0 });
    database.exec("PRAGMA locking_mode = EXCLUSIVE");
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database?.close();
    if (isSqliteBusy(error)) {
      return null;
    }
    throw new Error(
      `This source cannot start: its lock file ${path} cannot be used. Make the file and its folder writable for the ` +
        "user that runs the collector, or remove the file while no run is at work.",
      { cause: error }
    );
  }
  const held = database;
  return { release: () => held.close() };
}
