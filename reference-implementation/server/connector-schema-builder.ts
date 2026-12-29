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

import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { allowUnboundedReadAcknowledged, referenceQueries } from "../lib/db.ts";
import { listRunSummariesByConnectorIds } from "../lib/spine.ts";
import { parseManifestJsonText } from "../runtime/binding-declarations.ts";
import { listGrantedConnectionsForStream, projectBindingForWire } from "./connection-identity.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { invalidConnectorManifest, validateConnectorManifest } from "./connector-manifest-validation.ts";
import { mapWithConcurrency } from "./concurrency.ts";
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
import { isPostgresStorageBackend, postgresQuery, PostgresStatementTimeoutError } from "./postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "./request-store-factories.ts";
import { readSchemaRecordTimes } from "./schema-record-times.ts";
import { deepFreezeJson } from "./source-declaration.ts";
import { isReadableConnection } from "./stores/connector-instance-store.ts";
import { declaredGrantedStreams } from "./manifest-read-authority.ts";
import { declaresSemanticFields, listSearchableScopeKeys, type SemanticScopeKeyRow, withSearchableSemanticFields } from "./search-semantic.ts";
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

interface OwnerStreamCapabilities {
  readonly display: ReturnType<typeof buildStreamDisplay>;
  readonly expand: ReturnType<typeof buildExpandCapabilities>;
  readonly fields: ReturnType<typeof buildFieldCapabilities>;
}

export function buildStreamMetadataEntry({
  manifestStream,
  streamGrant = null,
  grantStreams = [] as Record<string, unknown>[],
  freshness = null as ReferenceFreshness | null,
  grantedConnections = null as unknown[] | null,
  manifestStreamNames = null as Set<string> | null,
  moneyFields,
  ownerCapabilities,
}: {
  manifestStream: Record<string, unknown>;
  streamGrant?: Record<string, unknown> | null;
  grantStreams?: Record<string, unknown>[];
  /** Null leaves the member out. */
  freshness?: ReferenceFreshness | null;
  grantedConnections?: unknown[] | null;
  manifestStreamNames?: Set<string> | null;
  moneyFields?: MoneyFields | undefined;
  ownerCapabilities?: OwnerStreamCapabilities;
}) {
  const projectedManifestStream = streamGrant ? projectManifestStreamForGrant(streamGrant, moneyFields) : manifestStream;
  // A grant freezes no search fields: a search by meaning runs over the stream's present list, within the grant.
  const capabilityStream = streamGrant
    ? { ...projectedManifestStream, query: { search: { semantic_fields: declaredSemanticFields(manifestStream) } } }
    : manifestStream;
  const expandStreamGrant = streamGrant ? { ...streamGrant, grantStreams } : null;
  const staticCapabilities = streamGrant ? undefined : ownerCapabilities;
  const entry: Record<string, unknown> = {
    consent_time_field: projectedManifestStream.consent_time_field,
    cursor_field: projectedManifestStream.cursor_field,
    expand_capabilities: staticCapabilities?.expand ?? buildExpandCapabilities(
      asCapabilityStream(projectedManifestStream),
      expandStreamGrant as CapabilityStreamGrant,
      manifestStreamNames
    ),
    display: staticCapabilities ? staticCapabilities.display : buildStreamDisplay(manifestStream),
    field_capabilities: staticCapabilities?.fields ?? buildFieldCapabilities(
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
  requestParams,
  storageBinding,
  streamName,
}: {
  grant: Record<string, unknown>;
  ownerRead?: boolean;
  person: PersonScope;
  requestParams: Record<string, unknown>;
  storageBinding: StorageBinding;
  streamName: string;
}) {
  try {
    const resolved = await resolveReadRequestBindings({
      grant: grant as unknown as Parameters<typeof resolveReadRequestBindings>[0]["grant"],
      ownerRead,
      person,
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
  connectionId = null,
}: {
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant: Record<string, unknown> | null;
  person: PersonScope;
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
}: {
  source: { kind?: string; id?: string } | null | undefined;
  storageBinding: StorageBinding;
  manifest: Record<string, unknown>;
  grant?: Record<string, unknown> | null;
  person: PersonScope;
}) {
  const connectorId = (storageBinding.connector_id as string | null | undefined) ?? null;
  const rawSummaries = await listSubjectVisibleStreamSummaries({
    grant,
    manifest,
    person,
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

interface SchemaManifestRow {
  readonly connector_id: string;
  readonly manifest: string;
}

interface OwnerSchemaManifest {
  readonly manifest: Record<string, unknown>;
  readonly maximumStalenessSeconds: number | null;
  readonly streamNames: Set<string>;
  readonly streams: readonly {
    readonly declaration: Record<string, unknown>;
    readonly capabilities: OwnerStreamCapabilities;
    readonly name: string;
    readonly semanticSearch: boolean;
  }[];
}

// The catalog still supplies the current row on each request. Keep only the
// current digest's declaration and static projection for each connector.
const ownerSchemaManifestCache = new Map<string, { digest: string; value: OwnerSchemaManifest }>();

function ownerSchemaManifest(row: SchemaManifestRow): OwnerSchemaManifest {
  const connectorId = row.connector_id;
  let digest: string;
  let manifest: Record<string, unknown>;
  try {
    if (typeof row.manifest !== "string" || !row.manifest.trim()) {
      throw invalidConnectorManifest("Stored connector manifest is missing");
    }
    digest = createHash("sha256").update(row.manifest).digest("hex");
    const cached = ownerSchemaManifestCache.get(connectorId);
    if (cached?.digest === digest) return cached.value;
    const parsed = parseManifestJsonText(row.manifest);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidConnectorManifest("Stored connector manifest must be an object");
    }
    manifest = parsed as Record<string, unknown>;
    // Same read-time checks as the single-connector manifest lookup. Packages
    // installed under earlier collection profiles remain readable.
    validateConnectorManifest(manifest, "connector_invalid", {
      skipCollectionProfileCheck: true,
      skipCursorFieldSortCheck: true,
    });
  } catch (cause) {
    ownerSchemaManifestCache.delete(connectorId);
    const error = invalidConnectorManifest(
      `Connector manifest for ${connectorId} is malformed or no longer valid`,
      "connector_invalid"
    );
    error.cause = cause;
    throw error;
  }

  const declarations = manifest.streams as Record<string, unknown>[];
  const streamNames = new Set(declarations.map((stream) => stream.name as string));
  const value = deepFreezeJson({
    manifest,
    maximumStalenessSeconds: getMaximumStalenessSeconds(getManifestRefreshPolicy(manifest)),
    streamNames,
    streams: declarations.map((declaration) => ({
      capabilities: {
        display: buildStreamDisplay(declaration),
        expand: buildExpandCapabilities(asCapabilityStream(declaration), null, streamNames),
        fields: buildFieldCapabilities(asCapabilityStream(declaration)),
      },
      declaration,
      name: declaration.name as string,
      semanticSearch: declaresSemanticFields(declaration),
    })),
  });
  ownerSchemaManifestCache.set(connectorId, { digest, value });
  return value;
}

async function readOwnerSchemaCatalog() {
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery<SchemaManifestRow>(
        "SELECT connector_id, manifest::text AS manifest FROM connectors ORDER BY connector_id ASC"
      )).rows
    // REVIEWED-BOUNDED: one row per registered connector.
    : allowUnboundedReadAcknowledged<SchemaManifestRow>(referenceQueries.listRegisteredConnectors);
  const catalog = rows.filter((row) => typeof row.connector_id === "string" && row.connector_id.trim());
  const connectorIds = new Set(catalog.map((row) => row.connector_id));
  for (const key of ownerSchemaManifestCache.keys()) {
    if (!connectorIds.has(key)) ownerSchemaManifestCache.delete(key);
  }
  const entries: { connectorId: string; schema: OwnerSchemaManifest }[] = [];
  for (const row of catalog) {
    // biome-ignore lint/performance/noAwaitInLoops: Validation of a newly read declaration is synchronous.
    await yieldToEventLoop();
    entries.push({ connectorId: row.connector_id, schema: ownerSchemaManifest(row) });
  }
  return entries;
}

async function readOwnerSchemaConnections(person: PersonScope) {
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
  return connections;
}

function latestSchemaRecordTime(
  recordTimes: Awaited<ReturnType<typeof readSchemaRecordTimes>>,
  connectionIds: readonly string[],
  stream: string
): string | null {
  let lastUpdated: string | null = null;
  for (const id of connectionIds) {
    const time = recordTimes.get(id)?.get(stream);
    if (time && (!lastUpdated || time > lastUpdated)) lastUpdated = time;
  }
  return lastUpdated;
}

/** The owner schema's registered connectors, with all owner-specific inputs read for this response. */
export async function buildRegisteredOwnerSchemaItems({
  person,
  connectionId,
  describeSource,
}: {
  person: PersonScope;
  connectionId: string | null;
  describeSource: (source: { id: string; kind: "connector" }) => unknown;
}): Promise<Record<string, unknown>[]> {
  const [catalog, connections] = await Promise.all([readOwnerSchemaCatalog(), readOwnerSchemaConnections(person)]);
  const inputs = catalog.map(({ connectorId, schema }) => {
    const canonicalId = canonicalConnectorKey(connectorId) ?? connectorId;
    const selected = (id: string) => !connectionId || id === connectionId;
    const grantedConnections = connections.get(connectorId) ?? [];
    return {
      connectorId,
      grantedConnections,
      recordConnectionIds: (connections.get(canonicalId) ?? []).map((row) => row.connection_id).filter(selected),
      schema,
      semanticConnectionIds: grantedConnections.map((row) => row.connection_id).filter(selected),
    };
  });
  const [recordTimes, scopeKeys, runCandidates] = await Promise.all([
    readSchemaRecordTimes(inputs.flatMap(({ recordConnectionIds, schema }) =>
      recordConnectionIds.flatMap((id) => schema.streams.map(({ name }) => ({ connector_instance_id: id, stream: name })))
    )),
    listSearchableScopeKeys(inputs.flatMap(({ semanticConnectionIds, schema }) =>
      schema.streams.some(({ semanticSearch }) => semanticSearch) ? semanticConnectionIds : []
    )),
    connectionId ? null : listRunSummariesByConnectorIds(
      inputs.map(({ connectorId }) => connectorId),
      person.personId,
      null,
      { schemaFreshness: true }
    ),
  ]);
  const scopeKeysByInstance = new Map<string, SemanticScopeKeyRow[]>();
  for (const row of scopeKeys) {
    const keys = scopeKeysByInstance.get(row.connector_instance_id);
    if (keys) keys.push(row);
    else scopeKeysByInstance.set(row.connector_instance_id, [row]);
  }
  return mapWithConcurrency(inputs, 4, async ({
    connectorId, grantedConnections, recordConnectionIds, schema, semanticConnectionIds,
  }) => {
    await yieldToEventLoop();
    const candidates = runCandidates?.get(connectorId) ?? [];
    const evidence = connectionId
      ? await getConnectorFreshnessEvidence({
          connectionIds: [connectionId],
          manifest: schema.manifest,
          ownerSubjectId: person.personId,
          storageBinding: { connector_id: connectorId },
        })
      : {
          lastRun: candidates[0] ?? null,
          lastSuccessfulRun: candidates.find(({ status }) => status === "succeeded") ?? null,
          maximumStalenessSeconds: schema.maximumStalenessSeconds,
        };
    const keys = semanticConnectionIds.flatMap((id) => scopeKeysByInstance.get(id) ?? []);
    const streams = schema.streams.map(({ capabilities, declaration, name }) => {
      const stream = withSearchableSemanticFields(declaration, keys, semanticConnectionIds);
      return buildStreamMetadataEntry({
        freshness: buildConnectorAwareFreshness(evidence, latestSchemaRecordTime(recordTimes, recordConnectionIds, name)),
        grantedConnections,
        manifestStream: stream,
        manifestStreamNames: schema.streamNames,
        // A retained semantic field is live evidence and may change the field
        // capabilities. Reuse the declaration-only projection otherwise.
        ...(stream === declaration ? { ownerCapabilities: capabilities } : {}),
      });
    });
    return {
      object: "connector",
      source: describeSource({ id: connectorId, kind: "connector" }),
      stream_count: streams.length,
      streams,
      connector_key: connectorId,
      connector_id: connectorId,
    };
  });
}
