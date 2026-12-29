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
 * The one other revision nobody confirms is a new source's first: the streams
 * its connector marks as off at first (`startSettings*`). It can only leave
 * streams out, never add any, and never touches a source that exists.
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

import { isDeepStrictEqual } from "node:util";
import { resolveEnforcedOptionKind } from "../polyfill-connectors-runtime.ts";
import { getMany, getOne, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { ConnectorInstanceAdmissionError } from "../connector-instance-write-coordinator.ts";
import { getDb } from "../db.ts";
import { streamsOffAtFirst } from "../off-at-first.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requireSystemScope,
  type SystemScope,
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

/**
 * The one key of a source's settings that is not a connector option: which streams the source keeps. See
 * `stream-choice.ts`. It is never handed to a connector.
 */
export const STREAM_CHOICE_KEY = "$streams";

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
 * Classification is platform-owned and is derived from what a proposal
 * changes. Any collection-shaping key among the changes makes the whole
 * revision `collection_scope`; no change and unknown keys fail closed to that
 * same class. Only proven transport revisions self-activate. Provenance records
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

/** Settings are one JSON object. Anything else that was stored (`[]`, `null`) says nothing that can be compared. */
function isSettings(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What a proposal changes against the settings in force, as key and new value (`null`: taken away). A setting the owner
 * confirmed before and that stays as it is needs no second answer. What unreadable settings limited is not known, so
 * nothing is reported and replacing them always waits for the owner.
 */
function changesAgainst(active: RevisionRow | undefined, config: Record<string, unknown>): Record<string, unknown> {
  let stored: unknown;
  try {
    stored = active ? mapRevisionRow(active).config : {};
  } catch {
    return {};
  }
  if (!isSettings(stored)) {
    return {};
  }
  const before = stored;
  return Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(config)])]
      .filter((key) => !isDeepStrictEqual(before[key], config[key]))
      .map((key) => [key, config[key] ?? null])
  );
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
  owner_subject_id: string;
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
  /** Established by the caller's authentication boundary; this store verifies it owns the connection. */
  readonly authenticatedOwnerSubjectId: string;
  readonly confirmedAt: string;
  readonly connectorInstanceId: string;
  readonly revision: number;
}

export interface RejectArgs {
  /** Established by the caller's authentication boundary; this store verifies it owns the connection. */
  readonly authenticatedOwnerSubjectId: string;
  readonly connectorInstanceId: string;
  readonly rejectedAt: string;
  readonly revision: number;
}

export interface ConnectorInstanceConfigStore {
  /** Move a `proposed` revision to `active` after the authenticated owner subject matches the connection owner. */
  confirm: (args: ConfirmArgs) => Promise<ConfigRevision>;
  getActiveRevision: (connectorInstanceId: string) => Promise<ConfigRevision | null>;
  getCurrentPointer: (connectorInstanceId: string) => Promise<CurrentPointer | null>;
  listRevisions: (connectorInstanceId: string) => Promise<ConfigRevision[]>;
  /**
   * Append a new immutable revision. Rejects with {@link ConfigStaleWriteError}
   * if `baseRevision`/`baseEpoch` do not match the connection's current
   * pointer -- optimistic concurrency, never a merge. Platform-classified
   * `transport` self-activates; every `collection_scope` revision lands
   * `proposed` and requires a separate {@link confirm} call before any run
   * resolves against it.
   */
  propose: (args: ProposeArgs) => Promise<ConfigRevision>;
  /**
   * Move a `proposed` revision to `rejected` — the owner was asked and said no.
   *
   * Same ownership and state rules as {@link confirm}: only the authenticated
   * owner of this connection, only from `proposed`. It touches NO pointer and
   * activates nothing, so refusing a proposal can never change what a run
   * collects; it only closes the decision. Terminal by design — a rejected
   * revision is never reopened, and a later change is a new proposal.
   */
  reject: (args: RejectArgs) => Promise<ConfigRevision>;
}

function nextRevisionSqlite(db: ReturnType<typeof getDb>, connectorInstanceId: string): number {
  const row = db
    .prepare(
      "SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM connector_instance_config_revisions WHERE connector_instance_id = ?"
    )
    .get(connectorInstanceId) as { next: number };
  return row.next;
}

function readPointerSqlite(connectorInstanceId: string): CurrentPointer | null {
  const row = getOne<PointerRow>(referenceQueries.connectorInstanceConfigGetCurrentPointer, [connectorInstanceId]);
  return row ? mapPointerRow(row) : null;
}

function requireConnectorInstanceAuthoritySqlite(
  db: ReturnType<typeof getDb>,
  connectorInstanceId: string
): ConnectorInstanceAuthorityRow {
  const row = db
    .prepare("SELECT connector_id, owner_subject_id FROM connector_instances WHERE connector_instance_id = ?")
    .get(connectorInstanceId) as ConnectorInstanceAuthorityRow | undefined;
  if (!row) {
    throw new Error(`connector_instance_config: no connector instance ${connectorInstanceId}`);
  }
  return row;
}

function assertAuthenticatedOwnerSubject(
  authenticatedOwnerSubjectId: unknown
): asserts authenticatedOwnerSubjectId is string {
  if (typeof authenticatedOwnerSubjectId !== "string" || authenticatedOwnerSubjectId.trim().length === 0) {
    throw new Error("connector_instance_config: authenticated owner subject must not be empty");
  }
}

function assertOwnerSubjectMatches(
  connectorInstanceId: string,
  authenticatedOwnerSubjectId: string,
  ownerSubjectId: string
): void {
  if (authenticatedOwnerSubjectId !== ownerSubjectId) {
    throw new Error(`connector_instance_config: authenticated owner subject does not own ${connectorInstanceId}`);
  }
}

/**
 * A proposal carries the whole settings as they were when it was made. Once other settings take effect, confirming it
 * would undo them, so every change of the settings in force also closes the proposals that still wait. This refuses a
 * proposal closed that way, or one that an earlier version of this store left waiting.
 */
function assertNotOutdated(target: RevisionRow, pointer: CurrentPointer | null): void {
  const replaced = target.status === "superseded" || (target.status === "proposed" && Number(target.revision) < (pointer?.activeRevision ?? 0));
  if (pointer && replaced) {
    throw new ConfigStaleWriteError(pointer.activeRevision, pointer.storageEpoch);
  }
}

/**
 * The first settings of a source that is being added, or null when its connector marks no stream as off at first.
 * Written in the transaction that creates the source, so no sync can run before them.
 */
function startSettings(manifest: unknown): string | null {
  let declared: unknown = manifest;
  if (typeof manifest === "string") {
    try {
      declared = JSON.parse(manifest);
    } catch {
      return null;
    }
  }
  const off = streamsOffAtFirst(declared);
  return off.length > 0 ? JSON.stringify({ [STREAM_CHOICE_KEY]: Object.fromEntries(off.map((name) => [name, false])) }) : null;
}

const START_ORIGIN: ConfigOrigin = "default";
const START_SET_BY = "connector-manifest";
const START_SOURCE_OF_CHANGE = "source_added";

/** The source that is being added, as its own transaction has just written it. */
export interface AddedSource {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly ownerSubjectId: string;
}

export function startSettingsSqlite(source: AddedSource, setAt: string): void {
  const db = getDb();
  const connector = db.prepare("SELECT manifest FROM connectors WHERE connector_id = ?").get(source.connectorId) as
    | { manifest: string }
    | undefined;
  const settings = startSettings(connector?.manifest);
  if (settings === null) {
    return;
  }
  db.prepare(
    `INSERT INTO connector_instance_config_revisions(
       connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
       option_kind, origin, is_explicit, status, source_of_change, set_by, set_at
     ) SELECT connector_instance_id, 1, ?, ?, ?, 'collection_scope', ?, 0, 'active', ?, ?, ?
         FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?`
  ).run(
    settings,
    CONNECTOR_CONFIG_CONTRACT_ID,
    CONNECTOR_CONFIG_CONTRACT_VERSION,
    START_ORIGIN,
    START_SOURCE_OF_CHANGE,
    START_SET_BY,
    setAt,
    source.connectorInstanceId,
    source.ownerSubjectId
  );
  db.prepare(
    `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
     SELECT connector_instance_id, 1, 1, ?
       FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?`
  ).run(setAt, source.connectorInstanceId, source.ownerSubjectId);
}

export async function startSettingsPostgres(
  client: PostgresTransactionClient,
  source: AddedSource,
  setAt: string
): Promise<void> {
  const connector = await client.query<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id = $1", [
    source.connectorId,
  ]);
  const settings = startSettings(connector.rows[0]?.manifest);
  if (settings === null) {
    return;
  }
  await client.query(
    `INSERT INTO connector_instance_config_revisions(
       connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
       option_kind, origin, is_explicit, status, source_of_change, set_by, set_at
     ) SELECT connector_instance_id, 1, $3::jsonb, $4, $5, 'collection_scope', $6, false, 'active', $7, $8, $9
         FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $2`,
    [
      source.connectorInstanceId,
      source.ownerSubjectId,
      settings,
      CONNECTOR_CONFIG_CONTRACT_ID,
      CONNECTOR_CONFIG_CONTRACT_VERSION,
      START_ORIGIN,
      START_SOURCE_OF_CHANGE,
      START_SET_BY,
      setAt,
    ]
  );
  await client.query(
    `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
     SELECT connector_instance_id, 1, 1, $3
       FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $2`,
    [source.connectorInstanceId, source.ownerSubjectId, setAt]
  );
}

/** Fill in missing stream choices from active settings, defaulting to off. */
function withStreamsOff(
  configJson: string,
  streams: readonly string[],
  activeChoices: Readonly<Record<string, unknown>> = {}
): { added: boolean; config: string; choices: Readonly<Record<string, unknown>> } | null {
  let config: unknown;
  try {
    config = JSON.parse(configJson);
  } catch {
    return null;
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const chosen = (config as Record<string, unknown>)[STREAM_CHOICE_KEY] ?? {};
  if (typeof chosen !== "object" || chosen === null || Array.isArray(chosen)) return null;
  const missing = streams.filter((name) => !Object.hasOwn(chosen, name));
  const inherited = missing.map((name) => [name, Object.hasOwn(activeChoices, name) ? activeChoices[name] : false]);
  const choices = { ...chosen, ...Object.fromEntries(inherited) };
  return { added: missing.length > 0, config: JSON.stringify({ ...config, [STREAM_CHOICE_KEY]: choices }), choices };
}

/** The reads and writes that switch streams off. They reach a source by its id alone, whoever owns it. */
function streamsOffSql(scope: SystemScope) {
  requireSystemScope(scope);
  return {
    sources: "SELECT connector_instance_id FROM connector_instances WHERE connector_id = ?",
    pointer: "SELECT active_revision, storage_epoch FROM connector_instance_config_current WHERE connector_instance_id = ?",
    stored: `SELECT revision, status, CAST(config_json AS TEXT) AS config_json
      FROM connector_instance_config_revisions WHERE connector_instance_id = ? ORDER BY revision`,
    copyProposal: `INSERT INTO connector_instance_config_revisions(
       connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
       option_kind, origin, is_explicit, status, collection_boundary_fingerprint, source_of_change, set_by, set_at
     ) SELECT connector_instance_id, ?, ?, config_contract_id, config_contract_version,
       option_kind, origin, is_explicit, status, collection_boundary_fingerprint, source_of_change, set_by, set_at
       FROM connector_instance_config_revisions WHERE connector_instance_id = ? AND revision = ?`,
    supersede: `UPDATE connector_instance_config_revisions SET status = 'superseded'
      WHERE connector_instance_id = ? AND revision = ?`,
    insertDefault: `INSERT INTO connector_instance_config_revisions(
       connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
       option_kind, origin, is_explicit, status, source_of_change, set_by, set_at
     ) VALUES (?, ?, ?, ?, ?, 'collection_scope', ?, FALSE, 'active', 'source_updated', ?, ?)`,
    setCurrent: `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (connector_instance_id) DO UPDATE SET active_revision = excluded.active_revision, updated_at = excluded.updated_at`,
  };
}

type ConfigRow = Record<string, unknown>;

/** The writes that switch `streams` off, from the pointer and revisions read in the same transaction. */
function planStreamsOff(
  sql: ReturnType<typeof streamsOffSql>,
  connectorInstanceId: string,
  streams: readonly string[],
  setAt: string,
  pointer: ConfigRow | undefined,
  stored: readonly ConfigRow[]
): [string, unknown[]][] {
  const activeRevision = Number(pointer?.active_revision ?? 0);
  const active = stored.find((row) => Number(row.revision) === activeRevision);
  const merged = withStreamsOff(active ? String(active.config_json) : "{}", streams);
  if (!merged) return [];
  const proposals = stored.flatMap((row) => {
    const revision = Number(row.revision);
    if (row.status !== "proposed" || revision <= activeRevision) return [];
    const proposal = withStreamsOff(String(row.config_json), streams, merged.choices);
    return proposal ? [{ revision, merged: proposal }] : [];
  });
  if (!merged.added && !proposals.some((proposal) => proposal.merged.added)) return [];

  let revision = Number(stored.at(-1)?.revision ?? 0);
  const writes: [string, unknown[]][] = [];
  if (merged.added) {
    revision += 1;
    writes.push(
      [sql.insertDefault, [connectorInstanceId, revision, merged.config, CONNECTOR_CONFIG_CONTRACT_ID,
        CONNECTOR_CONFIG_CONTRACT_VERSION, START_ORIGIN, START_SET_BY, setAt]],
      [sql.supersede, [connectorInstanceId, activeRevision]],
      [sql.setCurrent, [connectorInstanceId, revision, Number(pointer?.storage_epoch ?? 1), setAt]]
    );
  }
  // Preserve proposal order when assigning new revision numbers. A proposal can lack the stream even when the active
  // settings already name it, if that proposal was made on a version that did not have the stream.
  for (const proposal of proposals) {
    revision += 1;
    writes.push(
      [sql.copyProposal, [revision, proposal.merged.config, connectorInstanceId, proposal.revision]],
      [sql.supersede, [connectorInstanceId, proposal.revision]]
    );
  }
  return writes;
}

/**
 * Leaves streams an update added out of one existing source, written as the first settings of a source are: nobody is
 * said to have confirmed them, and a proposal that waits for the owner still waits. Settings that cannot be read are
 * left as they are; a run of that source is refused and says so.
 */
async function leaveStreamsOffOne(scope: SystemScope, connectorInstanceId: string, streams: readonly string[]): Promise<void> {
  const statements = streamsOffSql(scope);
  const setAt = new Date().toISOString();
  const plan = (pointer: ConfigRow | undefined, stored: readonly ConfigRow[]) =>
    planStreamsOff(statements, connectorInstanceId, streams, setAt, pointer, stored);
  if (isPostgresStorageBackend()) {
    await withConfigWriteTransaction(connectorInstanceId, async (client) => {
      const run = async (sql: string, params: unknown[]) => {
        let index = 0;
        return (await client.query(sql.replace(/\?/gu, () => `$${++index}`), params)).rows as ConfigRow[];
      };
      const [pointer] = await run(statements.pointer, [connectorInstanceId]);
      const stored = await run(statements.stored, [connectorInstanceId]);
      for (const [sql, params] of plan(pointer, stored)) {
        await run(sql, params);
      }
    });
    return;
  }
  writeTransaction(() => {
    const db = getDb();
    const [pointer] = db.prepare(statements.pointer).all(connectorInstanceId) as ConfigRow[];
    const stored = db.prepare(statements.stored).all(connectorInstanceId) as ConfigRow[];
    for (const [sql, params] of plan(pointer, stored)) {
      db.prepare(sql).run(...params);
    }
  });
}

/** `leaveStreamsOffOne` for every source of the connector, whoever owns it: an update reaches them all. */
export async function leaveStreamsOff(scope: SystemScope, connectorId: string, streams: readonly string[]): Promise<void> {
  const { sources } = streamsOffSql(scope);
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery(sources.replace("?", "$1"), [connectorId])).rows
    : getDb().prepare(sources).all(connectorId);
  await (rows as { connector_instance_id: string }[]).reduce(async (previous, row) => {
    await previous;
    await leaveStreamsOffOne(scope, row.connector_instance_id, streams);
  }, Promise.resolve());
}

export function createSqliteConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  return {
    async confirm({ connectorInstanceId, revision, authenticatedOwnerSubjectId, confirmedAt }) {
      assertAuthenticatedOwnerSubject(authenticatedOwnerSubjectId);
      return writeTransaction(() => {
        const db = getDb();
        const authority = requireConnectorInstanceAuthoritySqlite(db, connectorInstanceId);
        // The HTTP/owner-agent boundary authenticates this subject. The store
        // only verifies that authenticated identity owns this exact connection.
        assertOwnerSubjectMatches(connectorInstanceId, authenticatedOwnerSubjectId, authority.owner_subject_id);
        const target = getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [
          connectorInstanceId,
          revision,
        ]);
        if (!target) {
          throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
        }
        const pointer = readPointerSqlite(connectorInstanceId);
        assertNotOutdated(target, pointer);
        if (target.status !== "proposed") {
          throw new Error(
            `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be confirmed`
          );
        }
        db.prepare(
          "UPDATE connector_instance_config_revisions SET status = 'active', confirmed_by = ?, confirmed_at = ? WHERE connector_instance_id = ? AND revision = ?"
        ).run(authenticatedOwnerSubjectId, confirmedAt, connectorInstanceId, revision);
        db.prepare(
          "UPDATE connector_instance_config_revisions SET status = 'superseded' WHERE connector_instance_id = ? AND (status = 'proposed' OR revision = ?)"
        ).run(connectorInstanceId, pointer?.activeRevision ?? null);
        db.prepare(
          `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(connector_instance_id) DO UPDATE SET
             active_revision = excluded.active_revision,
             updated_at = excluded.updated_at`
        ).run(connectorInstanceId, revision, pointer?.storageEpoch ?? 1, confirmedAt);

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

    async listRevisions(connectorInstanceId) {
      const { rows } = getMany<RevisionRow & Record<string, unknown>>(
        referenceQueries.connectorInstanceConfigListRevisionsByInstance,
        [connectorInstanceId],
        { limit: MAX_REVISIONS_PER_INSTANCE }
      );
      return rows.map((row) => mapRevisionRow(row));
    },
    async propose({ connectorInstanceId, config, provenance, baseRevision, baseEpoch, boundaryFingerprint }) {
      assertProvenanceOrThrow(provenance);
      return writeTransaction(() => {
        const db = getDb();
        const authority = requireConnectorInstanceAuthoritySqlite(db, connectorInstanceId);
        const existingPointer = readPointerSqlite(connectorInstanceId);
        const currentRevision = existingPointer?.activeRevision ?? 0;
        const currentEpoch = existingPointer?.storageEpoch ?? 1;
        if (currentRevision !== baseRevision || currentEpoch !== baseEpoch) {
          throw new ConfigStaleWriteError(currentRevision, currentEpoch);
        }

        const revision = nextRevisionSqlite(db, connectorInstanceId);
        const active = existingPointer
          ? getOne<RevisionRow>(referenceQueries.connectorInstanceConfigGetRevision, [connectorInstanceId, currentRevision])
          : undefined;
        const optionKind = deriveOptionKind(authority.connector_id, changesAgainst(active ?? undefined, config));
        const status = initialStatusFor(optionKind);
        db.prepare(
          `INSERT INTO connector_instance_config_revisions(
             connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
             option_kind, origin, is_explicit, status, collection_boundary_fingerprint,
             source_of_change, set_by, set_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          connectorInstanceId,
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
          provenance.setAt
        );

        if (status === "active") {
          db.prepare(
            "UPDATE connector_instance_config_revisions SET status = 'superseded' WHERE connector_instance_id = ? AND (status = 'proposed' OR revision = ?)"
          ).run(connectorInstanceId, existingPointer?.activeRevision ?? null);
          db.prepare(
            `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(connector_instance_id) DO UPDATE SET
               active_revision = excluded.active_revision,
               updated_at = excluded.updated_at`
          ).run(connectorInstanceId, revision, currentEpoch, provenance.setAt);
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

    async reject({ connectorInstanceId, revision, authenticatedOwnerSubjectId, rejectedAt }) {
      assertAuthenticatedOwnerSubject(authenticatedOwnerSubjectId);
      return writeTransaction(() => {
        const db = getDb();
        const authority = requireConnectorInstanceAuthoritySqlite(db, connectorInstanceId);
        assertOwnerSubjectMatches(connectorInstanceId, authenticatedOwnerSubjectId, authority.owner_subject_id);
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
        db.prepare(
          "UPDATE connector_instance_config_revisions SET status = 'rejected', confirmed_by = ?, confirmed_at = ? WHERE connector_instance_id = ? AND revision = ?"
        ).run(authenticatedOwnerSubjectId, rejectedAt, connectorInstanceId, revision);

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
  client: PostgresTransactionClient,
  connectorInstanceId: string
): Promise<ConnectorInstanceAuthorityRow> {
  // Take the instance advisory lock before this row lock, as instance deletion
  // does. This row exists even before the first active revision is recorded.
  const { rows } = await client.query<ConnectorInstanceAuthorityRow>(
    "SELECT connector_id, owner_subject_id FROM connector_instances WHERE connector_instance_id = $1 FOR UPDATE",
    [connectorInstanceId]
  );
  const row = rows[0];
  if (!row) {
    throw new Error(`connector_instance_config: no connector instance ${connectorInstanceId}`);
  }
  return row;
}

export function createPostgresConnectorInstanceConfigStore(): ConnectorInstanceConfigStore {
  return {
    async confirm({ connectorInstanceId, revision, authenticatedOwnerSubjectId, confirmedAt }) {
      assertAuthenticatedOwnerSubject(authenticatedOwnerSubjectId);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          const authority = await requireConnectorInstanceAuthorityPostgres(client, connectorInstanceId);
          // The caller/auth boundary establishes authentication; this store binds
          // that authenticated subject to the persisted connection owner.
          assertOwnerSubjectMatches(connectorInstanceId, authenticatedOwnerSubjectId, authority.owner_subject_id);
          const target = await readRevisionPostgres(connectorInstanceId, revision, client);
          if (!target) {
            throw new Error(`connector_instance_config: no revision ${revision} for ${connectorInstanceId}`);
          }
          const pointer = await readPointerPostgres(connectorInstanceId, client);
          assertNotOutdated(target, pointer);
          if (target.status !== "proposed") {
            throw new Error(
              `connector_instance_config: revision ${revision} is '${target.status}', not 'proposed' -- only a proposed revision can be confirmed`
            );
          }
          await client.query(
            `UPDATE connector_instance_config_revisions SET status = 'active', confirmed_by = $1, confirmed_at = $2
             WHERE connector_instance_id = $3 AND revision = $4`,
            [authenticatedOwnerSubjectId, confirmedAt, connectorInstanceId, revision]
          );
          await client.query(
            `UPDATE connector_instance_config_revisions SET status = 'superseded'
             WHERE connector_instance_id = $1 AND (status = 'proposed' OR revision = $2)`,
            [connectorInstanceId, pointer?.activeRevision ?? null]
          );
          await client.query(
            `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (connector_instance_id) DO UPDATE SET
               active_revision = excluded.active_revision,
               updated_at = excluded.updated_at`,
            [connectorInstanceId, revision, pointer?.storageEpoch ?? 1, confirmedAt]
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
      const row = await readRevisionPostgres(connectorInstanceId, pointer.activeRevision);
      return mapActiveRevision(row);
    },

    async getCurrentPointer(connectorInstanceId) {
      return readPointerPostgres(connectorInstanceId);
    },

    async listRevisions(connectorInstanceId) {
      const result = await postgresQuery<RevisionRow>(
        `SELECT connector_instance_id, revision, config_json::text AS config_json, config_contract_id,
                config_contract_version, option_kind, origin, is_explicit, status,
                collection_boundary_fingerprint, source_of_change, set_by, set_at, confirmed_by, confirmed_at
         FROM connector_instance_config_revisions
         WHERE connector_instance_id = $1
         ORDER BY revision DESC
         LIMIT $2`,
        [connectorInstanceId, MAX_REVISIONS_PER_INSTANCE]
      );
      return result.rows.map((row) => mapRevisionRow(row));
    },
    async propose({ connectorInstanceId, config, provenance, baseRevision, baseEpoch, boundaryFingerprint }) {
      assertProvenanceOrThrow(provenance);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          const authority = await requireConnectorInstanceAuthorityPostgres(client, connectorInstanceId);
          // Compare the base of the active pointer while holding the instance
          // lock. Pending-only proposals append revisions without advancing it.
          const existingPointer = await readPointerPostgres(connectorInstanceId, client);
          const currentRevision = existingPointer?.activeRevision ?? 0;
          const currentEpoch = existingPointer?.storageEpoch ?? 1;
          if (currentRevision !== baseRevision || currentEpoch !== baseEpoch) {
            throw new ConfigStaleWriteError(currentRevision, currentEpoch);
          }

          const nextRevisionResult = await client.query<{ next: string }>(
            "SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM connector_instance_config_revisions WHERE connector_instance_id = $1",
            [connectorInstanceId]
          );
          const revision = Number(nextRevisionResult.rows[0]?.next ?? 1);
          const active = existingPointer
            ? await readRevisionPostgres(connectorInstanceId, currentRevision, client)
            : undefined;
          const optionKind = deriveOptionKind(authority.connector_id, changesAgainst(active, config));
          const status = initialStatusFor(optionKind);

          await client.query(
            `INSERT INTO connector_instance_config_revisions(
               connector_instance_id, revision, config_json, config_contract_id, config_contract_version,
               option_kind, origin, is_explicit, status, collection_boundary_fingerprint,
               source_of_change, set_by, set_at
             ) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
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
            ]
          );

          if (status === "active") {
            await client.query(
              `UPDATE connector_instance_config_revisions SET status = 'superseded'
               WHERE connector_instance_id = $1 AND (status = 'proposed' OR revision = $2)`,
              [connectorInstanceId, existingPointer?.activeRevision ?? null]
            );
            await client.query(
              `INSERT INTO connector_instance_config_current(connector_instance_id, active_revision, storage_epoch, updated_at)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (connector_instance_id) DO UPDATE SET
                 active_revision = excluded.active_revision,
                 updated_at = excluded.updated_at`,
              [connectorInstanceId, revision, currentEpoch, provenance.setAt]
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

    async reject({ connectorInstanceId, revision, authenticatedOwnerSubjectId, rejectedAt }) {
      assertAuthenticatedOwnerSubject(authenticatedOwnerSubjectId);
      return withConfigWriteTransaction(
        connectorInstanceId,
        async (client) => {
          const authority = await requireConnectorInstanceAuthorityPostgres(client, connectorInstanceId);
          assertOwnerSubjectMatches(connectorInstanceId, authenticatedOwnerSubjectId, authority.owner_subject_id);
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
          await client.query(
            `UPDATE connector_instance_config_revisions SET status = 'rejected', confirmed_by = $1, confirmed_at = $2
             WHERE connector_instance_id = $3 AND revision = $4`,
            [authenticatedOwnerSubjectId, rejectedAt, connectorInstanceId, revision]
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

/**
 * The settings in force of each of a person's sources whose settings hold `key`, as stored: a caller decides what
 * unreadable settings mean to it.
 */
export async function listActiveSettingsWith(
  scope: PersonScope,
  key: string
): Promise<readonly { readonly connectorInstanceId: string; readonly settings: unknown }[]> {
  const select = `SELECT r.connector_instance_id, r.config_json
    FROM connector_instance_config_current c
    JOIN connector_instance_config_revisions r
      ON r.connector_instance_id = c.connector_instance_id AND r.revision = c.active_revision
   WHERE r.status = 'active' AND `;
  let rows: unknown;
  if (isPostgresStorageBackend()) {
    const own = postgresPersonConnectionFilter(scope, 1, "r.connector_instance_id");
    ({ rows } = await postgresQuery(`${select} ${own.sql} AND jsonb_exists(r.config_json, $2)`, [own.param, key]));
  } else {
    const own = sqlitePersonConnectionFilter(scope, "r.connector_instance_id");
    rows = getDb()
      .prepare(`${select} ${own.sql} AND instr(r.config_json, ?) > 0`)
      .all(...own.binds, `"${key}"`);
  }
  return (rows as { config_json: unknown; connector_instance_id: string }[]).map((row) => ({
    connectorInstanceId: row.connector_instance_id,
    settings: row.config_json,
  }));
}
