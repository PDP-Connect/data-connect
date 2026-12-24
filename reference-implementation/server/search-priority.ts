// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Searches come before index rebuilds, and rebuilds run one at a time.
 *
 * State is per process: a rebuild in another process is not seen here.
 */

import { setImmediate as yieldImmediate } from "node:timers/promises";

/** The longest one page of a rebuild waits for searches, so steady searching slows a rebuild but cannot stop it. */
const SEARCH_WAIT_LIMIT_MS = 2000;
let searchWaitLimitMs = SEARCH_WAIT_LIMIT_MS;

/** Test only: a short bound; null restores the real one. */
export function __setSearchWaitLimitForTest(limitMs: number | null): void {
  searchWaitLimitMs = limitMs ?? SEARCH_WAIT_LIMIT_MS;
}

let runningSearches = 0;
let searchesDone: { promise: Promise<void>; resolve: () => void } | null = null;

function openGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Counts one running search. Call the returned function exactly once, in a `finally`. */
export function searchStarted(): () => void {
  runningSearches += 1;
  searchesDone ??= openGate();
  return () => {
    runningSearches -= 1;
    if (runningSearches === 0) {
      searchesDone?.resolve();
      searchesDone = null;
    }
  };
}

/** Settles when `event` does, on abort, or after `limitMs`, whichever is first. Never rejects. */
function waitFor(event: Promise<unknown>, signal: AbortSignal | null | undefined, limitMs?: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = limitMs === undefined ? undefined : setTimeout(done, limitMs);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
    event.then(done, done);
  });
}

/**
 * Between two pages of index work: let the event loop run, then wait until no
 * search runs. The caller holds no lock or transaction here and checks its own
 * abort signal before the next page.
 */
export async function giveWayToSearches(signal?: AbortSignal | null): Promise<void> {
  await yieldImmediate();
  if (searchesDone) await waitFor(searchesDone.promise, signal, searchWaitLimitMs);
}

interface RebuildTurn {
  key: string;
  over: { promise: Promise<void>; resolve: () => void };
  rebuilds: number;
}
let currentTurn: RebuildTurn | null = null;
let lastTurnOver: Promise<unknown> = Promise.resolve();

/** Waits for every turn queued before it. An abort while waiting throws and leaves the queue intact. */
async function takeTurn(key: string, signal: AbortSignal | null | undefined): Promise<RebuildTurn> {
  const turn = { key, over: openGate(), rebuilds: 1 };
  const previousOver = lastTurnOver;
  lastTurnOver = previousOver.then(() => turn.over.promise);
  await waitFor(previousOver, signal);
  if (signal?.aborted) turn.over.resolve();
  signal?.throwIfAborted();
  currentTurn = turn;
  return turn;
}

/**
 * Runs `rebuild` when no rebuild with another key runs. One with the same key
 * joins the running turn: it replaces the older one, whose own fence stops it,
 * so it must not wait for that one.
 */
export async function runRebuildInTurn<T>(
  key: string,
  signal: AbortSignal | null | undefined,
  rebuild: () => Promise<T>
): Promise<T> {
  let turn = currentTurn;
  if (turn?.key === key) turn.rebuilds += 1;
  else turn = await takeTurn(key, signal);
  try {
    return await rebuild();
  } finally {
    turn.rebuilds -= 1;
    if (turn.rebuilds === 0) {
      currentTurn = null;
      turn.over.resolve();
    }
  }
}
