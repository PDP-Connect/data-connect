// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanRecordTitle } from "@pdpp/display";
import { fieldPolicyOf, omitWithheldFields } from "../components/views/explorer-utils.ts";
import type { DashboardDataSource } from "./data-source.ts";

const MAX_ACTOR_KEYS = 40;
const ACTOR_READ_CONCURRENCY = 4;
export const RELATED_RECORD_READ_LIMIT_MS = 1_000;

export interface RelatedActorLookup<Key> {
  key: Key;
  actorId: string;
  connectionId: string;
  connectorId: string;
  stream: string;
}

interface ActorLookupGroup<Key> {
  connectorId: string;
  connectionId: string;
  stream: string;
  byActorId: Map<string, Key[]>;
}

/** Read only the actors referred to by this page, grouped by exact connection and target stream. */
export async function readRelatedActorNames<Key>(
  lookups: readonly RelatedActorLookup<Key>[],
  dataSource: Partial<Pick<DashboardDataSource, "getStreamMetadata" | "queryRecords">>,
  deadlineAt = Date.now() + RELATED_RECORD_READ_LIMIT_MS,
): Promise<ReadonlyMap<Key, string>> {
  const names = new Map<Key, string>();
  const { getStreamMetadata, queryRecords } = dataSource;
  if (!getStreamMetadata || !queryRecords) return names;
  const groups = new Map<string, ActorLookupGroup<Key>>();
  let distinctKeys = 0;
  for (const { key, actorId, connectorId, connectionId, stream } of lookups) {
    if (!actorId.trim()) continue;
    const scope = JSON.stringify([connectorId, connectionId, stream]);
    let group = groups.get(scope);
    if (!group) {
      if (distinctKeys >= MAX_ACTOR_KEYS) continue;
      group = { connectorId, connectionId, stream, byActorId: new Map() };
      groups.set(scope, group);
    }
    const aliases = group.byActorId.get(actorId);
    if (aliases) aliases.push(key);
    else if (distinctKeys < MAX_ACTOR_KEYS) {
      group.byActorId.set(actorId, [key]);
      distinctKeys += 1;
    }
  }
  if (!groups.size) return names;

  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, Math.max(0, deadlineAt - Date.now()));
  });
  const read = async ({ connectorId, connectionId, stream, byActorId }: ActorLookupGroup<Key>) => {
    try {
      const metadata = await getStreamMetadata(connectorId, stream, { connectorInstanceId: connectionId, signal });
      const policy = fieldPolicyOf(metadata);
      const title = Object.entries(metadata?.field_capabilities ?? {}).find(([, field]) => field.role === "primary-title");
      if (!policy || !title || title[1].granted !== true || signal.aborted) return;
      const [titleField] = title;
      const page = await queryRecords(connectorId, stream, {
        connectionId,
        count: "none",
        deadlineAt,
        fields: [titleField],
        limit: byActorId.size,
        recordKeys: [...byActorId.keys()],
        signal,
      });
      if (signal.aborted) return;
      for (const record of page.data) {
        const keys = byActorId.get(record.id);
        if (!keys) continue;
        const value = omitWithheldFields(record.data, policy)?.[titleField];
        const name = typeof value === "string" ? humanRecordTitle(value) : undefined;
        if (name && name !== record.id) for (const key of keys) names.set(key, name);
      }
    } catch {
      // A missing stream, refused read or failure leaves this sender blank.
    }
  };
  const remaining = groups.values();
  const worker = async () => {
    for (const group of remaining) {
      if (signal.aborted) return;
      // biome-ignore lint/performance/noAwaitInLoops: Each worker reads one stream at a time.
      await read(group);
    }
  };
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(ACTOR_READ_CONCURRENCY, groups.size) }, worker)),
      deadline,
    ]);
    return names;
  } finally {
    clearTimeout(timer);
  }
}
