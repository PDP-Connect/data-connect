// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stream that an update adds and marks off at first stays off for the sources that already exist. The mark is read
 * when a source is added, so without this an update would start copying such a stream for every older source.
 */

import { STREAM_CHOICE_KEY } from "../connector-run-config.ts";
import { getDb } from "../db.ts";
import { streamsOffAtFirst } from "../off-at-first.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { getDefaultConnectorInstanceConfigStore } from "../stores/connector-instance-config-store.ts";

interface SourceRow {
  readonly connector_instance_id: string;
  readonly owner_subject_id: string;
}

function streamNames(manifest: unknown): Set<unknown> {
  const streams = (manifest as { readonly streams?: unknown } | null)?.streams;
  return new Set(Array.isArray(streams) ? streams.map((stream) => (stream as { name?: unknown } | null)?.name) : []);
}

async function sourcesOf(connectorId: string): Promise<readonly SourceRow[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      "SELECT connector_instance_id, owner_subject_id FROM connector_instances WHERE connector_id = $1",
      [connectorId]
    );
    return result.rows as SourceRow[];
  }
  return getDb()
    .prepare("SELECT connector_instance_id, owner_subject_id FROM connector_instances WHERE connector_id = ?")
    .all(connectorId) as SourceRow[];
}

async function leaveOff(source: SourceRow, streams: readonly string[]): Promise<void> {
  const settings = getDefaultConnectorInstanceConfigStore();
  const connectorInstanceId = source.connector_instance_id;
  const [active, pointer] = await Promise.all([
    settings.getActiveRevision(connectorInstanceId),
    settings.getCurrentPointer(connectorInstanceId),
  ]);
  const chosen = (active?.config[STREAM_CHOICE_KEY] ?? {}) as Record<string, boolean>;
  const unchosen = streams.filter((name) => !Object.hasOwn(chosen, name));
  if (unchosen.length === 0) return;
  const setAt = new Date().toISOString();
  const revision = await settings.propose({
    baseEpoch: pointer?.storageEpoch ?? 1,
    baseRevision: pointer?.activeRevision ?? 0,
    config: { ...active?.config, [STREAM_CHOICE_KEY]: { ...chosen, ...Object.fromEntries(unchosen.map((name) => [name, false])) } },
    connectorInstanceId,
    provenance: { isExplicit: false, origin: "default", setAt, setBy: "connector-manifest", sourceOfChange: "source_updated" },
  });
  if (revision.status === "proposed") {
    await settings.confirm({
      authenticatedOwnerSubjectId: source.owner_subject_id,
      confirmedAt: setAt,
      connectorInstanceId,
      revision: revision.revision,
    });
  }
}

export async function leaveNewStreamsOff(connectorId: string, installed: unknown, update: unknown): Promise<void> {
  const had = streamNames(installed);
  const added = streamsOffAtFirst(update).filter((name) => !had.has(name));
  if (added.length === 0) return;
  await (await sourcesOf(connectorId)).reduce(async (previous, source) => {
    await previous;
    await leaveOff(source, added);
  }, Promise.resolve());
}
