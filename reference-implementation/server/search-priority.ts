// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Searches come before index rebuilds, and rebuilds take turns page by page.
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

/** What a rebuild gets to ask for its turns. */
export interface PageTurns {
  /**
   * Call before each page, holding no lock, transaction or writer slot. Ends
   * this rebuild's page, if it has one, and waits for its next turn and then
   * for running searches. An abort while waiting throws.
   */
  next: () => Promise<void>;
  /**
   * Ends this rebuild's page, so others have their turns meanwhile, and waits
   * `waitMs`. Call `next` before the next page. An abort while waiting throws.
   */
  pause: (waitMs: number) => Promise<void>;
}

interface Rebuild {
  stream: string;
  target: string;
  over: { promise: Promise<void>; resolve: () => void };
}

/**
 * One order of pages: at most one stream has its page at a time, first come
 * first served, so a short rebuild finishes beside a long one.
 *
 * A rebuild may join the page of an older rebuild of its own stream. It replaces
 * that one, whose own fence stops it at its next write, so it must not wait for
 * a page of it that never ends. The older one never joins the newer one: two
 * that overlap would otherwise keep the turn between them.
 */
export class PageOrder {
  /** Oldest first. */
  readonly #rebuilds: Rebuild[] = [];
  readonly #onPage = new Set<Rebuild>();
  #waiting: { rebuild: Rebuild; start: () => void }[] = [];

  /**
   * Runs `work` for one stream. With an equal rebuild (same stream, same
   * `target`) under way it first waits for that one to end, so `work` must begin
   * with the check whether the rebuild is still needed.
   */
  async run<T>(
    { stream, target }: { stream: string; target: string },
    signal: AbortSignal | null | undefined,
    work: (pages: PageTurns) => Promise<T>
  ): Promise<T> {
    const equal = () => this.#rebuilds.find((other) => other.stream === stream && other.target === target);
    for (let other = equal(); other; other = equal()) {
      // biome-ignore lint/performance/noAwaitInLoops: another equal rebuild can start first when one ends.
      await waitFor(other.over.promise, signal);
      signal?.throwIfAborted();
    }
    const rebuild: Rebuild = { stream, target, over: openGate() };
    this.#rebuilds.push(rebuild);
    try {
      return await work({
        next: () => this.#nextPage(rebuild, signal),
        pause: async (waitMs) => {
          this.#endPage(rebuild);
          await waitFor(new Promise(() => undefined), signal, waitMs);
          signal?.throwIfAborted();
        },
      });
    } finally {
      this.#endPage(rebuild);
      this.#rebuilds.splice(this.#rebuilds.indexOf(rebuild), 1);
      rebuild.over.resolve();
    }
  }

  async #nextPage(rebuild: Rebuild, signal: AbortSignal | null | undefined): Promise<void> {
    this.#endPage(rebuild);
    if (this.#mayStart(rebuild)) {
      this.#onPage.add(rebuild);
    } else {
      const turn = openGate();
      const waiter = { rebuild, start: turn.resolve };
      this.#waiting.push(waiter);
      await waitFor(turn.promise, signal);
      this.#waiting = this.#waiting.filter((other) => other !== waiter);
      // Aborted just after its turn came: `run` ends the page.
      signal?.throwIfAborted();
    }
    // Searches are waited for with the turn in hand: whoever comes next would have to wait for them too.
    await yieldImmediate();
    if (searchesDone) await waitFor(searchesDone.promise, signal, searchWaitLimitMs);
    signal?.throwIfAborted();
  }

  #mayStart(rebuild: Rebuild): boolean {
    const age = this.#rebuilds.indexOf(rebuild);
    return [...this.#onPage].every(
      (other) => other.stream === rebuild.stream && this.#rebuilds.indexOf(other) < age
    );
  }

  #endPage(rebuild: Rebuild): void {
    if (!this.#onPage.delete(rebuild)) return;
    this.#waiting = this.#waiting.filter((waiter) => {
      if (!this.#mayStart(waiter.rebuild)) return true;
      this.#onPage.add(waiter.rebuild);
      waiter.start();
      return false;
    });
  }
}

/**
 * Two orders, because their pages differ in size: a page of words takes
 * milliseconds, a page of meanings runs the model over up to 500 texts. In one
 * order each page of words would wait for a page of meanings.
 */
export const wordPages = new PageOrder();
export const meaningPages = new PageOrder();

/** The first wait before a refused page is tried again at the same size; it doubles up to the longest one. */
const PAGE_RETRY_WAIT_MS = 1000;
const PAGE_RETRY_LONGEST_WAIT_MS = 30_000;
/** With the waits above: three minutes of pauses, and up to one statement limit per try, before the pass gives up. */
const PAGE_RETRIES = 10;
let pageRetryWaitMs = PAGE_RETRY_WAIT_MS;

/** Test only: another first wait; null restores the real one. */
export function __setLexicalPageRetryWaitForTest(waitMs: number | null): void {
  pageRetryWaitMs = waitMs ?? PAGE_RETRY_WAIT_MS;
}

/**
 * A page was refused and a smaller one is no answer: the disk is busy with a single record, or another writer is
 * at work (`passingRefusal`). Wait, holding nothing, take the next turn and say to try again; after `PAGE_RETRIES`
 * say to give up, and the pass fails as before.
 */
export async function waitToRetryPage(pages: PageTurns, failures: number): Promise<boolean> {
  if (failures > PAGE_RETRIES) {
    return false;
  }
  await pages.pause(Math.min(pageRetryWaitMs * 2 ** (failures - 1), PAGE_RETRY_LONGEST_WAIT_MS));
  await pages.next();
  return true;
}
