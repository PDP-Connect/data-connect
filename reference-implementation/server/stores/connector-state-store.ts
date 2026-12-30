// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// ConnectorStateStore — production storage interface for owner- and
// grant-scoped connector sync state.
//
// Hides the (connector_state, grant_connector_state) table split and the
// JSON-encoded `state_json` column behind a small semantic surface. Callers
// hand in a scope and a stream-keyed map; they never see raw rows, prepared
// statements, table names, or the registered `referenceQueries.*` keys.
//
// The SQLite-backed implementation preserves the current
// `getSyncState`/`putSyncState` behavior verbatim:
//   - Owner-scoped state is keyed by `(connector_instance_id, stream)`;
//     grant-scoped state is keyed by `(grant_id, connector_instance_id, stream)`.
//   - Reads narrow to `allowedStreams` without deleting unmatched rows.
//   - The projection's `updated_at` is the max `updated_at` across all
//     surfaced streams; null when no rows match.
//
// This module deliberately does NOT touch records, disclosure spine,
// blobs, or any non-state surface. Records/search/spine extraction is a
// separate gate per design.md.

import type { StateChangesPart } from "@pdpp/collector-runtime/state-changes";
import { allowUnboundedReadAcknowledged, execOn, getOneOn, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { storableText } from "../../lib/storable-text.ts";
import { assertPostgresConnectionOwnerMayWrite, assertSqliteConnectionOwnerMayWrite } from "../connector-instance-admission.ts";
import { getDb } from "../db.ts";
import {
  getStorageBackendKind,
  isPostgresStorageBackend,
  postgresStoreOperations,
  type PostgresTransactionClient as StoreClient,
} from "../postgres-storage.ts";
import {
  advancePostgresCollectionRevisionInTransaction,
  advanceSqliteCollectionRevisionInTransaction,
} from "./collection-revision-store.ts";
import { COLLECTION_SCOPE_STATE_KEY, handlesMovedStartDate, startDateMovesBack } from "../local-collection-scope.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { nowIso, zoneStoredUtcTimestamp } from "../utc-timestamp.ts";
import {
  applyPostgresStateChanges,
  applySqliteStateChanges,
  type StateChangesAnswer,
  type StateChangesConnection,
  type StateChangesOutcome,
  stateVersion,
} from "./connector-state-changes.ts";
import { assertActiveEnrollmentTarget } from "../enrollment-target.ts";
import { assertNoActiveRun, removePostgresPositions } from "./moved-start-date.ts";

export interface ConnectorStateScope {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly grantId?: string | null;
  /** Whose connection it is. A write that moves the start date back is refused without it. */
  readonly person?: PersonScope;
  /** What must be won for this write to count, such as a code that works once. */
  readonly claim?: StateWriteClaim;
}

/** Runs first, in the transaction of the write. When it answers false, nothing is written. */
export interface StateWriteClaim {
  /** A pending code can supply an explicit limit or initialize a missing one. */
  readonly enrollmentScope?: "declare" | "initialize";
  readonly lockPostgres: (client: PostgresTransactionClient, person: PersonScope) => Promise<boolean>;
  readonly postgres: (client: PostgresTransactionClient) => Promise<boolean>;
  readonly sqlite: () => boolean;
}

/** Another caller won the claim of this write first. Nothing was written. */
export class StateWriteNotClaimedError extends Error {
  readonly code = "state_write_not_claimed";

  constructor() {
    super("Another request made this change first");
    this.name = "StateWriteNotClaimedError";
  }
}

export interface ConnectorStateReadOptions {
  readonly allowedStreams?: Iterable<string> | null;
  /** Also answer `state_version`: what a state change made from this read names as its base. Owner-scoped state only. */
  readonly withVersion?: boolean;
}

export type ConnectorStateMap = Readonly<Record<string, unknown>>;

export interface ConnectorStateProjection {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly grant_id: string | null;
  readonly object: "stream_state";
  readonly state: ConnectorStateMap;
  readonly state_version?: string;
  readonly updated_at: string | null;
}

export interface ConnectorStateStore {
  getState: (scope: ConnectorStateScope, options?: ConnectorStateReadOptions) => Promise<ConnectorStateProjection>;
  /**
   * Write the given streams. Writing an earlier start date, or none, over the one stored also removes the
   * connection's positions, in the same transaction: the next run reads from the start. That is refused with
   * `connection_run_active` while a run is active, because the run would save its old positions back. A connector
   * whose manifest says it handles a moved start date keeps its positions, and is not refused.
   */
  putState: (scope: ConnectorStateScope, stateByStream: ConnectorStateMap) => Promise<ConnectorStateProjection>;
  /**
   * Take one part of a change to the owner-scoped state. With the last part, all of them apply at once. Throws
   * `StateChangedError` when the state is not the one the change was made from, and `StateOperationError` when an
   * operation cannot apply; in both cases no part is kept.
   */
  putStateChanges: (connection: StateChangesConnection, change: StateChangesPart) => Promise<StateChangesAnswer>;
}

function settled(outcome: StateChangesOutcome): StateChangesAnswer {
  if (outcome instanceof Error) {
    throw outcome;
  }
  return outcome;
}

interface SyncStateRow {
  readonly collection_revision?: unknown;
  readonly manifest_generation?: number;
  readonly state_json: string;
  readonly stream: string;
  readonly updated_at: string;
}

interface PostgresTransactionClient {
  query: (
    sql: string,
    params: readonly unknown[]
  ) => Promise<{
    readonly rowCount?: number | null;
    readonly rows: readonly {
      readonly status?: string;
      readonly manifest?: unknown;
      readonly manifest_generation?: number;
      readonly run_id?: string;
      readonly state_json?: unknown;
    }[];
  }>;
}

interface SqliteTransactionHandle {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    run: (...params: unknown[]) => unknown;
  };
}

export interface ConnectorStateDeltaTransactionHooks {
  readonly afterStateWrite?: (stream: string) => Promise<void> | void;
  /** Collection revision the caller assigned to this transaction; stamped on every row it writes. */
  readonly collectionRevision?: number | null;
}

/**
 * A write that touches a connector stream is a state commit and gets a
 * collection revision. The server's own `$`-prefixed rows (declared and
 * measured scope) are not connector state and do not.
 */
function isCollectionStateCommit(stateByStream: ConnectorStateMap): boolean {
  return Object.keys(stateByStream).some((stream) => !stream.startsWith("$"));
}

/** Write an owner-scoped state delta on an existing SQLite transaction. */
export function putSqliteConnectorStateDeltaInTransaction(
  db: SqliteTransactionHandle,
  scope: ConnectorStateScope,
  stateByStream: ConnectorStateMap,
  updatedAt: string,
  hooks: ConnectorStateDeltaTransactionHooks = {}
): void {
  const connectorInstanceId = requireConnectorInstanceId(scope);
  assertSqliteConnectionOwnerMayWrite(db, connectorInstanceId);
  const current = getOneOn<{ manifest_generation?: number }>(
    db,
    referenceQueries.recordsSyncStateGetConnectorManifestGeneration,
    [connectorInstanceId]
  );
  const generation = Number(current?.manifest_generation ?? 0);
  for (const [stream, cursor] of Object.entries(stateByStream)) {
    execOn(db, referenceQueries.recordsSyncStateUpsertConnectorStateWithGeneration, [
      scope.connectorId,
      connectorInstanceId,
      stream,
      JSON.stringify(storableText(cursor)),
      updatedAt,
      generation,
      hooks.collectionRevision ?? null,
    ]);
    const hookResult = hooks.afterStateWrite?.(stream);
    if (hookResult instanceof Promise) {
      throw new Error("SQLite state transaction hooks must be synchronous.");
    }
  }
}

/** Write an owner-scoped state delta on an existing PostgreSQL transaction. */
export async function putPostgresConnectorStateDeltaInTransaction(
  client: PostgresTransactionClient,
  scope: ConnectorStateScope,
  stateByStream: ConnectorStateMap,
  updatedAt: string,
  hooks: ConnectorStateDeltaTransactionHooks = {}
): Promise<void> {
  const connectorInstanceId = requireConnectorInstanceId(scope);
  await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
  const current = await client.query(
    "SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = $1 FOR SHARE",
    [connectorInstanceId]
  );
  const generation = Number(current.rows[0]?.manifest_generation ?? 0);
  for (const [stream, cursor] of Object.entries(stateByStream)) {
    // biome-ignore lint/performance/noAwaitInLoops: writes and fault hooks must be ordered on one transaction client.
    await client.query(
      `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
       VALUES($1, $2, $3, $4::jsonb, $5, $6, $7)
       ON CONFLICT (connector_instance_id, stream) DO UPDATE
         SET connector_id = EXCLUDED.connector_id,
             state_json = EXCLUDED.state_json,
             updated_at = EXCLUDED.updated_at,
             manifest_generation = EXCLUDED.manifest_generation,
             collection_revision = EXCLUDED.collection_revision`,
      [
        scope.connectorId,
        connectorInstanceId,
        stream,
        JSON.stringify(storableText(cursor)),
        updatedAt,
        generation,
        hooks.collectionRevision ?? null,
      ]
    );
    await hooks.afterStateWrite?.(stream);
  }
}

function normalizeAllowedStreams(allowed: Iterable<string> | null | undefined): Set<string> | null {
  if (!allowed) {
    return null;
  }
  if (allowed instanceof Set) {
    return allowed as Set<string>;
  }
  return new Set(allowed);
}

function requireConnectorInstanceId(scope: ConnectorStateScope): string {
  const connectorInstanceId = scope.connectorInstanceId.trim();
  if (!connectorInstanceId) {
    throw new Error("connectorInstanceId is required for connector sync state.");
  }
  return connectorInstanceId;
}

// SQLite callers composing several writes must stay synchronous until BEGIN IMMEDIATE commits.
export function createSqliteConnectorStateStore(mode: "sync"): {
  getStateSync: (scope: ConnectorStateScope, options?: ConnectorStateReadOptions) => ConnectorStateProjection;
  putStateSync: (scope: ConnectorStateScope, stateByStream: ConnectorStateMap) => ConnectorStateProjection;
};
export function createSqliteConnectorStateStore(): ConnectorStateStore;
export function createSqliteConnectorStateStore(mode?: "sync") {
  function getStateSync(scope: ConnectorStateScope, options: ConnectorStateReadOptions = {}): ConnectorStateProjection {
    const { connectorId } = scope;
    const connectorInstanceId = requireConnectorInstanceId(scope);
    const grantId = scope.grantId ?? null;
    const allowedStreamSet = normalizeAllowedStreams(options.allowedStreams);

    // REVIEWED-BOUNDED: rows are one per (connector, [grant], stream); a
    // connector's manifest declares at most a few dozen streams.
    const rows = grantId
      ? allowUnboundedReadAcknowledged<SyncStateRow>(referenceQueries.recordsSyncStateListGrantConnectorState, [
          connectorId,
          connectorInstanceId,
          grantId,
        ])
      : allowUnboundedReadAcknowledged<SyncStateRow>(referenceQueries.recordsSyncStateListConnectorState, [
          connectorId,
          connectorInstanceId,
        ]);

    const state: { [stream: string]: unknown } = {};
    let updatedAt: string | null = null;
    let latestMs = -Infinity;
    for (const row of rows) {
      if (allowedStreamSet && !allowedStreamSet.has(row.stream)) {
        continue;
      }
      state[row.stream] = JSON.parse(row.state_json);
      const stamp = zoneStoredUtcTimestamp(row.updated_at);
      const ms = Date.parse(stamp);
      if (ms > latestMs) {
        latestMs = ms;
        updatedAt = stamp;
      }
    }

    return {
      connector_id: connectorId,
      connector_instance_id: connectorInstanceId,
      grant_id: grantId,
      object: "stream_state",
      state,
      ...(options.withVersion ? { state_version: stateVersion(rows) } : {}),
      updated_at: updatedAt,
    };
  }

  function putStateSync(scope: ConnectorStateScope, stateByStream: ConnectorStateMap): ConnectorStateProjection {
    const { connectorId } = scope;
    const connectorInstanceId = requireConnectorInstanceId(scope);
    const grantId = scope.grantId ?? null;
    const now = nowIso();
    writeTransaction(() => {
      if (scope.claim && !scope.claim.sqlite()) throw new StateWriteNotClaimedError();
      if (scope.claim?.enrollmentScope) {
        const row = getOneOn<{ status: string }>(getDb(), referenceQueries.connectorInstancesGetByIdForOwner, [
          connectorInstanceId, requirePersonScope(scope.person).personId,
        ]);
        assertActiveEnrollmentTarget(row?.status);
      }
      assertSqliteConnectionOwnerMayWrite(getDb(), connectorInstanceId);
      if (!grantId && Object.hasOwn(stateByStream, COLLECTION_SCOPE_STATE_KEY)) {
        const previous = getStateSync(
          { connectorId, connectorInstanceId },
          { allowedStreams: [COLLECTION_SCOPE_STATE_KEY] }
        ).state;
        if (scope.claim?.enrollmentScope === "initialize" && Object.hasOwn(previous, COLLECTION_SCOPE_STATE_KEY)) return;
        const connector = getDb().prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(connectorId) as
          | { manifest: string }
          | undefined;
        if (startDateMovesBack(previous, stateByStream) && !handlesMovedStartDate(connector?.manifest)) {
          requirePersonScope(scope.person);
          // REVIEWED-BOUNDED: one row for each connection that is syncing now.
          const activeRuns = allowUnboundedReadAcknowledged<{ connector_instance_id: string; run_id: string }>(
            referenceQueries.controllerListActiveRuns
          );
          assertNoActiveRun(activeRuns.find((run) => run.connector_instance_id === connectorInstanceId));
          execOn(getDb(), referenceQueries.controllerResetConnectorStateByInstance, [connectorInstanceId]);
        }
      }
      const advanced =
        !grantId && isCollectionStateCommit(stateByStream)
          ? advanceSqliteCollectionRevisionInTransaction(getDb(), connectorInstanceId, {
              at: now,
              event: "state_commit",
            })
          : null;
      const current = advanced
        ? { manifest_generation: advanced.manifestGeneration }
        : (getDb()
            .prepare("SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = ?")
            .get(connectorInstanceId) as { manifest_generation?: number } | undefined);
      // Legacy connector-keyed callers materialize state before their
      // compatibility connection exists. They are generation 0; a real
      // connection write always captures its durable current generation.
      const generation = Number(current?.manifest_generation ?? 0);
      for (const [stream, cursor] of Object.entries(stateByStream)) {
        if (grantId) {
          getDb()
            .prepare(
              `INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation)
             VALUES(?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(grant_id, connector_instance_id, stream) DO UPDATE SET
               connector_id = excluded.connector_id, state_json = excluded.state_json,
               updated_at = excluded.updated_at, manifest_generation = excluded.manifest_generation`
            )
            .run(grantId, connectorId, connectorInstanceId, stream, JSON.stringify(storableText(cursor)), now, generation);
          continue;
        }
        getDb()
          .prepare(
            `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
           VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
             connector_id = excluded.connector_id, state_json = excluded.state_json,
             updated_at = excluded.updated_at, manifest_generation = excluded.manifest_generation,
             collection_revision = excluded.collection_revision`
          )
          .run(
            connectorId,
            connectorInstanceId,
            stream,
            JSON.stringify(storableText(cursor)),
            now,
            generation,
            advanced?.revision ?? null
          );
      }
    });

    return getStateSync({ connectorId, connectorInstanceId, grantId });
  }

  if (mode === "sync") return { getStateSync, putStateSync };
  const store: ConnectorStateStore = {
    getState: (scope, options) => Promise.resolve(getStateSync(scope, options)),
    putState: async (scope, stateByStream) => putStateSync(scope, stateByStream),
    putStateChanges: async (connection, change) =>
      settled(
        writeTransaction(() =>
          applySqliteStateChanges(getDb(), connection, change, {
            read: () => ({ ...getStateSync(connection).state }),
            write: (streams, collectionRevision) =>
              putSqliteConnectorStateDeltaInTransaction(getDb(), connection, streams, nowIso(), { collectionRevision }),
          })
        )
      ),
  };
  return store;
}

export function createPostgresConnectorStateStore(transaction?: StoreClient): ConnectorStateStore {
  const { postgresQuery, withPostgresTransaction } = postgresStoreOperations(transaction);
  async function getState(
    scope: ConnectorStateScope,
    options: ConnectorStateReadOptions = {},
    query: (sql: string, params: unknown[]) => Promise<{ rows: readonly unknown[] }> = postgresQuery
  ): Promise<ConnectorStateProjection> {
    const { connectorId } = scope;
    const connectorInstanceId = requireConnectorInstanceId(scope);
    const grantId = scope.grantId ?? null;
    const allowedStreamSet = normalizeAllowedStreams(options.allowedStreams);
    const result = grantId
      ? await query(
          `SELECT stream, state_json, updated_at
           FROM grant_connector_state
           WHERE connector_id = $1 AND connector_instance_id = $2 AND grant_id = $3
           ORDER BY stream`,
          [connectorId, connectorInstanceId, grantId]
        )
      : await query(
          `SELECT stream, state_json, updated_at, collection_revision::text AS collection_revision
           FROM connector_state
           WHERE connector_id = $1 AND connector_instance_id = $2
             AND stream NOT LIKE '$changes/%' AND stream <> '$last_changes'
           ORDER BY stream`,
          [connectorId, connectorInstanceId]
        );

    const state: { [stream: string]: unknown } = {};
    let updatedAt: string | null = null;
    let latestMs = -Infinity;
    for (const row of result.rows as Array<{ stream: string; state_json: unknown; updated_at: string }>) {
      if (allowedStreamSet && !allowedStreamSet.has(row.stream)) {
        continue;
      }
      state[row.stream] = row.state_json;
      const stamp = zoneStoredUtcTimestamp(row.updated_at);
      const ms = Date.parse(stamp);
      if (ms > latestMs) {
        latestMs = ms;
        updatedAt = stamp;
      }
    }

    return {
      connector_id: connectorId,
      connector_instance_id: connectorInstanceId,
      grant_id: grantId,
      object: "stream_state",
      state,
      ...(options.withVersion ? { state_version: stateVersion(result.rows as SyncStateRow[]) } : {}),
      updated_at: updatedAt,
    };
  }

  return {
    getState: (scope, options) => getState(scope, options),
    async putStateChanges(connection, change) {
      return settled(
        await withPostgresTransaction((client) =>
          applyPostgresStateChanges(client, connection, change, {
            read: async () => ({ ...(await getState(connection, {}, (sql, params) => client.query(sql, params))).state }),
            write: (streams, collectionRevision) =>
              putPostgresConnectorStateDeltaInTransaction(client, connection, streams, nowIso(), { collectionRevision }),
          })
        )
      );
    },
    async putState(scope, stateByStream) {
      const { connectorId } = scope;
      const connectorInstanceId = requireConnectorInstanceId(scope);
      const grantId = scope.grantId ?? null;
      const now = nowIso();
      await withPostgresTransaction(async (client: PostgresTransactionClient) => {
        // Ending a person's access locks the owner before revoking codes. A code's device_id
        // foreign key locks the device, so reserve the code, lock the source, then spend it.
        await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
        if (scope.claim && !(await scope.claim.lockPostgres(client, requirePersonScope(scope.person)))) {
          throw new StateWriteNotClaimedError();
        }
        if (scope.claim?.enrollmentScope) {
          const row = await client.query(
            "SELECT status FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $2 FOR UPDATE",
            [connectorInstanceId, requirePersonScope(scope.person).personId]
          );
          assertActiveEnrollmentTarget(row.rows[0]?.status);
        }
        if (scope.claim && !(await scope.claim.postgres(client))) throw new StateWriteNotClaimedError();
        if (!grantId && Object.hasOwn(stateByStream, COLLECTION_SCOPE_STATE_KEY)) {
          const previous = await getState(
            { connectorId, connectorInstanceId },
            { allowedStreams: [COLLECTION_SCOPE_STATE_KEY] },
            (sql, params) => client.query(sql, params)
          );
          if (scope.claim?.enrollmentScope === "initialize" && Object.hasOwn(previous.state, COLLECTION_SCOPE_STATE_KEY)) return;
          const connector = await client.query("SELECT manifest FROM connectors WHERE connector_id = $1", [connectorId]);
          if (
            startDateMovesBack(previous.state, stateByStream) &&
            !handlesMovedStartDate(connector.rows[0]?.manifest)
          ) {
            await removePostgresPositions(client, requirePersonScope(scope.person), connectorInstanceId);
          }
        }
        // The revision UPDATE takes the connection row lock itself, so this
        // transaction never upgrades a FOR SHARE lock to a write lock.
        const advanced =
          !grantId && isCollectionStateCommit(stateByStream)
            ? await advancePostgresCollectionRevisionInTransaction(client, connectorInstanceId, {
                at: now,
                event: "state_commit",
              })
            : null;
        const current = advanced
          ? { rows: [{ manifest_generation: advanced.manifestGeneration }] }
          : await client.query(
              "SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = $1 FOR SHARE",
              [connectorInstanceId]
            );
        const generation = Number(current.rows[0]?.manifest_generation ?? 0);
        for (const [stream, cursor] of Object.entries(stateByStream)) {
          if (grantId) {
            // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
            await client.query(
              `INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation)
             VALUES($1, $2, $3, $4, $5::jsonb, $6, $7)
             ON CONFLICT (grant_id, connector_instance_id, stream) DO UPDATE
               SET connector_id = EXCLUDED.connector_id,
                   state_json = EXCLUDED.state_json,
                   updated_at = EXCLUDED.updated_at, manifest_generation = EXCLUDED.manifest_generation`,
              [grantId, connectorId, connectorInstanceId, stream, JSON.stringify(storableText(cursor)), now, generation]
            );
            continue;
          }
          await client.query(
            `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
           VALUES($1, $2, $3, $4::jsonb, $5, $6, $7)
           ON CONFLICT (connector_instance_id, stream) DO UPDATE
             SET connector_id = EXCLUDED.connector_id,
                 state_json = EXCLUDED.state_json,
                 updated_at = EXCLUDED.updated_at, manifest_generation = EXCLUDED.manifest_generation,
                 collection_revision = EXCLUDED.collection_revision`,
            [
              connectorId,
              connectorInstanceId,
              stream,
              JSON.stringify(storableText(cursor)),
              now,
              generation,
              advanced?.revision ?? null,
            ]
          );
        }
      });
      return getState({ connectorId, connectorInstanceId, grantId });
    },
  };
}

export function createConnectorStateStore(): ConnectorStateStore {
  return isPostgresStorageBackend() ? createPostgresConnectorStateStore() : createSqliteConnectorStateStore();
}

let defaultStore: ConnectorStateStore | null = null;
let defaultStoreBackend: string | null = null;

export function getDefaultConnectorStateStore(): ConnectorStateStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultStoreBackend !== backend) {
    defaultStore = createConnectorStateStore();
    defaultStoreBackend = backend;
  }
  return defaultStore;
}
