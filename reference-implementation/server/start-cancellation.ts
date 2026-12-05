// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export const PAIRWISE_START_CANCELLED_MESSAGE = "pairwise identity: start cancelled by shutdown";
export const PAIRWISE_START_FAILED_MESSAGE = "pairwise identity: start failed; what it had opened is closed";
export const PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE =
  "pairwise identity: start failed; some of what it had opened could not be closed";

type ListenerName = "as" | "rs";

interface StartOwnerDeps {
  /**
   * How long one cleanup may take before the receipt calls it incomplete and the start's own error is rethrown
   * anyway. Without a limit one stuck close would hide the failure that stopped the start.
   */
  cleanupDeadlineMs?: number;
  /**
   * Stops and waits for background work the start began (the pairwise backfill retry), so that a start that failed
   * does not reject while that work is still writing. Rejecting, or outlasting the deadline, is reported as incomplete.
   */
  drain?: () => Promise<void>;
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

  async function closeEverything(phase: string, message: string): Promise<void> {
    const deadlineMs = deps.cleanupDeadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS;
    const isolated = (cleanup: () => void | Promise<void>) => withDeadline(Promise.resolve().then(cleanup), deadlineMs);
    const drain = deps.drain;
    const targets = [
      ...releases.map(({ name, release }) => ({ name, outcome: isolated(release), port: undefined as number | undefined })),
      ...listeners.map(({ name, port, server }) => ({ name, outcome: isolated(() => closeStartedListener(server)), port })),
      ...(drain ? [{ name: "pairwise work", outcome: isolated(drain), port: undefined as number | undefined }] : []),
    ];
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
      deps.logger.warn?.(
        { closed, failed, phase, released },
        failed.length > 0 && message === PAIRWISE_START_FAILED_MESSAGE ? PAIRWISE_START_FAILED_INCOMPLETE_MESSAGE : message
      );
    } catch {
      // see above
    }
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
        try {
          await closeEverything(
            stoppedAt ?? lastPhase,
            stoppedAt !== undefined || deps.signal.aborted ? PAIRWISE_START_CANCELLED_MESSAGE : PAIRWISE_START_FAILED_MESSAGE
          );
        } catch {
          // Clean-up is best effort and reports itself; whatever it hit, the start rejects with its own error.
        }
        throw error;
      }
    },
  };
}
