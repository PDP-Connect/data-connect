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

import { allowUnboundedReadAcknowledged, execOn, getOneOn, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { assertPostgresConnectionOwnerMayWrite, assertSqliteConnectionOwnerMayWrite } from "../connector-instance-admission.ts";
import { getDb } from "../db.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  sqlitePersonConnectionFilter,
} from "../person-scope.ts";
import {
  getStorageBackendKind,
  isPostgresStorageBackend,
  postgresQuery,
  withPostgresTransaction,
} from "../postgres-storage.ts";
import {
  advancePostgresCollectionRevisionInTransaction,
  advanceSqliteCollectionRevisionInTransaction,
} from "./collection-revision-store.ts";

export interface ConnectorStateScope {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly grantId?: string | null;
}

export interface ConnectorStateReadOptions {
  readonly allowedStreams?: Iterable<string> | null;
}

export type ConnectorStateMap = Readonly<Record<string, unknown>>;

export interface ConnectorStateProjection {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly grant_id: string | null;
  readonly object: "stream_state";
  readonly state: ConnectorStateMap;
  readonly updated_at: string | null;
}

export interface ConnectorStateStore {
  getState: (personScope: PersonScope, scope: ConnectorStateScope, options?: ConnectorStateReadOptions) => Promise<ConnectorStateProjection>;
  putState: (personScope: PersonScope, scope: ConnectorStateScope, stateByStream: ConnectorStateMap) => Promise<ConnectorStateProjection>;
}

interface SyncStateRow {
  readonly manifest_generation?: number;
  readonly state_json: string;
  readonly stream: string;
  readonly updated_at: string;
}

interface PostgresTransactionClient {
  query: (
    sql: string,
    params: readonly unknown[]
  ) => Promise<{ readonly rows: readonly { readonly manifest_generation?: number }[] }>;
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
  personScope: PersonScope,
  db: SqliteTransactionHandle,
  scope: ConnectorStateScope,
  stateByStream: ConnectorStateMap,
  updatedAt: string,
  hooks: ConnectorStateDeltaTransactionHooks = {}
): void {
  requirePersonScope(personScope);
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
      JSON.stringify(cursor),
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
  personScope: PersonScope,
  client: PostgresTransactionClient,
  scope: ConnectorStateScope,
  stateByStream: ConnectorStateMap,
  updatedAt: string,
  hooks: ConnectorStateDeltaTransactionHooks = {}
): Promise<void> {
  requirePersonScope(personScope);
  const connectorInstanceId = requireConnectorInstanceId(scope);
  await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
  const manifestFilter = postgresPersonConnectionFilter(personScope, 2);
  const current = await client.query(
    `SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = $1 AND ${manifestFilter.sql} FOR SHARE`,
    [connectorInstanceId, manifestFilter.param]
  );
  if (!current.rows[0]) {
    throw new Error(`connector-state write blocked by person scope connector_instance_id=${connectorInstanceId}`);
  }
  const generation = Number(current.rows[0]?.manifest_generation ?? 0);
  for (const [stream, cursor] of Object.entries(stateByStream)) {
    const insertFilter = postgresPersonConnectionFilter(personScope, 8, "$2");
    // biome-ignore lint/performance/noAwaitInLoops: writes and fault hooks must be ordered on one transaction client.
    const inserted = await client.query(
      `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
       SELECT $1, $2, $3, $4::jsonb, $5, $6, $7 WHERE ${insertFilter.sql}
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
        JSON.stringify(cursor),
        updatedAt,
        generation,
        hooks.collectionRevision ?? null,
        insertFilter.param,
      ]
    );
    if ((inserted as { rowCount?: number | null }).rowCount === 0) {
      throw new Error(`connector-state upsert blocked by person scope connector_instance_id=${connectorInstanceId}`);
    }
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

export function createSqliteConnectorStateStore(): ConnectorStateStore {
  function getStateSync(personScope: PersonScope, scope: ConnectorStateScope, options: ConnectorStateReadOptions = {}): ConnectorStateProjection {
    requirePersonScope(personScope);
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
    for (const row of rows) {
      if (allowedStreamSet && !allowedStreamSet.has(row.stream)) {
        continue;
      }
      state[row.stream] = JSON.parse(row.state_json);
      if (!updatedAt || row.updated_at > updatedAt) {
        updatedAt = row.updated_at;
      }
    }

    return {
      connector_id: connectorId,
      connector_instance_id: connectorInstanceId,
      grant_id: grantId,
      object: "stream_state",
      state,
      updated_at: updatedAt,
    };
  }

  function putStateSync(personScope: PersonScope, scope: ConnectorStateScope, stateByStream: ConnectorStateMap): ConnectorStateProjection {
    requirePersonScope(personScope);
    const { connectorId } = scope;
    const connectorInstanceId = requireConnectorInstanceId(scope);
    const grantId = scope.grantId ?? null;
    const now = new Date().toISOString();
    writeTransaction(() => {
      assertSqliteConnectionOwnerMayWrite(getDb(), connectorInstanceId);
      const advanced =
        !grantId && isCollectionStateCommit(stateByStream)
          ? advanceSqliteCollectionRevisionInTransaction(personScope, getDb(), connectorInstanceId, {
              at: now,
              event: "state_commit",
            })
          : null;
      const filter = sqlitePersonConnectionFilter(personScope);
      const current = advanced
        ? { manifest_generation: advanced.manifestGeneration }
        : (getDb()
            .prepare(`SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = ? AND ${filter.sql}`)
            .get(connectorInstanceId, ...filter.binds) as { manifest_generation?: number } | undefined);
      if (!current) {
        throw new Error(`connector-state write blocked by person scope connector_instance_id=${connectorInstanceId}`);
      }
      // Legacy connector-keyed callers materialize state before their
      // compatibility connection exists. They are generation 0; a real
      // connection write always captures its durable current generation.
      const generation = Number(current?.manifest_generation ?? 0);
      for (const [stream, cursor] of Object.entries(stateByStream)) {
        if (grantId) {
          const grantFilter = sqlitePersonConnectionFilter(personScope, "?");
          const grantResult = getDb()
            .prepare(
              `INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${grantFilter.sql}
             ON CONFLICT(grant_id, connector_instance_id, stream) DO UPDATE SET
               connector_id = excluded.connector_id, state_json = excluded.state_json,
               updated_at = excluded.updated_at, manifest_generation = excluded.manifest_generation`
            )
            .run(grantId, connectorId, connectorInstanceId, stream, JSON.stringify(cursor), now, generation, connectorInstanceId, ...grantFilter.binds) as { changes: number | bigint };
          if (grantResult.changes === 0n || grantResult.changes === 0) {
            throw new Error(`grant-state upsert blocked by person scope connector_instance_id=${connectorInstanceId}`);
          }
          continue;
        }
        const stateFilter = sqlitePersonConnectionFilter(personScope, "?");
        const stateResult = getDb()
          .prepare(
            `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${stateFilter.sql}
           ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
             connector_id = excluded.connector_id, state_json = excluded.state_json,
             updated_at = excluded.updated_at, manifest_generation = excluded.manifest_generation,
             collection_revision = excluded.collection_revision`
          )
          .run(
            connectorId,
            connectorInstanceId,
            stream,
            JSON.stringify(cursor),
            now,
            generation,
            advanced?.revision ?? null,
            connectorInstanceId,
            ...stateFilter.binds
          ) as { changes: number | bigint };
        if (stateResult.changes === 0n || stateResult.changes === 0) {
          throw new Error(`connector-state upsert blocked by person scope connector_instance_id=${connectorInstanceId}`);
        }
      }
    });

    return getStateSync(personScope, { connectorId, connectorInstanceId, grantId });
  }

  return {
    getState: (personScope, scope, options) => Promise.resolve(getStateSync(personScope, scope, options)),
    putState: (personScope, scope, stateByStream) => Promise.resolve(putStateSync(personScope, scope, stateByStream)),
  };
}

export function createPostgresConnectorStateStore(): ConnectorStateStore {
  async function getState(
    personScope: PersonScope,
    scope: ConnectorStateScope,
    options: ConnectorStateReadOptions = {}
  ): Promise<ConnectorStateProjection> {
    requirePersonScope(personScope);
    const { connectorId } = scope;
    const connectorInstanceId = requireConnectorInstanceId(scope);
    const grantId = scope.grantId ?? null;
    const allowedStreamSet = normalizeAllowedStreams(options.allowedStreams);
    let result: { rows: Array<{ stream: string; state_json: unknown; updated_at: string }> };
    if (grantId) {
      const grantFilter = postgresPersonConnectionFilter(personScope, 4);
      result = await postgresQuery(
        `SELECT stream, state_json, updated_at
         FROM grant_connector_state
         WHERE connector_id = $1 AND connector_instance_id = $2 AND grant_id = $3 AND ${grantFilter.sql}
         ORDER BY stream`,
        [connectorId, connectorInstanceId, grantId, grantFilter.param]
      );
    } else {
      const stateFilter = postgresPersonConnectionFilter(personScope, 3);
      result = await postgresQuery(
        `SELECT stream, state_json, updated_at
         FROM connector_state
         WHERE connector_id = $1 AND connector_instance_id = $2 AND ${stateFilter.sql}
         ORDER BY stream`,
        [connectorId, connectorInstanceId, stateFilter.param]
      );
    }

    const state: { [stream: string]: unknown } = {};
    let updatedAt: string | null = null;
    for (const row of result.rows as Array<{ stream: string; state_json: unknown; updated_at: string }>) {
      if (allowedStreamSet && !allowedStreamSet.has(row.stream)) {
        continue;
      }
      state[row.stream] = row.state_json;
      if (!updatedAt || row.updated_at > updatedAt) {
        updatedAt = row.updated_at;
      }
    }

    return {
      connector_id: connectorId,
      connector_instance_id: connectorInstanceId,
      grant_id: grantId,
      object: "stream_state",
      state,
      updated_at: updatedAt,
    };
  }

  return {
    getState,
    async putState(personScope: PersonScope, scope, stateByStream) {
      requirePersonScope(personScope);
      const { connectorId } = scope;
      const connectorInstanceId = requireConnectorInstanceId(scope);
      const grantId = scope.grantId ?? null;
      const now = new Date().toISOString();
      await withPostgresTransaction(async (client: PostgresTransactionClient) => {
        await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
        // The revision UPDATE takes the connection row lock itself, so this
        // transaction never upgrades a FOR SHARE lock to a write lock.
        const advanced =
          !grantId && isCollectionStateCommit(stateByStream)
            ? await advancePostgresCollectionRevisionInTransaction(personScope, client, connectorInstanceId, {
                at: now,
                event: "state_commit",
              })
            : null;
        const manifestFilter = postgresPersonConnectionFilter(personScope, 2);
        const current = advanced
          ? { rows: [{ manifest_generation: advanced.manifestGeneration }] }
          : await client.query(
              `SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = $1 AND ${manifestFilter.sql} FOR SHARE`,
              [connectorInstanceId, manifestFilter.param]
            );
        if (!current.rows[0]) throw new Error(`connector_instance ${connectorInstanceId} not found for person`);
        const generation = Number(current.rows[0].manifest_generation ?? 0);
        for (const [stream, cursor] of Object.entries(stateByStream)) {
          if (grantId) {
            const grantInsertFilter = postgresPersonConnectionFilter(personScope, 8, "$3");
            // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
            const grantResult = await client.query(
              `INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation)
             SELECT $1, $2, $3, $4, $5::jsonb, $6, $7 WHERE ${grantInsertFilter.sql}
             ON CONFLICT (grant_id, connector_instance_id, stream) DO UPDATE
               SET connector_id = EXCLUDED.connector_id,
                   state_json = EXCLUDED.state_json,
                   updated_at = EXCLUDED.updated_at, manifest_generation = EXCLUDED.manifest_generation`,
              [grantId, connectorId, connectorInstanceId, stream, JSON.stringify(cursor), now, generation, grantInsertFilter.param]
            );
            if ((grantResult as { rowCount?: number | null }).rowCount === 0) throw new Error(`grant_connector_state insert rejected for person`);
            continue;
          }
          const stateInsertFilter = postgresPersonConnectionFilter(personScope, 8, "$2");
          const stateResult = await client.query(
            `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
           SELECT $1, $2, $3, $4::jsonb, $5, $6, $7 WHERE ${stateInsertFilter.sql}
           ON CONFLICT (connector_instance_id, stream) DO UPDATE
             SET connector_id = EXCLUDED.connector_id,
                 state_json = EXCLUDED.state_json,
                 updated_at = EXCLUDED.updated_at, manifest_generation = EXCLUDED.manifest_generation,
                 collection_revision = EXCLUDED.collection_revision`,
            [
              connectorId,
              connectorInstanceId,
              stream,
              JSON.stringify(cursor),
              now,
              generation,
              advanced?.revision ?? null,
              stateInsertFilter.param,
            ]
          );
          if ((stateResult as { rowCount?: number | null }).rowCount === 0) throw new Error(`connector_state insert rejected for person`);
        }
      });
      return getState(personScope, { connectorId, connectorInstanceId, grantId });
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
