// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export const PAIRWISE_START_CANCELLED_MESSAGE = "pairwise identity: start cancelled by shutdown";
export const PAIRWISE_START_FAILED_MESSAGE = "pairwise identity: start failed; what it had opened is closed";
export const PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE =
  "pairwise identity: start failed; some of what it had opened could not be closed";
export const PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE =
  "pairwise identity: start did not finish; some clean-up ran out of time and is still running";

/**
 * The clean-up promise of each failed start, keyed by the error the start rejects with. A WeakMap, not a property:
 * object identity survives `Object.freeze`, a property cannot be added to a frozen error, and the entry goes with the
 * error.
 */
const startCleanups = new WeakMap<object, Promise<void>>();

/** What a start rejects with when the value thrown was not an object, which cannot be keyed: the original is `cause`. */
export class StartupFailed extends Error {
  constructor(cause: unknown) {
    super("the server failed to start", { cause });
    this.name = "StartupFailed";
  }
}

/**
 * Records a start's clean-up under its error without ever dropping what an earlier start left there. One error object
 * can be thrown by two attempts (a cached dependency failure, a shared frozen error); the later attempt may hold
 * nothing while the earlier one still has a release running, so the entry becomes a promise that settles only when both
 * have settled. A rejection from either is kept (the promises are built never to reject, so this is a guard).
 */
function recordStartCleanup(error: object, cleanup: Promise<void>): void {
  const earlier = startCleanups.get(error);
  if (!earlier) {
    startCleanups.set(error, cleanup);
    return;
  }
  const both = Promise.allSettled([earlier, cleanup]).then((results) => {
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  });
  both.catch(() => undefined); // a waiter that never asks must not turn a kept rejection into an unhandled one
  startCleanups.set(error, both);
}

function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * The promise that settles, and never rejects, when everything the failed start had begun to stop has finished
 * stopping, or undefined when the error did not come out of a start that ran under the owner. A host that reopens or
 * closes storage after a failed start waits for it first: a clean-up that ran out of time is still running until this
 * settles. Never throws.
 */
export function startCleanupOf(error: unknown): Promise<void> | undefined {
  return isObject(error) ? startCleanups.get(error) : undefined;
}

/**
 * Waits for a failed start's clean-up for at most `limitMs`. True when it finished, or when the error did not come
 * out of a start under the owner and so owes nothing; false when it is still running or when this cannot tell, so the
 * caller leaves storage as it is.
 */
export async function awaitStartCleanup(error: unknown, limitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cleanup = startCleanupOf(error);
    if (!cleanup) {
      return true;
    }
    return await Promise.race([
      cleanup.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), limitMs);
        timer.unref();
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

type ListenerName = "as" | "rs";

interface StartOwnerDeps {
  /**
   * How long one cleanup may take before the receipt calls it incomplete and the start's own error is rethrown
   * anyway. Without a limit one stuck close would hide the failure that stopped the start.
   */
  cleanupDeadlineMs?: number;
  /**
   * Stops and waits for background work the start began (the pairwise backfill retry), so that a start that failed
   * does not reject while that work is still writing. It rejects when the work outlasts its own deadline; that, like
   * outlasting the owner's deadline, is reported as a timeout: the work is still running.
   */
  drain?: () => Promise<void>;
  /**
   * Settles, and never rejects, when all background work the start had begun has finished. The failed start's error
   * carries a promise built from it, so a host can wait for work that outlasted the deadlines.
   */
  settled?: () => Promise<void>;
  logger: { warn?: (record: unknown, message: string) => void };
  signal: AbortSignal;
}

const DEFAULT_CLEANUP_DEADLINE_MS = 10_000;

/** A cleanup that did not finish within its deadline. */
class CleanupTimedOutError extends Error {
  constructor() {
    super("cleanup did not finish in time");
    this.name = "CleanupTimedOutError";
  }
}

function withDeadline(work: Promise<void>, deadlineMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CleanupTimedOutError()), deadlineMs);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/** Thrown by `checkpoint` when shutdown has begun; `run` turns it into a cleanup and a rejected start. */
class StartCancelledError extends Error {
  readonly phase: string;
  constructor(phase: string) {
    super(`${PAIRWISE_START_CANCELLED_MESSAGE} (${phase})`);
    this.name = "StartCancelledError";
    this.phase = phase;
  }
}

export interface StartOwner {
  /** Stops the start at this point if shutdown has begun. An early exit only; `run` checks again before it returns. */
  checkpoint: (phase: string) => void;
  /**
   * Binds a listener and records it for clean-up in the same step, with nothing awaited in between, so a listener that
   * exists is always owned. A bind that rejects owns nothing and is cleaned up like any other failure.
   */
  openListener: (name: ListenerName, listen: () => Promise<Server>) => Promise<Server>;
  /** Records something else the start has opened (the scheduler, an owned service), by name, and how to close it. */
  own: (name: string, release: () => void | Promise<void>) => void;
  /**
   * Runs the whole start. Whatever happens in it, a rejection (including a shutdown noticed by `checkpoint` or by the
   * final check right before the result is returned) closes everything owned, in isolation, writes one receipt and
   * rethrows. A start that resolves was not shut down at its last instant. Any await added to the start is covered
   * because the guarantee is here, not at the await.
   */
  run: <T>(start: () => Promise<T>) => Promise<T>;
}

/** Rejects with the close error; a listener that was already closed counts as closed. */
function closeStartedListener(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error?: Error) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (error && code !== "ERR_SERVER_NOT_RUNNING") {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections?.();
  });
}

// What the receipt may say about a failed close. A close error's code or class is data from the failing component, so
// only values on these lists are written; anything else is "unknown". Never the message.
const KNOWN_CLOSE_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EBADF",
  "EBUSY",
  "ECONNRESET",
  "EINVAL",
  "EIO",
  "ENOTCONN",
  "EPERM",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_INVALID_STATE",
  "ERR_STREAM_DESTROYED",
]);
const KNOWN_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

/**
 * Never throws: the error is whatever a failed cleanup rejected with, so reading it (a getter, a proxy) can itself
 * throw, and that must not escape the clean-up that is reporting it.
 */
function describeCloseFailure(error: unknown): string {
  try {
    if (error instanceof CleanupTimedOutError) {
      return "timeout";
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && KNOWN_CLOSE_CODES.has(code)) {
      return code;
    }
    const name = (error as { name?: unknown } | null)?.name;
    return typeof name === "string" && KNOWN_ERROR_CLASSES.has(name) ? name : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The phase a shutdown stopped the start at, or undefined when the rejection is not one of ours. Never throws: the
 * rejection is whatever the start threw, and even asking its prototype (a Proxy) can throw.
 */
function cancelledPhase(error: unknown): string | undefined {
  try {
    return error instanceof StartCancelledError && typeof error.phase === "string" ? error.phase : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One start-up owner. Every resource a start opens is registered with it as it opens, and one clean-up path closes
 * them all, whether the start was cancelled by shutdown, failed, or finished just as shutdown began. Each close is
 * isolated from the others, so one that throws, synchronously or not, skips neither the rest nor the receipt.
 */
export function createStartOwner(deps: StartOwnerDeps): StartOwner {
  const listeners: Array<{ name: ListenerName; port: number; server: Server }> = [];
  const releases: Array<{ name: string; release: () => void | Promise<void> }> = [];
  let lastPhase = "start";

  async function closeEverything(phase: string, message: string): Promise<{ cleanup: Promise<void> }> {
    const deadlineMs = deps.cleanupDeadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS;
    // `work` is the clean-up itself and settles whenever it does; `outcome` is what the receipt waits for, which gives up
    // at the deadline. A clean-up that gave up is still running, so the promise handed to the host follows `work`.
    const begin = (name: string, port: number | undefined, cleanup: () => void | Promise<void>) => {
      const work = Promise.resolve().then(cleanup);
      return { name, outcome: withDeadline(work, deadlineMs), port, work };
    };
    const drain = deps.drain;
    const targets = [
      ...releases.map(({ name, release }) => begin(name, undefined, release)),
      ...listeners.map(({ name, port, server }) => begin(name, port, () => closeStartedListener(server))),
      // The drain rejects only when the work outlasted its own deadline, which is the same thing as running out of time here.
      ...(drain
        ? [
            begin("pairwise work", undefined, () =>
              drain().catch(() => {
                throw new CleanupTimedOutError();
              })
            ),
          ]
        : []),
    ];
    const cleanup = Promise.allSettled([
      ...targets.map((target) => target.work),
      Promise.resolve().then(() => deps.settled?.()),
    ]).then(() => undefined);
    const outcomes = await Promise.allSettled(targets.map((target) => target.outcome));
    const closed: Partial<Record<ListenerName, number>> = {};
    const released: string[] = [];
    const failed: Array<{ code: string; what: string }> = [];
    targets.forEach((target, index) => {
      const outcome = outcomes[index];
      if (outcome?.status === "rejected") {
        failed.push({ code: describeCloseFailure(outcome.reason), what: target.name });
      } else if (target.port === undefined) {
        released.push(target.name);
      } else {
        closed[target.name as ListenerName] = target.port;
      }
    });
    // The receipt is a diagnostic. A logger that throws must never replace the failure the start is rejecting with.
    try {
      const stillRunning = failed.filter((entry) => entry.code === "timeout").map((entry) => entry.what);
      deps.logger.warn?.(
        { closed, failed, phase, released, stillRunning },
        stillRunning.length > 0
          ? PAIRWISE_START_CLEANUP_STILL_RUNNING_MESSAGE
          : failed.length > 0 && message === PAIRWISE_START_FAILED_MESSAGE
            ? PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE
            : message
      );
    } catch {
      // see above
    }
    return { cleanup };
  }

  function checkpoint(phase: string): void {
    lastPhase = phase;
    if (deps.signal.aborted) {
      throw new StartCancelledError(phase);
    }
  }

  return {
    checkpoint,
    openListener: async (name, listen) => {
      const server = await listen();
      listeners.push({ name, port: (server.address() as AddressInfo).port, server });
      return server;
    },
    own: (name, release) => {
      releases.push({ name, release });
    },
    run: async (start) => {
      try {
        const result = await start();
        checkpoint("start complete");
        return result;
      } catch (error) {
        const stoppedAt = cancelledPhase(error);
        // Whatever the clean-up does, the start rejects with its own error, carrying the promise for what is left.
        let cleanup: Promise<void> = Promise.resolve().then(() => deps.settled?.()).then(() => undefined, () => undefined);
        try {
          cleanup = (
            await closeEverything(
              stoppedAt ?? lastPhase,
              stoppedAt !== undefined || deps.signal.aborted ? PAIRWISE_START_CANCELLED_MESSAGE : PAIRWISE_START_FAILED_MESSAGE
            )
          ).cleanup;
        } catch {
          // Clean-up is best effort and reports itself.
        }
        // A thrown string, number or null cannot be keyed, so it is wrapped once; every other value is rethrown as it is.
        const rejection = isObject(error) ? error : new StartupFailed(error);
        recordStartCleanup(rejection, cleanup);
        throw rejection;
      }
    },
  };
}
