// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { setImmediate as yieldImmediate } from "node:timers/promises";
import { appReadSignal } from "./app-read-scope.ts";

/**
 * Long reads of records, in short turns.
 *
 * A read of a whole stream works for one turn, lets other requests in (sign-in, pages, saves), and goes on. All such
 * reads share one queue, so that other requests get in between any two turns, however many reads there are.
 */
const READ_TURN_MS = 20;

let turnMs = READ_TURN_MS;
let queue: Promise<void> = Promise.resolve();

/** Test seam: a turn of 0 ms ends after each row. Pass null to undo. */
export function __setReadTurnMsForTest(ms: number | null): void {
  turnMs = ms ?? READ_TURN_MS;
}

export interface ReadTurn {
  isOver(): boolean;
  /** Lets other requests in. Throws when the caller of this read has gone. */
  next(): Promise<void>;
}

export function startReadTurn(): ReadTurn {
  let endsAt = performance.now() + turnMs;
  return {
    isOver: () => performance.now() >= endsAt,
    async next() {
      queue = queue.then(() => yieldImmediate());
      await queue;
      appReadSignal()?.throwIfAborted();
      endsAt = performance.now() + turnMs;
    },
  };
}

/**
 * Visits every row that `open` reads. SQLite refuses each write on a connection while a statement on it is open, so a
 * turn ends by closing the statement, and the next one opens a new statement at the last row. `open(last)` gives the
 * rows from `last` on, that row included if it is still there, in the order of a unique key; `open(null)` gives all.
 */
export async function visitInTurns<Row, Key>(
  open: (last: Key | null) => Iterable<Row>,
  keyOf: (row: Row) => Key,
  visit: (row: Row) => void
): Promise<void> {
  const turn = startReadTurn();
  let last: Key | null = null;
  for (;;) {
    let ended = true;
    for (const row of open(last)) {
      const key = keyOf(row);
      if (key === last) continue;
      visit(row);
      last = key;
      if (turn.isOver()) {
        ended = false;
        break;
      }
    }
    if (ended) return;
    await turn.next();
  }
}
