// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connection-identity binding helpers shared by records and search runtimes.
 *
 * Lives outside `records.js` and `search.js` so both consumers can import the
 * binding -> (connection_id, display_name) resolution without creating a
 * circular module dependency.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 *       (#"Records, search, and blob items SHALL carry canonical connection identity")
 */

import { projectStorageDisplayName, resolveRequestConnectionId } from "./connection-id-request.ts";
import {
  loadOwnerConnectorInstanceGroupsPostgres,
  loadOwnerConnectorInstanceGroupsSqlite,
  resolveCanonicalConnectorInstanceId,
} from "./connector-instance-canonicalization.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { type PersonScope, requirePersonScope, systemScope } from "./person-scope.ts";
import { installHasSeveralPeople } from "./stores/people-store.ts";
import {
  type ConnectorInstance,
  connectionHasStoredRecords,
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
  isReadableConnection,
} from "./stores/connector-instance-store.ts";

interface ActiveBinding {
  connectorId: string;
  connectorInstanceId: string;
  displayName: string;
}

interface BindingInput {
  connectorId?: string | null;
  connectorInstanceId?: string | null;
}

interface ConnectionWireBinding {
  connection_id: string;
  display_name?: string;
}

interface ConnectionWarning {
  code: string;
  message: string;
  param: string;
}

export function projectPinnedConnectionDisplayName(
  instance: { connectorId: string; displayName: Parameters<typeof projectStorageDisplayName>[0] },
  connectorInstanceId: string,
  connectorId: string | null | undefined
): string | null {
  if (connectorId && instance.connectorId !== connectorId) {
    return null;
  }
  return projectStorageDisplayName(instance.displayName, {
    connectorId: connectorId || instance.connectorId,
    connectorInstanceId,
  });
}

/** A grant names a connection that the owner deleted: 403 `grant_invalid`. */
class GrantedConnectionGoneError extends Error {
  readonly code = "grant_invalid";
  constructor() {
    super("Grant is malformed or no longer valid");
    this.name = "GrantedConnectionGoneError";
  }
}

class ConnectionNotFoundError extends Error {
  code = "connection_not_found";
  param = "connection_id";
}

/**
 * Look up the owner-facing display name for a pinned connector-instance
 * binding. Returns `null` when the runtime cannot pin a non-placeholder
 * label without guessing; callers MUST omit `display_name` on the response
 * in that case so the wire never carries the storage-layer placeholder
 * ("legacy", "default_account", or the connector_id default).
 */
export async function lookupConnectionDisplayName(
  connectorInstanceId: unknown,
  connectorId: string | null | undefined
): Promise<string | null> {
  if (typeof connectorInstanceId !== "string" || !connectorInstanceId) {
    return null;
  }
  const store = isPostgresStorageBackend()
    ? createPostgresConnectorInstanceStore()
    : createSqliteConnectorInstanceStore();
  try {
    const instance = await store.get(connectorInstanceId);
    if (!instance) {
      return null;
    }
    return projectPinnedConnectionDisplayName(instance, connectorInstanceId, connectorId);
  } catch {
    return null;
  }
}

/**
 * Resolve `{ connectionId, displayName? }` for a single pinned binding.
 * Returns `null` for empty bindings so callers can short-circuit without a
 * store roundtrip.
 */
export async function resolveRecordIdentityForBinding(
  connectorInstanceId: string | null | undefined,
  connectorId: string | null | undefined
): Promise<{ connectionId: string; displayName?: string } | null> {
  if (!connectorInstanceId) {
    return null;
  }
  const displayName = await lookupConnectionDisplayName(connectorInstanceId, connectorId);
  const identity: { connectionId: string; displayName?: string } = { connectionId: connectorInstanceId };
  if (displayName) {
    identity.displayName = displayName;
  }
  return identity;
}

/**
 * Resolve display names for many `(connectorInstanceId, connectorId)`
 * bindings at once. Returns a `Map<connectorInstanceId, displayName>` where
 * placeholder labels are omitted (no entry rather than null/empty string).
 *
 * Search snapshots commonly carry results from multiple bindings; this lets
 * the snapshot builder cache one lookup per binding instead of one per hit.
 */
export async function resolveDisplayNamesForBindings(
  bindings: readonly BindingInput[] | null | undefined
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!bindings || bindings.length === 0) {
    return out;
  }
  const seen = new Set<string>();
  const unique: Array<{ connectorId: string | null; connectorInstanceId: string }> = [];
  for (const binding of bindings) {
    const cii = binding?.connectorInstanceId;
    if (typeof cii !== "string" || !cii || seen.has(cii)) {
      continue;
    }
    seen.add(cii);
    unique.push({ connectorId: binding.connectorId || null, connectorInstanceId: cii });
  }
  await Promise.all(
    unique.map(async ({ connectorInstanceId, connectorId }) => {
      const displayName = await lookupConnectionDisplayName(connectorInstanceId, connectorId);
      if (displayName) {
        out.set(connectorInstanceId, displayName);
      }
    })
  );
  return out;
}

/**
 * Resolve each distinct `connectorInstanceId` among `bindings` to its
 * canonical connector-instance id, for surfaces (lexical/semantic search)
 * that attribute a hit to a raw connector_instance_id today and must instead
 * report the canonical identity for a grouped fragment. One bounded owner
 * group preload per call (never a per-row DB round trip), mirroring
 * `resolveDisplayNamesForBindings`'s dedup-then-batch shape. Ungrouped ids
 * resolve to themselves (the resolver's identity-function guarantee).
 */
export async function resolveCanonicalConnectorInstanceIdsForBindings({
  ownerSubjectId,
  connectorInstanceIds,
}: {
  ownerSubjectId: string;
  connectorInstanceIds: readonly (string | null | undefined)[];
}): Promise<Map<string, string>> {
  const distinct = [
    ...new Set(connectorInstanceIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
  ];
  const out = new Map<string, string>();
  if (distinct.length === 0) {
    return out;
  }
  const groups = isPostgresStorageBackend()
    ? await loadOwnerConnectorInstanceGroupsPostgres(ownerSubjectId)
    : loadOwnerConnectorInstanceGroupsSqlite(ownerSubjectId);
  for (const id of distinct) {
    out.set(id, resolveCanonicalConnectorInstanceId(id, groups));
  }
  return out;
}

/**
 * Typed error emitted by record-detail / blob-read when an addressed
 * identifier resolves to more than one connection under the caller's grant.
 *
 * The error envelope carries `available_connections: [{ connection_id,
 * display_name? }]` so the client can recover without an extra round trip.
 *
 * Spec: openspec/changes/expose-connection-identity-on-public-read/
 *       specs/reference-implementation-architecture/spec.md
 *       (#"Identifier-ambiguous reads SHALL emit a typed
 *         ambiguous-connection error")
 */
export class AmbiguousConnectionError extends Error {
  available_connections: ConnectionWireBinding[];
  code = "ambiguous_connection";
  retry_with = "connection_id";

  constructor(message: string, availableConnections: readonly ConnectionWireBinding[] | null | undefined) {
    super(message);
    this.name = "AmbiguousConnectionError";
    this.available_connections = Array.isArray(availableConnections)
      ? availableConnections.map((c) => ({
          connection_id: c.connection_id,
          ...(c.display_name ? { display_name: c.display_name } : {}),
        }))
      : [];
  }
}

function getStore() {
  return isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
}

/** The stored facts that decide which connections a read reaches. None of them depends on the stream being read. */
export interface ConnectionReads {
  get(connectorInstanceId: string): Promise<ConnectorInstance | null>;
  hasSeveralPeople(): Promise<boolean>;
  listByOwner(person: PersonScope): Promise<ConnectorInstance[]>;
}

const DIRECT_CONNECTION_READS: ConnectionReads = {
  get: async (connectorInstanceId) => getStore().get(connectorInstanceId),
  hasSeveralPeople: async () => installHasSeveralPeople(),
  listByOwner: async (person) => getStore().listByOwner(requirePersonScope(person).personId),
};

function once<T>(answers: Map<string, T>, key: string, read: () => T): T {
  const answer = answers.get(key) ?? read();
  answers.set(key, answer);
  return answer;
}

/**
 * `ConnectionReads` that asks the database each question once. Make a new one for each request: the answers, a failure
 * too, hold for its lifetime. Each stream's permission is still decided on its own; only the facts are shared.
 */
export function connectionReadsForOneRequest(): ConnectionReads {
  const connections = new Map<string, ReturnType<ConnectionReads["get"]>>();
  const owned = new Map<string, ReturnType<ConnectionReads["listByOwner"]>>();
  let severalPeople: Promise<boolean> | undefined;
  return {
    get: (connectorInstanceId) => once(connections, connectorInstanceId, () => DIRECT_CONNECTION_READS.get(connectorInstanceId)),
    hasSeveralPeople: () => (severalPeople ??= DIRECT_CONNECTION_READS.hasSeveralPeople()),
    listByOwner: (person) =>
      once(owned, requirePersonScope(person).personId, () => DIRECT_CONNECTION_READS.listByOwner(person)),
  };
}

/**
 * Project a store instance row to the wire `connection` envelope used by
 * `available_connections` in the typed `ambiguous_connection` error.
 */
export function projectBindingForWire(
  instance: Pick<ActiveBinding, "connectorId" | "connectorInstanceId" | "displayName"> | null | undefined
): ConnectionWireBinding | null {
  if (!instance?.connectorInstanceId) {
    return null;
  }
  const displayName = projectStorageDisplayName(instance.displayName, {
    connectorId: instance.connectorId || null,
    connectorInstanceId: instance.connectorInstanceId,
  });
  const out: ConnectionWireBinding = { connection_id: instance.connectorInstanceId };
  if (displayName) {
    out.display_name = displayName;
  }
  return out;
}

/**
 * List all active connector_instances for a connector under an owner. Awaits
 * an async-or-sync store result so callers can use one shape regardless of
 * SQLite vs Postgres backend.
 *
 * Deliberately does NOT canonicalize `connectorInstanceId` here: every
 * binding this returns still points at a REAL, independently-indexed
 * storage binding (its own lexical/semantic index rows, its own record
 * rows) that a caller must query as-is — collapsing a fragment's id to its
 * canonical sibling's id at this enumeration step would make the fan-in
 * plan query the canonical binding's storage twice (once for the real
 * canonical entry, once for the rewritten fragment) while never reading the
 * fragment's own indexed content. Callers that need canonical-identity
 * ATTRIBUTION on their output (not on which storage they read) resolve it
 * at their own result-shaping boundary instead — see
 * `resolveCanonicalConnectorInstanceIdsForBindings` and its call sites in
 * `server/search.ts` / `server/search-semantic.ts` (`buildSnapshot`), which
 * rewrite each HIT's `connectorInstanceId` after the real per-binding query
 * already ran.
 */
export async function listActiveBindingsForGrant({
  ownerSubjectId,
  connectorId,
}: {
  ownerSubjectId: string | null | undefined;
  connectorId: string | null | undefined;
}): Promise<ActiveBinding[]> {
  if (!(ownerSubjectId && connectorId)) {
    return [];
  }
  const store = getStore();
  const rows = await Promise.resolve(store.listActiveByConnector(ownerSubjectId, connectorId));
  return Array.isArray(rows) ? rows : [];
}

/**
 * Of one owner's connections, those of these connectors whose saved records can
 * be read, paused and disconnected ones too (`isReadableConnection`).
 * For the owner's own records only: what can be synced, controlled or granted
 * anew is `listActiveBindingsForGrant`.
 */
export function readableConnections(
  ownedConnections: readonly ConnectorInstance[],
  connectorIds: readonly string[]
): ConnectorInstance[] {
  return ownedConnections.filter(
    (connection) => connectorIds.includes(connection.connectorId) && isReadableConnection(connection)
  );
}

/** `readableConnections` of one connector, for a person. */
export async function listReadableConnections(
  person: PersonScope,
  connectorId: string,
  reads: ConnectionReads = DIRECT_CONNECTION_READS
): Promise<ConnectorInstance[]> {
  return readableConnections(await reads.listByOwner(person), [connectorId]);
}

/**
 * Resolve the set of bindings to read across for a grant-authorized public
 * read.
 *
 * Inputs:
 *   - `ownerSubjectId`: owner subject backing the grant.
 *   - `connectorId`: connector_id from the grant's storage binding.
 *   - `connectorInstanceIdHint`: the previously-pinned single binding
 *     (today's `grant_storage_binding.connector_instance_id` or the
 *     namespace resolver's first pick). When the runtime can fan in across
 *     many connections the hint is ignored unless explicitly requested.
 *   - `requestConnectionId`: canonical `connection_id` filter parsed from
 *     the request (or its deprecated `connector_instance_id` alias).
 *   - `authorizedInstanceIds`: the closed grant stream's non-empty
 *     `instance_ids` authority. This is the upper bound for every client
 *     read; request-time selectors may only narrow it.
 *
 * Returns `{ bindings: [...], warnings: [...] }`. The closed grant ids are
 * the most a read can reach: current instance rows cannot widen that set. On
 * a server that has had people (the fact server/person-scope.ts reads) they
 * narrow it to the connections the person still owns: an id that another owner
 * id now holds (one that names no person, or another person) is read for no
 * one. On a server that has only ever had one person, every id the grant
 * names is that person's, as before.
 *
 * An id the read needs of which nothing is stored, neither the connection nor
 * a record (the owner deleted the connection), fails the read with
 * `grant_invalid` (Core, "Introspection": a binding that names no stored
 * instance), so an app is told that its access no longer holds instead of
 * being shown an empty or shortened answer. A read needs every id it names, or
 * only the one it selects. A revoked connection keeps its row and its records,
 * so it is not a deleted connection; nor is a lost row that left archived
 * records, on a server that has only ever had one person. With several people
 * such records name no owner, and the read is refused, not shortened.
 */
export async function resolveFanInBindings({
  ownerSubjectId,
  connectorId,
  connectorInstanceIdHint: _connectorInstanceIdHint = null,
  reads = DIRECT_CONNECTION_READS,
  requestConnectionId = null,
  authorizedInstanceIds,
}: {
  authorizedInstanceIds: readonly string[];
  connectorId: string | null | undefined;
  connectorInstanceIdHint?: string | null;
  ownerSubjectId: string | null | undefined;
  reads?: ConnectionReads | undefined;
  requestConnectionId?: string | null;
}): Promise<{
  bindings: Array<ActiveBinding | { connectorId: string; connectorInstanceId: string; displayName: null }>;
  warnings: ConnectionWarning[];
}> {
  const warnings: ConnectionWarning[] = [];
  if (!connectorId) {
    return { bindings: [], warnings };
  }

  if (!Array.isArray(authorizedInstanceIds) || authorizedInstanceIds.length === 0) {
    throw new ConnectionNotFoundError("The grant does not authorize any source instances for this stream.");
  }

  // The shared rule (installHasSeveralPeople): two or more people rows, kept for removed people. Once true, a read
  // must name the person it is for; one that names no person reads nothing.
  const hasHadPeople = await reads.hasSeveralPeople();
  if (hasHadPeople && ownerSubjectId == null) {
    return { bindings: [], warnings };
  }
  const owned = await Promise.all(
    [...new Set(authorizedInstanceIds)].map(async (connectorInstanceId) => {
      const instance = await reads.get(connectorInstanceId);
      if (!instance) {
        if (requestConnectionId && requestConnectionId !== connectorInstanceId) {
          return null;
        }
        // With several people, records whose row is lost can no longer be shown to be this person's.
        if (hasHadPeople || !(await connectionHasStoredRecords(connectorInstanceId, systemScope("whether a connection a grant names was deleted")))) {
          throw new GrantedConnectionGoneError();
        }
        return { connectorId, connectorInstanceId, displayName: await lookupConnectionDisplayName(connectorInstanceId, connectorId) };
      }
      if (hasHadPeople && instance.ownerSubjectId !== ownerSubjectId) {
        return null;
      }
      return {
        connectorId,
        connectorInstanceId,
        displayName: projectPinnedConnectionDisplayName(instance, connectorInstanceId, connectorId),
      };
    })
  );
  let candidates = owned.filter((row): row is NonNullable<typeof row> => row !== null);

  // Narrow further by request-time `connection_id` (canonical or alias).
  if (requestConnectionId) {
    const narrowed = candidates.filter((row) => row.connectorInstanceId === requestConnectionId);
    if (narrowed.length === 0) {
      const err = new ConnectionNotFoundError(
        `connection_id '${requestConnectionId}' is not addressable under this grant.`
      );
      throw err;
    }
    candidates = narrowed;
  }

  return {
    bindings: candidates.map((row) => ({
      connectorId: row.connectorId,
      connectorInstanceId: row.connectorInstanceId,
      displayName: row.displayName,
    })),
    warnings,
  };
}

/**
 * Enumerate every readable owner binding for a list of connectors.
 *
 * Used by the search fan-in path so owner-mode search fans across each
 * connector's bindings (e.g. two Gmail accounts) rather than picking a
 * single default. Returns `[{ connectorId, connectorInstanceId, displayName? }, ...]`
 * with placeholder display names suppressed (consistent with
 * `projectBindingForWire`).
 */
export async function listReadableOwnerBindingsForConnectors({
  ownerSubjectId,
  connectorIds,
}: {
  ownerSubjectId: string | null | undefined;
  connectorIds: readonly string[] | null | undefined;
}): Promise<Array<{ connectorId: string; connectorInstanceId: string; displayName?: string }>> {
  if (!(ownerSubjectId && Array.isArray(connectorIds)) || connectorIds.length === 0) {
    return [];
  }
  const readable = readableConnections(await getStore().listByOwner(ownerSubjectId), connectorIds);
  const out: Array<{ connectorId: string; connectorInstanceId: string; displayName?: string }> = [];
  for (const connectorId of connectorIds) {
    for (const row of readable.filter((binding) => binding.connectorId === connectorId)) {
      const projected = projectBindingForWire(row);
      const entry: { connectorId: string; connectorInstanceId: string; displayName?: string } = {
        connectorId,
        connectorInstanceId: row.connectorInstanceId,
      };
      if (projected?.display_name) {
        entry.displayName = projected.display_name;
      }
      out.push(entry);
    }
  }
  return out;
}

/**
 * Enumerate the granted connections visible to the caller for a given stream
 * under one connector. Returns `[{ connection_id, display_name? }, ...]`
 * ordered by created_at ASC (the listing order from the store).
 *
 * Inputs:
 *   - `ownerSubjectId`: owner subject backing the grant.
 *   - `connectorId`: connector_id from the storage binding.
 *   - `authorizedInstanceIds`: per-stream `grant.streams[].instance_ids`
 *     authority. When present, the result is the frozen ids the grant's read
 *     returns (`resolveFanInBindings`, the same rule and inputs), so discovery
 *     never offers a connection the read then refuses; current instance rows
 *     may enrich display names.
 *
 * Used by `GET /v1/schema` to advertise the discoverable set of connections
 * per stream so grant-authorized clients can call subsequent reads with an
 * explicit `connection_id` without trial-and-error.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 *       (#"`/v1/schema` SHALL be the canonical public read capability document")
 */
export async function listGrantedConnectionsForStream({
  ownerSubjectId,
  connectorId,
  authorizedInstanceIds = null,
}: {
  authorizedInstanceIds?: readonly string[] | null;
  ownerSubjectId: string | null | undefined;
  connectorId: string | null | undefined;
}): Promise<ConnectionWireBinding[]> {
  if (!(ownerSubjectId && connectorId)) {
    return [];
  }
  if (authorizedInstanceIds) {
    if (authorizedInstanceIds.length === 0) {
      return [];
    }
    const { bindings } = await resolveFanInBindings({ authorizedInstanceIds, connectorId, ownerSubjectId });
    const readable = new Set(bindings.map((binding) => binding.connectorInstanceId));
    const identities = await Promise.all(
      [...new Set(authorizedInstanceIds)].filter((connectorInstanceId) => readable.has(connectorInstanceId)).map((connectorInstanceId) =>
        resolveRecordIdentityForBinding(connectorInstanceId, connectorId)
      )
    );
    return identities
      .filter((identity): identity is { connectionId: string; displayName?: string } => identity !== null)
      .map((identity) => ({
        connection_id: identity.connectionId,
        ...(identity.displayName ? { display_name: identity.displayName } : {}),
      }));
  }
  return readableConnections(await getStore().listByOwner(ownerSubjectId), [connectorId])
    .map((row) =>
      projectBindingForWire({
        connectorId: row.connectorId,
        connectorInstanceId: row.connectorInstanceId,
        displayName: row.displayName,
      })
    )
    .filter((binding): binding is ConnectionWireBinding => binding !== null);
}

/**
 * Convenience: resolve the request-time `connection_id` (canonical or
 * deprecated alias) and combine with the grant-scope constraint into the
 * final `bindings` list to read from.
 *
 * Throws `invalid_argument` when both `connection_id` and the deprecated
 * `connector_instance_id` alias are sent with conflicting values; throws
 * `connection_not_found` when the requested or grant-pinned identity is
 * not active under the owner's connector.
 */
export async function resolveRequestBindings({
  ownerSubjectId,
  connectorId,
  connectorInstanceIdHint = null,
  reads,
  requestParams = {},
  authorizedInstanceIds,
}: {
  authorizedInstanceIds: readonly string[];
  connectorId: string | null | undefined;
  connectorInstanceIdHint?: string | null;
  ownerSubjectId: string | null | undefined;
  reads?: ConnectionReads | undefined;
  requestParams?: Record<string, unknown>;
}) {
  const { connectionId: requestConnectionId, warnings: aliasWarnings } = resolveRequestConnectionId(requestParams);
  const { bindings, warnings } = await resolveFanInBindings({
    authorizedInstanceIds,
    connectorId,
    connectorInstanceIdHint,
    ownerSubjectId,
    reads,
    requestConnectionId,
  });
  return {
    bindings,
    requestConnectionId,
    warnings: [...aliasWarnings, ...warnings],
  };
}
