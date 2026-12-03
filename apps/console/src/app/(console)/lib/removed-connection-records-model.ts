// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records that stayed stored after the person removed their connection: the
 * shapes the Data sources page and the storage figures read, and the words
 * they use. Pure; no server access.
 */

import { formatConnectorNameForDisplay } from "@pdpp/display";

export interface RemovedConnectionService {
  connectionCount: number;
  connectionIds: string[];
  connectorId: string;
  /** The service's own name when it is still registered. */
  displayName: string | null;
  /** The person chose "Keep" for every one of these connections. */
  kept: boolean;
  recordCount: number;
}

export interface RemovedConnectionRecords {
  connectionCount: number;
  recordCount: number;
  services: RemovedConnectionService[];
}

/** A failed read says so; it is never shown as "nothing is stored". */
export type RemovedConnectionRecordsRead =
  | { state: "ready"; records: RemovedConnectionRecords }
  | { state: "unavailable" };

const number = new Intl.NumberFormat("en-US");

export function countWord(count: number, one: string, many: string): string {
  return `${number.format(count)} ${count === 1 ? one : many}`;
}

/** "Amazon", or a readable name made from the id when the service is no longer registered. */
export function removedServiceName(service: Pick<RemovedConnectionService, "connectorId" | "displayName">): string {
  const name = formatConnectorNameForDisplay({ connectorId: service.connectorId, displayName: service.displayName });
  return service.displayName?.trim() ? name : name.replace(/(^|[\s_-])([a-z])/g, (_, gap: string, letter: string) => `${gap}${letter.toUpperCase()}`);
}

/** "8,815 records from 12 Amazon connections you removed". */
export function removedRecordsPhrase(service: RemovedConnectionService): string {
  const connections = `${number.format(service.connectionCount)} ${removedServiceName(service)} ${service.connectionCount === 1 ? "connection" : "connections"}`;
  return `${countWord(service.recordCount, "record", "records")} from ${connections} you removed`;
}

/** The sentence on the Data sources page. */
export function removedRecordsLine(service: RemovedConnectionService): string {
  const verb = service.kept ? (service.recordCount === 1 ? "is kept" : "are kept") : service.recordCount === 1 ? "is still stored" : "are still stored";
  return `${removedRecordsPhrase(service)} ${verb}.`;
}

/** The label on every record in the "Look at them" view. Never the live source's name. */
export function removedRecordLabel(service: Pick<RemovedConnectionService, "connectorId" | "displayName">): string {
  const name = removedServiceName(service);
  const article = /^[aeiou]/i.test(name) ? "an" : "a";
  return `From ${article} ${name} connection you removed`;
}

/** The storage-figures line. Null when nothing is stored from removed connections. */
export function storageRemovedLine(records: Pick<RemovedConnectionRecords, "connectionCount" | "recordCount"> | null): string | null {
  if (!records || records.recordCount <= 0) return null;
  return `Includes ${countWord(records.recordCount, "record", "records")} from ${countWord(records.connectionCount, "connection", "connections")} that no longer ${records.connectionCount === 1 ? "exists" : "exist"}.`;
}
