// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector schema and discovery projection.
 *
 * Scope: owns connector schema items, connector discovery items, stream
 * metadata entries, and connector-aware freshness. It does not own route
 * mounting, token interpretation, record querying, or connector-run evidence
 * lookup internals.
 *
 * Invariant: no import from index.js; imports run evidence from
 * connector-run-evidence.js, yielding an acyclic B -> A edge.
 */

import { listRunSummariesByConnectorIds } from "../lib/spine.ts";
import { type ConnectionReads, listGrantedConnectionsForStream, projectBindingForWire } from "./connection-identity.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { grantFieldNames } from "./readable-fields.ts";
import {
  getLatestConnectorRunSummary,
  getLatestRunSummaryAcrossConnections,
  getLatestRunSummaryAmongConnections,
  getManifestRefreshPolicy,
  getMaximumStalenessSeconds,
} from "./connector-run-evidence.ts";
import { deriveReferenceFreshness, type ReferenceFreshness } from "./freshness.ts";
import { type MoneyFields, readGrantedMoneyFields } from "./granted-money-fields.ts";
import { type PersonScope, requirePersonScope } from "./person-scope.ts";
import { PostgresStatementTimeoutError } from "./postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "./request-store-factories.ts";
import { isReadableConnection } from "./stores/connector-instance-store.ts";
import { readSchemaRecordTimes } from "./stores/schema-record-times.ts";
import { declaredGrantedStreams } from "./manifest-read-authority.ts";
import { declaresSemanticFields, listSearchableScopeKeys, withSearchableSemanticFields } from "./search-semantic.ts";
import { listStreamsByResolvedBindings, resolveReadRequestBindings } from "./records.ts";
import {
  buildExpandCapabilities,
  buildFieldCapabilities,
  buildStreamDisplay,
  buildStreamDiscoveryCapabilities,
} from "./schema-capabilities.ts";

type DeclaredManifest = Parameters<typeof declaredGrantedStreams>[0];

export interface StorageBinding {
  connector_id?: string | null;
  connector_instance_id?: string | null;
  [key: string]: unknown;
}

export type ConnectorFreshnessEvidence = Awaited<ReturnType<typeof getConnectorFreshnessEvidence>>;

type CapabilityManifestStream = Parameters<typeof buildFieldCapabilities>[0];
type CapabilityStreamGrant = Parameters<typeof buildFieldCapabilities>[1];
// Manifest streams reach these builders as validated but untyped JSON.
function asCapabilityStream(stream: Record<string, unknown>): CapabilityManifestStream {
  return stream as unknown as CapabilityManifestStream;
}

function declaredSemanticFields(stream: Record<string, unknown>): string[] {
  return asCapabilityStream(stream).query?.search?.semantic_fields ?? [];
}

/** The owner's stream declaration with the fields that a search by meaning covers in the owner's connections. */
export async function withOwnerSemanticFields<S extends { name?: unknown }>(
  stream: S,
  { person, storageBinding }: { person: PersonScope; storageBinding: StorageBinding }
): Promise<S> {
  if (typeof stream.name !== "string" || !declaresSemanticFields(stream)) return stream;
  const ids = await listOwnerStreamInstanceIds({ person, storageBinding, streamName: stream.name });
  return withSearchableSemanticFields(stream, await listSearchableScopeKeys(ids), ids);
}

function normalizePrimaryKey(primaryKey: unknown): string[] {
  if (Array.isArray(primaryKey)) {
    return primaryKey as string[];
  }
  if (typeof primaryKey === "string" && primaryKey.trim()) {
    return [primaryKey];
  }
  return [];
}

/**
 * Run evidence for the connections a surface actually reads. `connectionIds` is
 * the set the surface resolved for its records (per stream, after any
 * request-time narrowing); null means an owner-wide surface that may see every
 * connection. A bound instance id never widens a given set: it counts only if
 * the set contains it.
 */
export async function getConnectorFreshnessEvidence({
  storageBinding,
  manifest,
  connectionIds = null,
  ownerSubjectId,
}: {
  storageBinding: StorageBinding;
  manifest: Record<string, unknown> | null | undefined;
  connectionIds?: readonly string[] | null;
  /** Whose runs count. Null (no person resolved) shows no run evidence at all. */
  ownerSubjectId: string | null;
}) {
  const connectorId = storageBinding.connector_id ?? null;
  const refreshPolicy = getManifestRefreshPolicy(manifest);
  const boundInstanceId = storageBinding.connector_instance_id ?? null;
  const latest = (status: string | null) => {
    if (!ownerSubjectId) {
      return Promise.resolve(null);
    }
    if (connectionIds) {
      const ids = boundInstanceId ? connectionIds.filter((id) => id === boundInstanceId) : connectionIds;
      return getLatestRunSummaryAmongConnections(connectorId, ownerSubjectId, status, ids);
    }
    return boundInstanceId
      ? getLatestConnectorRunSummary(connectorId, ownerSubjectId, status, boundInstanceId)
      : getLatestRunSummaryAcrossConnections(connectorId, ownerSubjectId, status);
  };
  try {
    const [lastRun, lastSuccessfulRun] = await Promise.all([latest(null), latest("succeeded")]);
    return {
      lastRun,
      lastSuccessfulRun,
      maximumStalenessSeconds: getMaximumStalenessSeconds(refreshPolicy),
    };
  } catch (err) {
    if (err instanceof PostgresStatementTimeoutError) {
      return { lastRun: null, lastSuccessfulRun: null, maximumStalenessSeconds: null, unread: true };
    }
    throw err;
  }
}

/**
 * The run evidence behind the status of each stream in schema and connector discovery, or null when an app asks. An
 * app gets no status: it would tell when a run failed (Core "Freshness metadata"), and /v1/streams gives it the array.
 */
async function getDiscoveryFreshnessEvidence({
  storageBinding,
  manifest,
  grant,
  person,
  connectionId = null,
}: {
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant: Record<string, unknown> | null;
  person: PersonScope;
  /** The request's connection selector. */
  connectionId?: string | null;
}): Promise<ConnectorFreshnessEvidence | null> {
  return grant
    ? null
    : await getConnectorFreshnessEvidence({
        connectionIds: connectionId ? [connectionId] : null,
        manifest,
        ownerSubjectId: person.personId,
        storageBinding,
      });
}

/** The stored ids of the connections an owner reads one stream from (the owner's scope, no request selector). */
export async function listOwnerStreamInstanceIds({
  storageBinding,
  person,
  streamName,
}: {
  storageBinding: StorageBinding;
  person: PersonScope;
  streamName: string;
}): Promise<string[]> {
  const bindings = await resolveStreamBindings({
    grant: { streams: [{ name: streamName }] },
    ownerRead: true,
    person,
    requestParams: {},
    storageBinding,
    streamName,
  });
  return bindings.map((binding) => binding.connectorInstanceId);
}

/**
 * The live granted sources of one stream, in the shape `schemaSourceOptions`
 * derives from a built schema item, without building that item: no stream
 * summaries, record counts, freshness evidence or other streams are read.
 * A stream the grant names but the manifest no longer declares (or vice
 * versa) contributes no source, exactly as in the built item; a grant whose
 * streams are all undeclared refuses the same way the summary build does.
 * When no granted connection is live the built item falls back to the one
 * connector-level source, mirrored here.
 */
export async function listLiveGrantedSchemaSources({
  grant,
  manifest,
  person,
  source,
  storageBinding,
  streamName,
}: {
  grant: Record<string, unknown> | null;
  manifest: Record<string, unknown>;
  person: PersonScope;
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  streamName: string;
}): Promise<Array<{ connection_id?: string; connector_key?: string; display_name?: string; stream: string }>> {
  if (grant) {
    declaredGrantedStreams(manifest as DeclaredManifest, grant as { streams?: Record<string, unknown>[] }, null);
  }
  const manifestStreams = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
  const grantStreams = Array.isArray(grant?.streams) ? (grant.streams as Record<string, unknown>[]) : [];
  const declared = manifestStreams.some((stream) => stream.name === streamName);
  // Last matching grant stream wins, as in buildConnectorSchemaItem's grantStreamByName map.
  const grantedStream = grantStreams.filter((stream) => stream.name === streamName).at(-1);
  if (!declared || (grant && !grantedStream)) {
    return [];
  }
  const connectorId = storageBinding.connector_id ?? null;
  if (connectorId) {
    const authorizedInstanceIds = grant
      ? Array.isArray(grantedStream?.instance_ids)
        ? (grantedStream.instance_ids as string[])
        : []
      : null;
    const grantedConnections = await listGrantedConnectionsForStream({
      authorizedInstanceIds,
      connectorId,
      ownerSubjectId: person.personId,
    });
    if (grantedConnections.length > 0) {
      const seen = new Set<string>();
      return grantedConnections.flatMap((connection) => {
        if (seen.has(connection.connection_id)) {
          return [];
        }
        seen.add(connection.connection_id);
        return [
          {
            connection_id: connection.connection_id,
            connector_key: connectorId,
            display_name: connection.display_name ?? streamName,
            stream: streamName,
          },
        ];
      });
    }
  }
  const connectorKey = connectorId ?? (typeof source?.id === "string" && source.id ? source.id : null);
  return connectorKey ? [{ connector_key: connectorKey, display_name: streamName, stream: streamName }] : [];
}

export function buildConnectorAwareFreshness(
  evidence:
    | {
        lastRun?: { last_at?: string | null; status?: string | null } | null;
        lastSuccessfulRun?: { last_at?: string | null } | null;
        maximumStalenessSeconds?: number | null;
        /** The run read hit its time limit. Nothing is known, so no other time stands in for it. */
        unread?: boolean;
      }
    | null
    | undefined,
  recordLastUpdatedAt: string | null = null
): ReferenceFreshness {
  if (evidence?.unread) {
    return { status: "unknown" };
  }
  return deriveReferenceFreshness({
    lastAttemptedAt: evidence?.lastRun?.last_at ?? null,
    lastAttemptStatus: evidence?.lastRun?.status ?? null,
    lastSuccessfulRunAt: evidence?.lastSuccessfulRun?.last_at ?? null,
    maximumStalenessSeconds: evidence?.maximumStalenessSeconds ?? null,
    recordLastUpdatedAt,
  });
}

export function buildStreamMetadataEntry({
  manifestStream,
  streamGrant = null,
  grantStreams = [] as Record<string, unknown>[],
  freshness = null as ReferenceFreshness | null,
  grantedConnections = null as unknown[] | null,
  manifestStreamNames = null as Set<string> | null,
  moneyFields,
}: {
  manifestStream: Record<string, unknown>;
  streamGrant?: Record<string, unknown> | null;
  grantStreams?: Record<string, unknown>[];
  /** Null leaves the member out. */
  freshness?: ReferenceFreshness | null;
  grantedConnections?: unknown[] | null;
  manifestStreamNames?: Set<string> | null;
  moneyFields?: MoneyFields | undefined;
}) {
  const projectedManifestStream = streamGrant ? projectManifestStreamForGrant(streamGrant, moneyFields) : manifestStream;
  // A grant freezes no search fields: a search by meaning runs over the stream's present list, within the grant.
  const capabilityStream = streamGrant
    ? { ...projectedManifestStream, query: { search: { semantic_fields: declaredSemanticFields(manifestStream) } } }
    : manifestStream;
  const expandStreamGrant = streamGrant ? { ...streamGrant, grantStreams } : null;
  const entry: Record<string, unknown> = {
    consent_time_field: projectedManifestStream.consent_time_field,
    cursor_field: projectedManifestStream.cursor_field,
    expand_capabilities: buildExpandCapabilities(
      asCapabilityStream(projectedManifestStream),
      expandStreamGrant as CapabilityStreamGrant,
      manifestStreamNames
    ),
    display: buildStreamDisplay(manifestStream),
    field_capabilities: buildFieldCapabilities(
      asCapabilityStream(capabilityStream),
      streamGrant as CapabilityStreamGrant
    ),
    ...(freshness ? { freshness } : {}),
    name: projectedManifestStream.name,
    object: "stream_metadata",
    primary_key: normalizePrimaryKey(projectedManifestStream.primary_key),
    query: projectedManifestStream.query || {},
    relationships: projectedManifestStream.relationships || [],
    schema: projectedManifestStream.schema,
    selection: projectedManifestStream.selection,
    semantics: projectedManifestStream.semantics,
    views: projectedManifestStream.views || [],
  };
  if (streamGrant) {
    if (streamGrant.filter_fields) {
      entry.filter_fields = structuredClone(streamGrant.filter_fields);
    }
    entry.instance_ids = Array.isArray(streamGrant.instance_ids) ? [...streamGrant.instance_ids] : [];
    if (Array.isArray(streamGrant.resources)) {
      entry.resources = [...streamGrant.resources];
    }
    if (streamGrant.time_constraint && typeof streamGrant.time_constraint === "object") {
      entry.time_constraint = structuredClone(streamGrant.time_constraint);
    }
    // Advertised sortable field for a client grant is its frozen sort_field,
    // never the current declaration's cursor_field (absent => not sortable).
    entry.cursor_field = typeof streamGrant.sort_field === "string" ? streamGrant.sort_field : undefined;
  }
  if (Array.isArray(grantedConnections)) {
    entry.granted_connections = grantedConnections;
  }
  return entry;
}

function projectManifestStreamForGrant(
  streamGrant: Record<string, unknown>,
  moneyFields: MoneyFields | undefined
): Record<string, unknown> {
  // Resolved grants retain authorization facts, not live schema definitions.
  // Do not copy property schemas, requiredness, $defs, query affordances, or
  // relationships from the current declaration into a client projection.
  // Money annotations come from the declaration retained at approval.
  const grantedFields = new Set(grantFieldNames(streamGrant));
  const schema: Record<string, unknown> = {
    additionalProperties: false,
    properties: Object.fromEntries([...grantedFields].map((field) => {
      const money = moneyFields?.get(field);
      // The grant schema marks a readable field's units with x_pdpp_money and
      // the grant-only role "money". Manifests use "amount" to select a card slot.
      return [field, money ? { x_pdpp_money: money, x_pdpp_role: "money" } : {}];
    })),
    type: "object",
  };
  const timeConstraint =
    streamGrant.time_constraint && typeof streamGrant.time_constraint === "object"
      ? (streamGrant.time_constraint as Record<string, unknown>)
      : null;
  const frozenTimeField = typeof timeConstraint?.field === "string" ? timeConstraint.field : undefined;
  return {
    name: streamGrant.name,
    schema,
    ...(frozenTimeField ? { consent_time_field: frozenTimeField } : {}),
  };
}

function buildStreamDiscoverySummary({
  connectorId = null as string | null,
  stream,
  summary = null as Record<string, unknown> | null,
  freshnessEvidence = null as Parameters<typeof buildConnectorAwareFreshness>[0],
  forClient,
}: {
  connectorId?: string | null;
  stream: Record<string, unknown>;
  summary?: Record<string, unknown> | null;
  freshnessEvidence?: Parameters<typeof buildConnectorAwareFreshness>[0];
  forClient: boolean;
}) {
  const lastUpdated = (summary?.last_updated as string | null | undefined) || null;
  return {
    capabilities: buildStreamDiscoveryCapabilities({ connectorId, stream: asCapabilityStream(stream) }),
    ...(forClient
      ? {}
      : { freshness: buildConnectorAwareFreshness(freshnessEvidence, lastUpdated), last_updated: lastUpdated }),
    name: stream.name,
    object: "stream",
    record_count: summary?.record_count || 0,
  };
}

function mergeStreamSummary(
  current: Record<string, unknown> | undefined,
  next: Record<string, unknown>
): Record<string, unknown> {
  const currentUpdated = typeof current?.last_updated === "string" ? current.last_updated : null;
  const nextUpdated = typeof next.last_updated === "string" ? next.last_updated : null;
  return {
    last_updated: !currentUpdated || (nextUpdated && nextUpdated > currentUpdated) ? nextUpdated : currentUpdated,
    name: next.name,
    object: "stream",
    record_count: Number(current?.record_count || 0) + Number(next.record_count || 0),
  };
}

async function resolveStreamBindings({
  grant,
  ownerRead = false,
  person,
  reads,
  requestParams,
  storageBinding,
  streamName,
}: {
  grant: Record<string, unknown>;
  ownerRead?: boolean;
  person: PersonScope;
  reads?: ConnectionReads | undefined;
  requestParams: Record<string, unknown>;
  storageBinding: StorageBinding;
  streamName: string;
}) {
  try {
    const resolved = await resolveReadRequestBindings({
      grant: grant as unknown as Parameters<typeof resolveReadRequestBindings>[0]["grant"],
      ownerRead,
      person,
      reads,
      requestParams,
      storageBinding: storageBinding as unknown as NonNullable<
        Parameters<typeof resolveReadRequestBindings>[0]["storageBinding"]
      >,
      streamName,
    });
    return resolved.bindings;
  } catch (error) {
    if (error instanceof Error && (error as Error & { code?: string }).code === "connection_not_found") {
      return [];
    }
    throw error;
  }
}

export async function listSubjectVisibleStreamSummaries({
  storageBinding,
  manifest,
  grant,
  person,
  reads,
  connectionId = null,
}: {
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant: Record<string, unknown> | null;
  person: PersonScope;
  reads?: ConnectionReads | undefined;
  /** The request's connection selector: counts and update times come from that connection only. */
  connectionId?: string | null;
}): Promise<Record<string, unknown>[]> {
  const manifestStreams = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
  const effectiveGrant = grant ?? {
    streams: manifestStreams.flatMap((stream) =>
      typeof stream.name === "string" && stream.name ? [{ name: stream.name }] : []
    ),
  };
  const typedGrant = {
    ...effectiveGrant,
    // A granted stream the current manifest no longer declares drops out of schema instead of failing the whole
    // connection; a grant with none left is refused, and record reads on a dropped stream still refuse. The owner
    // view is built from the manifest's own streams, so it has nothing to drop.
    streams: grant
      ? declaredGrantedStreams(manifest as DeclaredManifest, grant as { streams?: Record<string, unknown>[] }, null)
      : effectiveGrant.streams,
  } as unknown as Parameters<typeof listStreamsByResolvedBindings>[0];
  const rows = await listStreamsByResolvedBindings(
    typedGrant,
    manifest as Parameters<typeof listStreamsByResolvedBindings>[1],
    (streamGrant) =>
      resolveStreamBindings({
        grant: typedGrant as unknown as Record<string, unknown>,
        ownerRead: grant === null,
        person,
        reads,
        requestParams: connectionId ? { connection_id: connectionId } : {},
        storageBinding,
        streamName: streamGrant.name,
      })
  );
  const summaries = new Map<string, Record<string, unknown>>();
  for (const summary of rows) {
    summaries.set(summary.name, mergeStreamSummary(summaries.get(summary.name), { ...summary }));
  }
  return [...summaries.values()];
}

export async function buildConnectorSchemaItem({
  source,
  storageBinding,
  manifest,
  grant = null as Record<string, unknown> | null,
  person,
  connectionId = null as string | null,
}: {
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant?: Record<string, unknown> | null;
  person: PersonScope;
  connectionId?: string | null;
}) {
  const connectorId = (storageBinding.connector_id as string | null | undefined) ?? null;
  const rawStreamSummaries = await listSubjectVisibleStreamSummaries({
    connectionId,
    grant,
    manifest,
    person,
    source,
    storageBinding,
  });
  const streamSummaries = rawStreamSummaries as Record<string, unknown>[];
  const summaryByName = new Map(streamSummaries.map((summary) => [summary.name as string, summary]));
  const grantStreamsArr = Array.isArray(grant?.streams) ? (grant?.streams as Record<string, unknown>[]) : [];
  const grantStreamByName = grant
    ? new Map(grantStreamsArr.map((streamGrant) => [streamGrant.name as string, streamGrant]))
    : null;
  const manifestStreamsArr = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
  const visibleStreams: Record<string, unknown>[] = grant
    ? (grantStreamsArr
        .map((streamGrant) => manifestStreamsArr.find((stream) => stream.name === streamGrant.name))
        .filter(Boolean) as Record<string, unknown>[])
    : manifestStreamsArr;
  const grantStreams = grantStreamsArr;
  // Streams the loaded manifest declares — lets the expand-capabilities builder
  // distinguish "target stream not granted" from "target stream unknown".
  const manifestStreamNames = new Set(manifestStreamsArr.map((stream) => stream.name as string));
  const grantedMoney = await readGrantedMoneyFields(grant);
  const evidence = await getDiscoveryFreshnessEvidence({
    connectionId,
    grant,
    manifest,
    person,
    storageBinding,
  });

  const readable = await Promise.all(
    visibleStreams.map(async (manifestStream) => {
      const streamName = manifestStream.name as string;
      const streamGrant = grantStreamByName ? grantStreamByName.get(streamName) || null : null;
      let grantedConnections: Awaited<ReturnType<typeof listGrantedConnectionsForStream>> | null = null;
      if (connectorId) {
        const granted = Array.isArray(streamGrant?.instance_ids) ? (streamGrant.instance_ids as string[]) : [];
        // A request that selects one connection needs that one only, also for a stream that is granted on others alone.
        const authorizedInstanceIds = connectionId ? granted.filter((id) => id === connectionId) : granted;
        grantedConnections = await listGrantedConnectionsForStream({
          authorizedInstanceIds: grant ? authorizedInstanceIds : null,
          connectorId,
          ownerSubjectId: person.personId,
        });
      }
      const readableIds = (grantedConnections ?? []).map((connection) => connection.connection_id);
      return {
        grantedConnections,
        // The owner's list names every connection; a request that selects one is about that one only.
        instanceIds: connectionId ? readableIds.filter((id) => id === connectionId) : readableIds,
        manifestStream,
        streamGrant,
        streamName,
      };
    })
  );
  const scopeKeys = await listSearchableScopeKeys(
    readable.flatMap(({ instanceIds, manifestStream }) => (declaresSemanticFields(manifestStream) ? instanceIds : []))
  );
  const streams = readable.map(({ grantedConnections, instanceIds, manifestStream, streamGrant, streamName }) => {
    const lastUpdated = (summaryByName.get(streamName)?.last_updated as string | null | undefined) || null;
    return buildStreamMetadataEntry({
      freshness: evidence && buildConnectorAwareFreshness(evidence, lastUpdated),
      grantedConnections,
      grantStreams,
      manifestStream: withSearchableSemanticFields(manifestStream, scopeKeys, instanceIds),
      manifestStreamNames,
      moneyFields: grantedMoney.get(streamName),
      streamGrant,
    });
  });

  const item: Record<string, unknown> = {
    object: "connector",
    source,
    stream_count: streams.length,
    streams,
  };
  if (connectorId) {
    item.connector_key = connectorId;
    item.connector_id = connectorId;
  }
  return item;
}

export async function buildConnectorDiscoveryItem({
  source,
  storageBinding,
  manifest,
  grant = null as Record<string, unknown> | null,
  person,
  reads,
}: {
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant?: Record<string, unknown> | null;
  person: PersonScope;
  reads?: ConnectionReads | undefined;
}) {
  const connectorId = (storageBinding.connector_id as string | null | undefined) ?? null;
  const rawSummaries = await listSubjectVisibleStreamSummaries({
    grant,
    manifest,
    person,
    reads,
    source,
    storageBinding,
  });
  const streamSummaries = rawSummaries as Record<string, unknown>[];
  const summaryByName = new Map(streamSummaries.map((summary) => [summary.name as string, summary]));
  const manifestStreamsArr = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
  const grantStreamsArr = Array.isArray(grant?.streams) ? (grant?.streams as Record<string, unknown>[]) : [];
  const visibleStreams: Record<string, unknown>[] = grant
    ? (grantStreamsArr
        .map((streamGrant) => manifestStreamsArr.find((stream) => stream.name === streamGrant.name))
        .filter(Boolean) as Record<string, unknown>[])
    : manifestStreamsArr;
  const evidence = await getDiscoveryFreshnessEvidence({
    grant,
    manifest,
    person,
    storageBinding,
  });

  const item: Record<string, unknown> = {
    object: "connector",
    source,
    stream_count: visibleStreams.length,
    streams: visibleStreams.map((stream) =>
      buildStreamDiscoverySummary({
        connectorId,
        forClient: grant !== null,
        freshnessEvidence: evidence,
        stream,
        summary: summaryByName.get(stream.name as string) || null,
      })
    ),
  };

  if (connectorId) {
    item.connector_key = connectorId;
    item.connector_id = connectorId;
  }

  return item;
}

/** Owner schema across registered connectors. Each manifest read can fail the request independently. */
export async function buildRegisteredOwnerSchemaItems({
  person,
  connectorIds,
  describeSource,
  resolveManifest,
}: {
  person: PersonScope;
  connectorIds: readonly string[];
  describeSource: (source: { id: string; kind: "connector" }) => unknown;
  resolveManifest: (connectorId: string) => Promise<Record<string, unknown>>;
}): Promise<Record<string, unknown>[]> {
  const catalog = await Promise.all(connectorIds.map(async (connectorId) => {
    const manifest = await resolveManifest(connectorId);
    const streams = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
    const streamNames = new Set(streams.map((stream) => stream.name as string));
    return { connectorId, manifest, streams, streamNames };
  }));
  if (catalog.length === 0) return [];

  const { personId } = requirePersonScope(person);
  const store = createRequestConnectorInstanceStore();
  const connections = new Map<string, NonNullable<ReturnType<typeof projectBindingForWire>>[]>();
  for (const row of await store.listByOwner(personId)) {
    if (!isReadableConnection(row)) continue;
    const wire = projectBindingForWire(row);
    if (!wire) continue;
    const group = connections.get(row.connectorId);
    if (group) group.push(wire);
    else connections.set(row.connectorId, [wire]);
  }
  const inputs = catalog.map(({ connectorId, ...item }) => ({
    ...item,
    connectorId,
    grantedConnections: connections.get(connectorId) ?? [],
    recordConnectionIds: (connections.get(canonicalConnectorKey(connectorId) ?? connectorId) ?? [])
      .map((row) => row.connection_id),
  }));

  // Read the batches in sequence. Read semantic keys last because their
  // cached fallback can return while a database read is still in progress.
  const recordTimes = await readSchemaRecordTimes(person, inputs.flatMap(({ recordConnectionIds, streamNames }) =>
    recordConnectionIds.flatMap((id) => [...streamNames].map((stream) => ({ connector_instance_id: id, stream })))
  ));
  const runCandidates = await listRunSummariesByConnectorIds(connectorIds, person, null, { schemaFreshness: true });
  const scopeKeys = await listSearchableScopeKeys(inputs.flatMap(({ grantedConnections, streams }) =>
    streams.some(declaresSemanticFields) ? grantedConnections.map((row) => row.connection_id) : []
  ));

  return inputs.map(({ connectorId, grantedConnections, manifest, recordConnectionIds, streams, streamNames }) => {
    const candidates = runCandidates.get(connectorId) ?? [];
    const evidence = {
      lastRun: candidates[0] ?? null,
      lastSuccessfulRun: candidates.find(({ status }) => status === "succeeded") ?? null,
      maximumStalenessSeconds: getMaximumStalenessSeconds(getManifestRefreshPolicy(manifest)),
    };
    const instanceIds = grantedConnections.map((row) => row.connection_id);
    const keys = scopeKeys.filter((row) => instanceIds.includes(row.connector_instance_id));
    return {
      object: "connector",
      source: describeSource({ id: connectorId, kind: "connector" }),
      stream_count: streams.length,
      streams: streams.map((declaration) => {
        const streamName = declaration.name as string;
        let lastUpdated: string | null = null;
        for (const id of recordConnectionIds) {
          const time = recordTimes.get(id)?.get(streamName);
          if (time && (!lastUpdated || time > lastUpdated)) lastUpdated = time;
        }
        return buildStreamMetadataEntry({
          freshness: buildConnectorAwareFreshness(evidence, lastUpdated),
          grantedConnections,
          manifestStream: withSearchableSemanticFields(declaration, keys, instanceIds),
          manifestStreamNames: streamNames,
        });
      }),
      connector_key: connectorId,
      connector_id: connectorId,
    };
  });
}
