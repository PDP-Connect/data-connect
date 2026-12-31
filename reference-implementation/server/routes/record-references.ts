// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Cross-stream references": the records a read serves, with every `resource_ref` in one of its two served forms.
 * A target is readable exactly when this caller could read it as a record: each one is read through the same binding
 * and grant checks as a record detail, so no second rule decides what a reference may name.
 */

import { mapWithConcurrency } from "../concurrency.ts";
import { clientGrantForPairwiseDetail, type PairwiseReadToken } from "../pairwise-rs-identity.ts";
import { clientListReadMap } from "../pairwise-rs-list.ts";
import { ownerConnectionReadHandles } from "../owner-connection-read-handles.ts";
import { clientReadableFieldNames } from "../readable-fields.ts";
import { collectResourceRefs, holdsMisshapenRef, type RefTargetRule, resolveResourceRefs } from "../resource-ref-resolution.ts";

const TARGET_READS_AT_ONCE = 8;

interface GrantStream {
  fields?: string[];
  name?: string;
  resources?: string[];
}
interface Grant {
  source?: { id?: string };
  streams?: GrantStream[];
}
interface Manifest {
  streams?: readonly { name?: string | null | undefined; primary_key?: string | string[] | null | undefined }[] | null | undefined;
}

export interface RecordReferenceAccess {
  readonly manifest: Manifest;
  /** Read one record of a stored instance under a grant; a rejection with code `not_found` means the caller may not read it. */
  readonly readRecord: (grant: Grant, stream: string, storedInstanceId: string, recordId: string) => Promise<unknown>;
  readonly concurrency?: number;
  readonly tokenInfo: PairwiseReadToken & { pdpp_token_kind?: string };
}

type Row = Record<string, unknown>;

interface Referring {
  readonly row: Row;
  readonly storedInstanceId: string;
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The records of a page and of their expansions. A child joins records of its parent's instance only. */
function withExpansions(records: readonly unknown[], parentId: string | null): Referring[] {
  return records.flatMap((record) => {
    if (!isRow(record)) {
      return [];
    }
    const own = record.connection_id ?? record.connector_instance_id ?? record.instance_id;
    const storedInstanceId = typeof own === "string" && own ? own : parentId;
    const children = Object.values(isRow(record.expanded) ? record.expanded : {}).flatMap((relation) => {
      const related = isRow(relation) && Array.isArray(relation.data) ? relation.data : relation;
      return withExpansions(Array.isArray(related) ? related : [related], storedInstanceId);
    });
    return storedInstanceId && isRow(record.data) ? [{ row: record, storedInstanceId }, ...children] : children;
  });
}

function primaryKey(manifest: Manifest, stream: string): string[] | null {
  const declared = manifest.streams?.find((entry) => entry.name === stream);
  if (!declared) {
    return null;
  }
  const key = declared.primary_key;
  return Array.isArray(key) ? key : key ? [key] : [];
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: unknown }).code === "not_found";
}

/**
 * Put the served form of each `resource_ref` into the records of one reply. The records are this request's own copies;
 * their `data` is replaced, not changed. `selectedInstanceId` is the stored instance of a record that does not name it.
 */
export async function serveRecordReferences(
  records: readonly unknown[],
  access: RecordReferenceAccess,
  selectedInstanceId: string | null = null
): Promise<void> {
  const { manifest, tokenInfo } = access;
  const client = tokenInfo.pdpp_token_kind !== "owner";
  const referring = withExpansions(records, selectedInstanceId).filter(
    ({ row }) => collectResourceRefs(row.data).length > 0 || (client && holdsMisshapenRef(row.data))
  );
  if (referring.length === 0) {
    return;
  }
  const tokenGrant = (tokenInfo.grant ?? {}) as Grant;
  const ownerHandles = client ? null : ownerConnectionReadHandles(tokenInfo);
  const ownerSources = new Map(
    (client ? [] : ((tokenInfo.pdpp_instance_bindings ?? []) as readonly { rs_instance: string; source_id: string }[])).map(
      (binding) => [binding.rs_instance, binding.source_id]
    )
  );
  const streamGrant = (stream: string): GrantStream | undefined => tokenGrant.streams?.find((entry) => entry.name === stream);
  const clientHandles = new Map((client ? (tokenGrant.streams ?? []) : []).flatMap(({ name }) =>
    name ? [[name, clientListReadMap(tokenInfo, name).byInternalId] as const] : []));
  const handleIn = (stream: string, storedInstanceId: string): string | null =>
    (ownerHandles ?? clientHandles.get(stream))?.get(storedInstanceId) ?? null;
  // Null: this caller cannot read the stream in this instance at all.
  const targetFor = (stream: string, storedInstanceId: string): RefTargetRule | null => {
    const key = primaryKey(manifest, stream);
    if (!key || handleIn(stream, storedInstanceId) === null) {
      return null;
    }
    const readable = client ? new Set(clientReadableFieldNames(streamGrant(stream))) : null;
    return {
      accepts: () => true,
      keyReadable: readable === null || key.every((field) => readable.has(field)),
      resources: streamGrant(stream)?.resources ?? null,
    };
  };
  const lookup = async (storedInstanceId: string, stream: string, recordIds: readonly string[]): Promise<Map<string, unknown>> => {
    const grant = client
      ? (clientGrantForPairwiseDetail({ streams: [], ...tokenGrant }, stream, storedInstanceId) as Grant)
      : { streams: [{ name: stream }] };
    const found = await mapWithConcurrency([...recordIds], access.concurrency ?? TARGET_READS_AT_ONCE, async (recordId) => {
      try {
        return [recordId, await access.readRecord(grant, stream, storedInstanceId, recordId)] as const;
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
    });
    return new Map(found.filter((entry) => entry !== null));
  };

  // An instance's handle is one value for this caller in every stream, so the target's handle is the referring record's.
  const handleOf = (storedInstanceId: string): string | null =>
    (ownerHandles ? [ownerHandles] : [...clientHandles.values()]).map((handles) => handles.get(storedInstanceId)).find(Boolean) ?? null;
  const sourceOf = ({ storedInstanceId }: Referring): string | null =>
    (client ? tokenGrant.source?.id : ownerSources.get(storedInstanceId)) ?? null;
  for (const sourceId of new Set(referring.map(sourceOf))) {
    const group = referring.filter((record) => sourceOf(record) === sourceId);
    // biome-ignore lint/performance/noAwaitInLoops: a reply holds records of one source; the loop keeps a mixed one correct.
    const served = await resolveResourceRefs(
      group.map(({ row, storedInstanceId }) => ({ data: row.data, handle: handleOf(storedInstanceId), storedInstanceId })),
      { redactMisshapen: client, sourceId, targetFor },
      lookup
    );
    group.forEach(({ row }, index) => {
      row.data = served[index];
    });
  }
}
