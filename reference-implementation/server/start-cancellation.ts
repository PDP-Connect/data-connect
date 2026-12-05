// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Server } from "node:http";

export const PAIRWISE_START_CANCELLED_MESSAGE = "pairwise identity: start cancelled by shutdown";
export const PAIRWISE_START_FAILED_MESSAGE = "pairwise identity: start failed; what it had opened is closed";

interface StartCancellationDeps {
  asPort: number;
  asServer: Server;
  logger: { warn?: (record: unknown, message: string) => void };
  signal: AbortSignal;
  /** Stops the scheduler if one exists yet. It may throw; the cleanup does not depend on it returning. */
  stopScheduler: () => void;
}

export interface StartCancellation {
  /** After an awaited phase: if shutdown has begun, close everything opened so far, write one receipt, and throw. */
  cancelIfShutdown: (phase: string, closeOwned?: () => Promise<void>) => Promise<void>;
  /**
   * Runs one awaited phase and applies the same cleanup whichever way it ends: a rejection closes what the start has
   * opened and rethrows the phase's own error; a shutdown that began during the phase cancels the start.
   */
  step: <T>(phase: string, closeOwned: () => Promise<void>, work: () => Promise<T>) => Promise<T>;
  /** Records the resource-server listener as soon as it is bound, so any later cleanup closes it. */
  trackResourceServer: (server: Server, port: number) => void;
}

function closeStartedListener(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/**
 * One start-up cleanup path. A start that is cancelled by shutdown and a start whose awaited phase fails both close the
 * listeners and the owned reachability service it has opened, stop the scheduler, and write one receipt of the ports it
 * closed. Each cleanup step is isolated from the others: one that throws, synchronously or not, does not skip the rest
 * or the receipt.
 */
export function createStartCancellation(deps: StartCancellationDeps): StartCancellation {
  const opened: { rsPort?: number; rsServer?: Server } = {};

  async function closeEverything(phase: string, closeOwned: () => Promise<void>, message: string): Promise<void> {
    const isolated = (cleanup: () => void | Promise<void>) => Promise.resolve().then(cleanup);
    await Promise.allSettled([
      isolated(() => deps.stopScheduler()),
      isolated(() => closeStartedListener(deps.asServer)),
      isolated(() => (opened.rsServer ? closeStartedListener(opened.rsServer) : undefined)),
      isolated(closeOwned),
    ]);
    deps.logger.warn?.(
      { closed: { as: deps.asPort, ...(opened.rsPort === undefined ? {} : { rs: opened.rsPort }) }, phase },
      message,
    );
  }

  async function cancelIfShutdown(phase: string, closeOwned: () => Promise<void> = async () => undefined): Promise<void> {
    if (!deps.signal.aborted) {
      return;
    }
    await closeEverything(phase, closeOwned, PAIRWISE_START_CANCELLED_MESSAGE);
    throw new Error(`${PAIRWISE_START_CANCELLED_MESSAGE} (${phase})`);
  }

  async function step<T>(phase: string, closeOwned: () => Promise<void>, work: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await work();
    } catch (error) {
      if (deps.signal.aborted) {
        await closeEverything(phase, closeOwned, PAIRWISE_START_CANCELLED_MESSAGE);
      } else {
        await closeEverything(phase, closeOwned, PAIRWISE_START_FAILED_MESSAGE);
      }
      throw error;
    }
    await cancelIfShutdown(phase, closeOwned);
    return result;
  }

  return {
    cancelIfShutdown,
    step,
    trackResourceServer: (server, port) => {
      opened.rsServer = server;
      opened.rsPort = port;
    },
  };
}
