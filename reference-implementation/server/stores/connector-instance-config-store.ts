// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable, provenance-bearing connector configuration: an immutable
 * per-connection revision ledger.
 *
 * Replaces the connector-specific-env-var pattern (SLACK_CHANNEL_ALLOWLIST
 * et al.): container env is state outside git, dies on redeploy, and
 * carries no author.
 *
 * One mutable row per (connector_instance_id, key) still permits an agent
 * holding the owner's bearer token to submit a well-typed, fully-attributed
 * collection-shaping value, and "well-typed and attributed to an agent" is
 * not the same as "the owner chose this." A run therefore consumes
 * collection-shaping configuration only from an immutable,
 * authenticated-owner-subject-confirmed revision.
 * Every collection_scope write, regardless of its provenance origin, starts
 * proposed; only authenticated owner-subject confirmation moves it to
 * `active`.
 * Pure-transport revisions (proven not to change what is collected) may
 * self-activate, because there is nothing for the owner to confirm.
 *
 * Concurrency: writes are optimistic-locked against the connection's
 * current (revision, storage_epoch) pair (`baseRevision`/`baseEpoch`). A
 * stale write is rejected with both the caller's base and the actual
 * current revision so the caller can rebase explicitly -- never merged,
 * never last-write-wins.
 *
 * Every provenance column is NOT NULL; origin is a closed enum with no
 * 'unknown' member -- see assertProvenanceOrThrow. Activation and the current
 * pointer move happen in the same SQLite transaction. This store does not
 * touch coverage-proof tables; any proof declassification is a separate
 * operation, so callers must not infer atomic config/coverage invalidation
 * from this transaction.
 */

import { resolveEnforcedOptionKind } from "../polyfill-connectors-runtime.ts";
import { getMany, getOne, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { ConnectorInstanceAdmissionError } from "../connector-instance-write-coordinator.ts";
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
  type PostgresTransactionClient,
  postgresQuery,
  withPostgresTransaction,
} from "../postgres-storage.ts";

/** A config revision shapes what a connector collects, or only how it collects. */
export type ConfigOptionKind = "collection_scope" | "transport";

/** Closed provenance vocabulary. Origin describes attribution, never authorization. */
export type ConfigOrigin = "agent" | "default" | "migration" | "owner";

/**
 * `rejected` is the owner's REFUSAL, and it is a first-class outcome.
 *
 * Without it an owner could only accept a proposal or ignore it forever, so a
 * change he did not want sat pending in his UI indefinitely with no way to say
 * no (production, 2026-08-26: an agent-proposed 239-channel Slack allowlist he
 * explicitly did not want, unrefusable). Ignoring is not deciding — an owner
 * who can only accept or ignore has no agency over his own configuration.
 *
 * It is deliberately DISTINCT from `superseded`: superseded means a newer
 * revision won, which says nothing about what the owner wanted. `rejected`
 * records that he was asked and said no, with his subject id and the time.
 * Terminal — a rejected revision is never resurrected; a later proposal is a
 * new revision.
 */
export type ConfigRevisionStatus = "active" | "proposed" | "quarantined" | "rejected" | "superseded";

/** The current, closed contract this module writes. Bump on any breaking config_json shape change; never coerce an old contract into a new one. */
export const CONNECTOR_CONFIG_CONTRACT_ID = "pdpp.connector_config.v1";
export const CONNECTOR_CONFIG_CONTRACT_VERSION = 1;

export interface ConfigProvenance {
  readonly isExplicit: boolean;
  readonly origin: ConfigOrigin;
  readonly setAt: string;
  /** Actor id: "owner", an agent/session identifier, or a migration script name. Never "unknown", "system", or empty. */
  readonly setBy: string;
  readonly sourceOfChange: string;
}

export interface ConfigRevision {
  readonly collectionBoundaryFingerprint: string | null;
  readonly config: Record<string, unknown>;
  readonly configContractId: string;
  readonly configContractVersion: number;
  readonly confirmedAt: string | null;
  readonly confirmedBy: string | null;
  readonly connectorInstanceId: string;
  readonly isExplicit: boolean;
  readonly optionKind: ConfigOptionKind;
  readonly origin: ConfigOrigin;
  readonly revision: number;
  readonly setAt: string;
  readonly setBy: string;
  readonly sourceOfChange: string;
  readonly status: ConfigRevisionStatus;
}

export interface CurrentPointer {
  readonly activeRevision: number;
  readonly connectorInstanceId: string;
  readonly storageEpoch: number;
  readonly updatedAt: string;
}

export class ConfigStaleWriteError extends Error {
  readonly actualEpoch: number;
  readonly actualRevision: number;

  constructor(actualRevision: number, actualEpoch: number) {
    super(
      `connector_instance_config: stale write -- caller's base does not match current (revision=${actualRevision}, epoch=${actualEpoch}); rebase and retry, do not merge`
    );
    this.actualRevision = actualRevision;
    this.actualEpoch = actualEpoch;
  }
}

const VALID_ORIGINS: ReadonlySet<string> = new Set(["owner", "agent", "migration", "default"]);
const MAX_REVISIONS_PER_INSTANCE = 500;

function assertProvenanceOrThrow(provenance: ConfigProvenance): void {
  if (!VALID_ORIGINS.has(provenance.origin)) {
    throw new Error(`connector_instance_config: invalid origin "${provenance.origin}"`);
  }
  if (provenance.setBy.trim().length === 0) {
    throw new Error("connector_instance_config: setBy must not be empty");
  }
  if (provenance.sourceOfChange.trim().length === 0) {
    throw new Error("connector_instance_config: sourceOfChange must not be empty");
  }
  if (provenance.setAt.trim().length === 0) {
    throw new Error("connector_instance_config: setAt must not be empty");
  }
}

/**
 * Classification is platform-owned and is derived from the whole config
 * bundle. Any collection-shaping key makes the whole revision
 * `collection_scope`; empty and unknown bundles fail closed to that same
 * class. Only proven transport revisions self-activate. Provenance records
 * who supplied a value, not whether that actor is authorized to activate it.
 */
function deriveOptionKind(connectorId: string, config: Record<string, unknown>): ConfigOptionKind {
  const keys = Object.keys(config);
  if (keys.length === 0) {
    return "collection_scope";
  }
  return keys.some((key) => resolveEnforcedOptionKind(connectorId, key) === "collection_scope")
    ? "collection_scope"
    : "transport";
}

function initialStatusFor(optionKind: ConfigOptionKind): ConfigRevisionStatus {
  return optionKind === "transport" ? "active" : "proposed";
}

interface RevisionRow {
  collection_boundary_fingerprint: string | null;
  config_contract_id: string;
  config_contract_version: number;
  config_json: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
  connector_instance_id: string;
  is_explicit: boolean | number;
  option_kind: string;
  origin: string;
  revision: number;
  set_at: string;
  set_by: string;
  source_of_change: string;
  status: string;
}

interface PointerRow {
  active_revision: number;
  connector_instance_id: string;
  storage_epoch: number;
  updated_at: string;
}

interface ConnectorInstanceAuthorityRow {
  connector_id: string;
}

function mapRevisionRow(row: RevisionRow): ConfigRevision {
  return {
    collectionBoundaryFingerprint: row.collection_boundary_fingerprint,
    config: JSON.parse(row.config_json) as Record<string, unknown>,
    configContractId: row.config_contract_id,
    configContractVersion: Number(row.config_contract_version),
    confirmedAt: row.confirmed_at,
    confirmedBy: row.confirmed_by,
    connectorInstanceId: row.connector_instance_id,
    isExplicit: row.is_explicit === true || row.is_explicit === 1,
    optionKind: row.option_kind as ConfigOptionKind,
    origin: row.origin as ConfigOrigin,
    revision: Number(row.revision),
    setAt: row.set_at,
    setBy: row.set_by,
    sourceOfChange: row.source_of_change,
    status: row.status as ConfigRevisionStatus,
  };
}

export class InvalidActiveConfigJsonError extends Error {
  readonly revision: number;

  constructor(revision: number) {
    super("Active connector configuration is not valid JSON.");
    this.name = "InvalidActiveConfigJsonError";
    this.revision = revision;
  }
}

function mapActiveRevision(row: RevisionRow | null | undefined): ConfigRevision | null {
  if (row?.status !== "active") {
    return null;
  }
  try {
    return mapRevisionRow(row);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // biome-ignore lint/style/useErrorCause: JSON parse errors can contain configuration values.
      throw new InvalidActiveConfigJsonError(Number(row.revision));
    }
    throw err;
  }
}

function mapPointerRow(row: PointerRow): CurrentPointer {
  return {
    activeRevision: Number(row.active_revision),
    connectorInstanceId: row.connector_instance_id,
    storageEpoch: Number(row.storage_epoch),
    updatedAt: row.updated_at,
  };
}

export interface ProposeArgs {
  readonly baseEpoch: number;
  readonly baseRevision: number;
  readonly boundaryFingerprint?: string | null;
  readonly config: Record<string, unknown>;
  readonly connectorInstanceId: string;
  readonly provenance: ConfigProvenance;
}

export interface ConfirmArgs {
  readonly confirmedAt: string;
  readonly connectorInstanceId: string;
  readonly revision: number;
}

export interface RejectArgs {
  readonly connectorInstanceId: string;
  readonly rejectedAt: string;
  readonly revision: number;
}

export interface ConnectorInstanceConfigStore {
  /** Move a `proposed` revision to `active` after the authenticated owner subject matches the connection owner. */
  confirm: (scope: PersonScope, args: ConfirmArgs) => Promise<ConfigRevision>;
  getActiveRevision: (connectorInstanceId: string) => Promise<ConfigRevision | null>;
  getCurrentPointer: (connectorInstanceId: string) => Promise<CurrentPointer | null>;
  listRevisions: (scope: PersonScope, connectorInstanceId: string) => Promise<ConfigRevision[]>;
  /**
   * Append a new immutable revision. Rejects with {@link ConfigStaleWriteError}
   * if `baseRevision`/`baseEpoch` do not match the connection's current
   * pointer -- optimistic concurrency, never a merge. Platform-classified
   * `transport` self-activates; every `collection_scope` revision lands
   * `proposed` and requires a separate {@link confirm} call before any run
   * resolves against it.
   */
  propose: (scope: PersonScope, args: ProposeArgs) => Promise<ConfigRevision>;
  /**
   * Move a `proposed` revision to `rejected` — the owner was asked and said no.
   *
   * Same ownership and state rules as {@link confirm}: only the authenticated
   * owner of this connection, only from `proposed`. It touches NO pointer and
   * activates nothing, so refusing a proposal can never change what a run
   * collects; it only closes the decision. Terminal by design — a rejected
   * revision is never reopened, and a later change is a new proposal.
   */
  reject: (scope: PersonScope, args: RejectArgs) => Promise<ConfigRevision>;
}

function nextRevisionSqlite(scope: PersonScope, db: ReturnType<typeof getDb>, connectorInstanceId: string): number {
  const owner = sqlitePersonConnectionFilter(scope);
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM connector_instance_config_revisions
       WHERE connector_instance_id = ? AND ${owner.sql}`
    )
    .get(connectorInstanceId, ...owner.binds) as { next: number };
  return row.next;
}

function readPointerSqlite(connectorInstanceId: string): CurrentPointer | null {
  const row = getOne<PointerRow>(referenceQueries.connectorInstanceConfigGetCurrentPointer, [connectorInstanceId]);
  return row ? mapPointerRow(row) : null;
}

function requireConnectorInstanceAuthoritySqlite(
  scope: PersonScope,
  db: ReturnType<typeof getDb>,
  connectorInstanceId: string
): ConnectorInstanceAuthorityRow {
  const row = db
    .prepare("SELECT connector_id FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?")
    .get(connectorInstanceId, scope.personId) as ConnectorInstanceAuthorityRow | undefined;
  if (!row) {
    throw new Error(`connector_instance_config: authenticated owner subject does not own ${connectorInstanceId}`);
  }
  return row;
}

function requireConfigOwner(scope: PersonScope): void {
  try {
    requirePersonScope(scope);
  } catch (cause) {
    throw new TypeError("connector_instance_config: authenticated owner subject scope is required", { cause });
  }
}

export function createSqliteConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  return {
    async confirm(scope, { connectorInstanceId, revision, confirmedAt }) {
      requireConfigOwner(scope);
      return writeTransaction(() => {
        const db = getDb();
        // Bind the checked credential to this exact connection inside the write transaction.
        requireConnectorInstanceAuthoritySqlite(scope, db, connectorInstanceId);
        const target = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!target) {
          throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
        }
        if (target.status !== "proposed") {
          throw new Error(
            `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be confirmed`
          );
        }
        const pointer = readPointerSqlite(connectorInstanceId);
        const owner = sqlitePersonConnectionFilter(scope);
        db.prepare(
          `UPDATE connector_instance_config_revisions SET status = 'active', confirmed_by = ?, confirmed_at = ? WHERE connector_instance_id = ? AND revision = ? AND ${owner.sql}`
        ).run(scope.personId, confirmedAt, connectorInstanceId, revision, ...owner.binds);
        if (pointer) {
          db.prepare(
            `UPDATE connector_instance_config_revisions SET status = 'superseded' WHERE connector_instance_id = ? AND revision = ? AND ${owner.sql}`
          ).run(connectorInstanceId, pointer.activeRevision, ...owner.binds);
        }
        db.prepare(
          `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
           SELECT connector_instance_id, ?, ?, ? FROM connector_instances
           WHERE connector_instance_id = ? AND owner_subject_id = ?
           ON CONFLICT(connector_instance_id) DO UPDATE SET
             active_revision = excluded.active_revision,
             updated_at = excluded.updated_at`
        ).run(revision, pointer?.storageEpoch ?? 1, confirmedAt, connectorInstanceId, scope.personId);

        const confirmed = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!confirmed) {
          throw new Error(
            `connector_instance_config: revision vanished mid-confirm for ${connectorInstanceId}/${revision}`
          );
        }
        return mapRevisionRow(confirmed);
      });
    },

    async getActiveRevision(connectorInstanceId) {
      const pointer = readPointerSqlite(connectorInstanceId);
      if (!pointer) {
        return null;
      }
      const row = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
        connectorInstanceId,
        pointer.activeRevision,
      ]);
      return mapActiveRevision(row);
    },

    async getCurrentPointer(connectorInstanceId) {
      return readPointerSqlite(connectorInstanceId);
    },

    async listRevisions(scope, connectorInstanceId) {
      requirePersonScope(scope);
      const { rows } = getMany<RevisionRow & Record<string, unknown>>(
        referenceQueries.connectorInstanceConfigListRevisionsByInstance,
        [connectorInstanceId, scope.personId],
        { limit: MAX_REVISIONS_PER_INSTANCE }
      );
      return rows.map((row) => mapRevisionRow(row));
    },
    async propose(scope, { connectorInstanceId, config, provenance, baseRevision, baseEpoch, boundaryFingerprint }) {
      requirePersonScope(scope);
      assertProvenanceOrThrow(provenance);
      return writeTransaction(() => {
        const db = getDb();
        const authority = requireConnectorInstanceAuthoritySqlite(scope, db, connectorInstanceId);
        const existingPointer = readPointerSqlite(connectorInstanceId);
        const currentRevision = existingPointer?.activeRevision ?? 0;
        const currentEpoch = existingPointer?.storageEpoch ?? 1;
        if (currentRevision !== baseRevision || currentEpoch !== baseEpoch) {
          throw new ConfigStaleWriteError(currentRevision, currentEpoch);
        }

        const revision = nextRevisionSqlite(scope, db, connectorInstanceId);
        const optionKind = deriveOptionKind(authority.connector_id, config);
        const status = initialStatusFor(optionKind);
        db.prepare(
          `INSERT INTO connector_instance_config_revisions(
             connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
             option_kind, origin, is_explicit, status, collection_boundary_fingerprint,
             source_of_change, set_by, set_at
           )
           SELECT connector_instance_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?`
        ).run(
          revision,
          JSON.stringify(config),
          CONNECTOR_CONFIG_CONTRACT_ID,
          CONNECTOR_CONFIG_CONTRACT_VERSION,
          optionKind,
          provenance.origin,
          provenance.isExplicit ? 1 : 0,
          status,
          boundaryFingerprint ?? null,
          provenance.sourceOfChange,
          provenance.setBy,
          provenance.setAt,
          connectorInstanceId,
          scope.personId
        );

        if (status === "active") {
          if (existingPointer) {
            const owner = sqlitePersonConnectionFilter(scope);
            db.prepare(
              `UPDATE connector_instance_config_revisions SET status = 'superseded' WHERE connector_instance_id = ? AND revision = ? AND ${owner.sql}`
            ).run(connectorInstanceId, existingPointer.activeRevision, ...owner.binds);
          }
          db.prepare(
            `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
             SELECT connector_instance_id, ?, ?, ? FROM connector_instances
             WHERE connector_instance_id = ? AND owner_subject_id = ?
             ON CONFLICT(connector_instance_id) DO UPDATE SET
               active_revision = excluded.active_revision,
               updated_at = excluded.updated_at`
          ).run(revision, currentEpoch, provenance.setAt, connectorInstanceId, scope.personId);
        }

        const written = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!written) {
          throw new Error(`connector_instance_config: revision did not persist for ${connectorInstanceId}/${revision}`);
        }
        return mapRevisionRow(written);
      });
    },

    async reject(scope, { connectorInstanceId, revision, rejectedAt }) {
      requireConfigOwner(scope);
      return writeTransaction(() => {
        const db = getDb();
        requireConnectorInstanceAuthoritySqlite(scope, db, connectorInstanceId);
        const target = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!target) {
          throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
        }
        if (target.status !== "proposed") {
          throw new Error(
            `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be rejected`
          );
        }
        // NO pointer read and NO pointer write, deliberately: refusing a
        // proposal must never change what a run collects. `confirmed_by`/
        // `confirmed_at` carry the DECISION identity and time for both
        // outcomes — the `status` says which way it went, so a refusal is as
        // attributable as an acceptance.
        const owner = sqlitePersonConnectionFilter(scope);
        db.prepare(
          `UPDATE connector_instance_config_revisions SET status = 'rejected', confirmed_by = ?, confirmed_at = ? WHERE connector_instance_id = ? AND revision = ? AND ${owner.sql}`
        ).run(scope.personId, rejectedAt, connectorInstanceId, revision, ...owner.binds);

        const rejected = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!rejected) {
          throw new Error(
            `connector_instance_config: revision vanished mid-reject for ${connectorInstanceId}/${revision}`
          );
        }
        return mapRevisionRow(rejected);
      });
    },
  };
}

async function readPointerPostgres(
  connectorInstanceId: string,
  client?: PostgresTransactionClient
): Promise<CurrentPointer | null> {
  const sql = `SELECT connector_instance_id, active_revision, storage_epoch, updated_at
     FROM connector_instance_config_current WHERE connector_instance_id = $1`;
  const params = [connectorInstanceId];
  const { rows } = client ? await client.query<PointerRow>(sql, params) : await postgresQuery<PointerRow>(sql, params);
  return rows[0] ? mapPointerRow(rows[0]) : null;
}

async function readRevisionPostgres(
  connectorInstanceId: string,
  revision: number,
  client?: PostgresTransactionClient
): Promise<RevisionRow | undefined> {
  const sql = `SELECT connector_instance_id, revision, config_json::text AS config_json, config_contract_id,
            config_contract_version, option_kind, origin, is_explicit, status,
            collection_boundary_fingerprint, source_of_change, set_by, set_at, confirmed_by, confirmed_at
     FROM connector_instance_config_revisions WHERE connector_instance_id = $1 AND revision = $2`;
  const params = [connectorInstanceId, revision];
  const { rows } = client ? await client.query<RevisionRow>(sql, params) : await postgresQuery<RevisionRow>(sql, params);
  return rows[0];
}

/** PostgreSQL `lock_not_available`, raised when `lock_timeout` expires. */
const POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE = "55P03";

/**
 * One config write on PostgreSQL: a transaction under the connector instance
 * lock. The advisory lock's `SET LOCAL lock_timeout` also bounds the row and
 * revision locks taken after it, and other writers (connector activation,
 * manifest-violation evidence) can hold the `connector_instances` row without
 * the advisory lock. A wait past the bound is the same retryable "busy"
 * answer the advisory lock gives (HTTP 503 `connector_instance_busy`), not a
 * raw lock-timeout 500.
 */
async function withConfigWriteTransaction<T>(
  connectorInstanceId: string,
  work: (client: PostgresTransactionClient) => Promise<T>
): Promise<T> {
  try {
    return await withPostgresTransaction(work, { lockConnectorInstanceId: connectorInstanceId });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE) {
      // biome-ignore lint/style/useErrorCause: ConnectorInstanceAdmissionError takes no arguments, as at every other throw site.
      throw new ConnectorInstanceAdmissionError();
    }
    throw err;
  }
}

async function requireConnectorInstanceAuthorityPostgres(
  scope: PersonScope,
  client: PostgresTransactionClient,
  connectorInstanceId: string
): Promise<ConnectorInstanceAuthorityRow> {
  // Take the instance advisory lock before this row lock, as instance deletion
  // does. This row exists even before the first active revision is recorded.
  const { rows } = await client.query<ConnectorInstanceAuthorityRow>(
    "SELECT connector_id FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $2 FOR UPDATE",
    [connectorInstanceId, scope.personId]
  );
  const row = rows[0];
  if (!row) {
    throw new Error(`connector_instance_config: authenticated owner subject does not own ${connectorInstanceId}`);
  }
  return row;
}

export function createPostgresConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  return {
    async confirm(scope, { connectorInstanceId, revision, confirmedAt }) {
      requireConfigOwner(scope);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          // Bind the checked credential to this exact connection inside the write transaction.
          await requireConnectorInstanceAuthorityPostgres(scope, client, connectorInstanceId);
          const target = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!target) {
            throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
          }
          if (target.status !== "proposed") {
            throw new Error(
              `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be confirmed`
            );
          }
          const pointer = await readPointerPostgres(connectorInstanceId, client);
          const owner = postgresPersonConnectionFilter(scope, 5);
          await client.query(
            `UPDATE connector_instance_config_revisions SET status = 'active', confirmed_by = $1, confirmed_at = $2
             WHERE connector_instance_id = $3 AND revision = $4 AND ${owner.sql}`,
            [scope.personId, confirmedAt, connectorInstanceId, revision, owner.param]
          );
          if (pointer) {
            const previousOwner = postgresPersonConnectionFilter(scope, 3);
            await client.query(
              `UPDATE connector_instance_config_revisions SET status = 'superseded'
               WHERE connector_instance_id = $1 AND revision = $2 AND ${previousOwner.sql}`,
              [connectorInstanceId, pointer.activeRevision, previousOwner.param]
            );
          }
          await client.query(
            `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
             SELECT connector_instance_id, $2, $3, $4 FROM connector_instances
             WHERE connector_instance_id = $1 AND owner_subject_id = $5
             ON CONFLICT (connector_instance_id) DO UPDATE SET
               active_revision = excluded.active_revision,
               updated_at = excluded.updated_at`,
            [connectorInstanceId, revision, pointer?.storageEpoch ?? 1, confirmedAt, scope.personId]
          );
          const confirmed = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!confirmed) {
            throw new Error(
              `connector_instance_config: revision vanished mid-confirm for ${connectorInstanceId}/${revision}`
            );
          }
          return mapRevisionRow(confirmed);
        }
      );
    },

    async getActiveRevision(connectorInstanceId) {
      const pointer = await readPointerPostgres(connectorInstanceId);
      if (!pointer) {
        return null;
      }
      const row = await readRevisionPostgres(connectorInstanceId, pointer.activeRevision, ...owner.binds);
      return mapActiveRevision(row);
    },

    async getCurrentPointer(connectorInstanceId) {
      return readPointerPostgres(connectorInstanceId);
    },

    async listRevisions(scope, connectorInstanceId) {
      requirePersonScope(scope);
      const result = await postgresQuery<RevisionRow>(
        `SELECT connector_instance_id, revision, config_json::text AS config_json, config_contract_id,
                config_contract_version, option_kind, origin, is_explicit, status,
                collection_boundary_fingerprint, source_of_change, set_by, set_at, confirmed_by, confirmed_at
         FROM connector_instance_config_revisions
         WHERE connector_instance_id = $1 AND EXISTS (
           SELECT 1 FROM connector_instances AS connection
           WHERE connection.connector_instance_id = connector_instance_config_revisions.connector_instance_id
             AND connection.owner_subject_id = $2
         )
         ORDER BY revision DESC
         LIMIT $3`,
        [connectorInstanceId, scope.personId, MAX_REVISIONS_PER_INSTANCE]
      );
      return result.rows.map((row) => mapRevisionRow(row));
    },
    async propose(scope, { connectorInstanceId, config, provenance, baseRevision, baseEpoch, boundaryFingerprint }) {
      requirePersonScope(scope);
      assertProvenanceOrThrow(provenance);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          const authority = await requireConnectorInstanceAuthorityPostgres(scope, client, connectorInstanceId);
          // Compare the base of the active pointer while holding the instance
          // lock. Pending-only proposals append revisions without advancing it.
          const existingPointer = await readPointerPostgres(connectorInstanceId, client);
          const currentRevision = existingPointer?.activeRevision ?? 0;
          const currentEpoch = existingPointer?.storageEpoch ?? 1;
          if (currentRevision !== baseRevision || currentEpoch !== baseEpoch) {
            throw new ConfigStaleWriteError(currentRevision, currentEpoch);
          }

          const owner = postgresPersonConnectionFilter(scope, 2);
          const nextRevisionResult = await client.query<{ next: string }>(
            `SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM connector_instance_config_revisions
             WHERE connector_instance_id = $1 AND ${owner.sql}`,
            [connectorInstanceId, owner.param]
          );
          const revision = Number(nextRevisionResult.rows[0]?.next ?? 1);
          const optionKind = deriveOptionKind(authority.connector_id, config);
          const status = initialStatusFor(optionKind);

          await client.query(
            `INSERT INTO connector_instance_config_revisions(
               connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
               option_kind, origin, is_explicit, status, collection_boundary_fingerprint,
               source_of_change, set_by, set_at
             )
             SELECT connector_instance_id, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
             FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $14`,
            [
              connectorInstanceId,
              revision,
              JSON.stringify(config),
              CONNECTOR_CONFIG_CONTRACT_ID,
              CONNECTOR_CONFIG_CONTRACT_VERSION,
              optionKind,
              provenance.origin,
              provenance.isExplicit,
              status,
              boundaryFingerprint ?? null,
              provenance.sourceOfChange,
              provenance.setBy,
              provenance.setAt,
              scope.personId,
            ]
          );

          if (status === "active") {
            if (existingPointer) {
              const previousOwner = postgresPersonConnectionFilter(scope, 3);
              await client.query(
                `UPDATE connector_instance_config_revisions SET status = 'superseded'
                 WHERE connector_instance_id = $1 AND revision = $2 AND ${previousOwner.sql}`,
                [connectorInstanceId, existingPointer.activeRevision, previousOwner.param]
              );
            }
            await client.query(
              `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
               SELECT connector_instance_id, $2, $3, $4 FROM connector_instances
               WHERE connector_instance_id = $1 AND owner_subject_id = $5
               ON CONFLICT (connector_instance_id) DO UPDATE SET
                 active_revision = excluded.active_revision,
                 updated_at = excluded.updated_at`,
              [connectorInstanceId, revision, currentEpoch, provenance.setAt, scope.personId]
            );
          }

          const written = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!written) {
            throw new Error(`connector_instance_config: revision did not persist for ${connectorInstanceId}/${revision}`);
          }
          return mapRevisionRow(written);
        }
      );
    },

    async reject(scope, { connectorInstanceId, revision, rejectedAt }) {
      requireConfigOwner(scope);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          await requireConnectorInstanceAuthorityPostgres(scope, client, connectorInstanceId);
          const target = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!target) {
            throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
          }
          if (target.status !== "proposed") {
            throw new Error(
              `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be rejected`
            );
          }
          // Mirrors the SQLite branch exactly: no pointer read, no pointer write.
          // A refusal closes a decision; it never changes what a run collects.
          const owner = postgresPersonConnectionFilter(scope, 5);
          await client.query(
            `UPDATE connector_instance_config_revisions SET status = 'rejected', confirmed_by = $1, confirmed_at = $2
             WHERE connector_instance_id = $3 AND revision = $4 AND ${owner.sql}`,
            [scope.personId, rejectedAt, connectorInstanceId, revision, owner.param]
          );
          const rejected = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!rejected) {
            throw new Error(
              `connector_instance_config: revision vanished mid-reject for ${connectorInstanceId}/${revision}`
            );
          }
          return mapRevisionRow(rejected);
        }
      );
    },
  };
}

export function createConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  return isPostgresStorageBackend()
    ? createPostgresConnectorInstanceConfigStore()
    : createSqliteConnectorInstanceConfigStore();
}

let defaultStore: ConnectorInstanceConfigStore | null = null;
let defaultStoreBackend: string | null = null;

/**
 * Process-wide store bound to the active storage backend. Re-created when the
 * backend changes so a test that switches SQLite<->Postgres mid-process does
 * not keep talking to the previous backend.
 */
export function getDefaultConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultStoreBackend !== backend) {
    defaultStore = createConnectorInstanceConfigStore();
    defaultStoreBackend = backend;
  }
  return defaultStore;
}
