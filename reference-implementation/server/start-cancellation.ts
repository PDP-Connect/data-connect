// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export const PAIRWISE_START_CANCELLED_MESSAGE = "pairwise identity: start cancelled by shutdown";
export const PAIRWISE_START_FAILED_MESSAGE = "pairwise identity: start failed; what it had opened is closed";

type ListenerName = "as" | "rs";

interface StartOwnerDeps {
  logger: { warn?: (record: unknown, message: string) => void };
  signal: AbortSignal;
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
  /** Records something else the start has opened (the scheduler, an owned service) and how to close it. */
  own: (release: () => void | Promise<void>) => void;
  /**
   * Runs the whole start. Whatever happens in it, a rejection (including a shutdown noticed by `checkpoint` or by the
   * final check right before the result is returned) closes everything owned, in isolation, writes one receipt and
   * rethrows. A start that resolves was not shut down at its last instant. Any await added to the start is covered
   * because the guarantee is here, not at the await.
   */
  run: <T>(start: () => Promise<T>) => Promise<T>;
}

function closeStartedListener(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/**
 * One start-up owner. Every resource a start opens is registered with it as it opens, and one clean-up path closes
 * them all, whether the start was cancelled by shutdown, failed, or finished just as shutdown began. Each close is
 * isolated from the others, so one that throws, synchronously or not, skips neither the rest nor the receipt.
 */
export function createStartOwner(deps: StartOwnerDeps): StartOwner {
  const listeners: Array<{ name: ListenerName; port: number; server: Server }> = [];
  const releases: Array<() => void | Promise<void>> = [];
  let lastPhase = "start";

  async function closeEverything(phase: string, message: string): Promise<void> {
    const isolated = (cleanup: () => void | Promise<void>) => Promise.resolve().then(cleanup);
    await Promise.allSettled([
      ...releases.map((release) => isolated(release)),
      ...listeners.map(({ server }) => isolated(() => closeStartedListener(server))),
    ]);
    const closed: Partial<Record<ListenerName, number>> = {};
    for (const { name, port } of listeners) {
      closed[name] = port;
    }
    deps.logger.warn?.({ closed, phase }, message);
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
    own: (release) => {
      releases.push(release);
    },
    run: async (start) => {
      try {
        const result = await start();
        checkpoint("start complete");
        return result;
      } catch (error) {
        const cancelled = error instanceof StartCancelledError || deps.signal.aborted;
        await closeEverything(
          error instanceof StartCancelledError ? error.phase : lastPhase,
          cancelled ? PAIRWISE_START_CANCELLED_MESSAGE : PAIRWISE_START_FAILED_MESSAGE
        );
        throw error;
      }
    },
  };
}
