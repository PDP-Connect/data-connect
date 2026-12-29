// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stream that an update adds and marks off at first stays off for the sources that already exist. The mark is read
 * when a source is added, so without this an update would start copying such a stream for every older source.
 */

import { getDb } from "../db.ts";
import { streamsOffAtFirst } from "../off-at-first.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { leaveStreamsOff } from "../stores/connector-instance-config-store.ts";

function streamNames(manifest: unknown): Set<unknown> {
  const streams = (manifest as { readonly streams?: unknown } | null)?.streams;
  return new Set(Array.isArray(streams) ? streams.map((stream) => (stream as { name?: unknown } | null)?.name) : []);
}

async function sourcesOf(connectorId: string): Promise<readonly string[]> {
  const sql = "SELECT connector_instance_id FROM connector_instances WHERE connector_id = ";
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery(`${sql}$1`, [connectorId])).rows
    : getDb().prepare(`${sql}?`).all(connectorId);
  return (rows as { connector_instance_id: string }[]).map((row) => row.connector_instance_id);
}

export async function leaveNewStreamsOff(connectorId: string, installed: unknown, update: unknown): Promise<void> {
  const had = streamNames(installed);
  const added = streamsOffAtFirst(update).filter((name) => !had.has(name));
  if (added.length === 0) return;
  await (await sourcesOf(connectorId)).reduce(async (previous, connectorInstanceId) => {
    await previous;
    await leaveStreamsOff(connectorInstanceId, added);
  }, Promise.resolve());
}
