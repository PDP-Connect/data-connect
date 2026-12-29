// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";
import type { SpineCorrelationFilters } from "../lib/spine.ts";
import type { PersonScope } from "./person-scope.ts";
import { createTurns } from "./concurrency.ts";

type ReadTurn = <T>(work: () => Promise<T>) => Promise<T>;

const scope = new AsyncLocalStorage<ReadTurn>();

/** Allow one discovery request to use at most half of the eight database connections. */
export function withDiscoveryReadConcurrency<T>(work: () => T): T {
  return scope.run(createTurns(4)(), work);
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
export function discoverySourceRunPage(filters: SpineCorrelationFilters): {
  connectorId: string;
  connectionId: string;
  person: PersonScope;
} | null {
  if (
    !filters.discoveryPerson || filters.discoveryPerson.personId !== filters.subjectId ||
    !isDiscoveryRead() || filters.sourceKind !== "connector" || filters.status === "in_progress" ||
    filters.clientId || filters.grantId || filters.q || filters.since || filters.until ||
    typeof filters.sourceId !== "string" || !filters.sourceId ||
    typeof filters.connectorInstanceId !== "string" || !filters.connectorInstanceId
  ) {
    return null;
  }
  return { connectorId: filters.sourceId, connectionId: filters.connectorInstanceId, person: filters.discoveryPerson };
}
