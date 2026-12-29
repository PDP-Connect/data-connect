// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";
import { createTurns } from "./concurrency.ts";

type ReadTurn = <T>(work: () => Promise<T>) => Promise<T>;

const scope = new AsyncLocalStorage<ReadTurn>();
// The interactive pool has eight connections. Discovery requests together
// can use four, and a single response can use two of those at once.
const discoveryTurns = createTurns(4);

export function withDiscoveryReadConcurrency<T>(work: () => T): T {
  const readInTurn = discoveryTurns();
  const readForRequest = createTurns(2)();
  return scope.run((query) => readForRequest(() => readInTurn(query)), work);
}

/** Admits the whole operation before it checks out a PostgreSQL connection. */
export function admitDiscoveryRead<T>(work: () => Promise<T>): Promise<T> {
  const turn = scope.getStore();
  return turn ? turn(work) : work();
}

export function isDiscoveryRead(): boolean {
  return scope.getStore() !== undefined;
}

/** Identifies a stream freshness page that can seek into one source's history. */
export function discoverySourceRunPage(filters: {
  readonly clientId?: unknown;
  readonly connectorInstanceId?: unknown;
  readonly cursor?: unknown;
  readonly grantId?: unknown;
  readonly q?: unknown;
  readonly since?: unknown;
  readonly sourceId?: unknown;
  readonly sourceKind?: unknown;
  readonly status?: unknown;
  readonly until?: unknown;
}): { connectorId: string; connectionId: string } | null {
  if (
    !isDiscoveryRead() || filters.sourceKind !== "connector" || filters.status === "in_progress" ||
    filters.clientId || filters.grantId || filters.q || filters.since || filters.until ||
    typeof filters.sourceId !== "string" || !filters.sourceId ||
    typeof filters.connectorInstanceId !== "string" || !filters.connectorInstanceId
  ) {
    return null;
  }
  return { connectorId: filters.sourceId, connectionId: filters.connectorInstanceId };
}
