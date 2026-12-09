// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The two writes an enrollment code itself authorizes.
 *
 * A device that presents an enrollment code has no sign-in of its own. The
 * code is its credential: the stored row whose hash matches names the person
 * who made it, the connector and the local binding. This module turns that
 * checked row into an `EnrollmentCodeScope`, which authorizes exactly two
 * writes and nothing else:
 *
 * 1. `redeemEnrollmentCode`: the connection's first `$collection_scope`, the
 *    code's move from pending to consumed for one device, and a durable
 *    `device.enroll.collection_scope_initialized` receipt, in one transaction.
 *    A code that is no longer pending writes nothing, so the first write
 *    happens once per code however many presentations race.
 * 2. `rotateRedeemedEnrollmentCredential`: a retry of a redeemed code (design
 *    D2) replaces the token of the device the code was consumed for, and only
 *    while that device still holds the code's binding on its person's
 *    connection.
 *
 * Device identity for a pending code is prepared elsewhere, under the device
 * store's own checked code binding; this scope never creates a device, source
 * or connection row.
 *
 * Each write is one short transaction. It locks the person's `people` row
 * first (shared, and the person must exist and be neither paused nor
 * removed), then the code row, then the device, the connection and the source
 * row, in that order, and compares the code's expiry with the clock after the
 * locks. No lock is held between operations.
 *
 * The scope is not a `PersonScope`. It cannot be passed to a store that takes
 * one (`requirePersonScope` refuses it), and these operations accept nothing
 * else. Every statement names the scope's person, and every row a write
 * touches is checked against the scope inside its transaction.
 */

import { timingSafeEqual } from "node:crypto";
import type { CollectionScope } from "@pdpp/reference-contract/evidence";
import { exec, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { appendPostgresSpineEventInTransaction } from "../../lib/postgres-spine.ts";
import { appendSqliteSpineEventInTransaction, type SpineDatabase, type SpineEventInput } from "../../lib/spine.ts";
import { getDb } from "../db.ts";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY } from "../local-collection-scope.ts";
import { isPostgresStorageBackend, withPostgresSnapshotRead, withPostgresTransaction } from "../postgres-storage.ts";

declare const madeByEnrollmentRedemptionModule: unique symbol;

/** What one enrollment code lets its presenter write: its own first scope and its own retry token. */
export interface EnrollmentCodeScope {
  readonly kind: "enrollment_code";
  /** The person who made the code (`device_enrollment_codes.owner_subject_id`). */
  readonly personId: string;
  readonly enrollmentCodeId: string;
  readonly codeHash: string;
  /** The connector id as stored on the code (it may be a legacy alias). */
  readonly storedConnectorId: string;
  /** The canonical connector id. */
  readonly connectorId: string;
  readonly localBindingId: string;
  /** Whether a stored connector id names this scope's connector (canonical or an alias of it). */
  readonly sameConnector: (connectorId: string) => boolean;
  readonly [madeByEnrollmentRedemptionModule]: true;
}

/** The hash-matched enrollment code row, as the store returned it. */
export interface StoredEnrollmentCode {
  readonly codeHash: string;
  readonly connectorId: string;
  readonly deviceId: string | null;
  readonly enrollmentCodeId: string;
  readonly expiresAt: string;
  readonly localBindingId: string;
  readonly ownerSubjectId: string;
  readonly status: string;
}

export type EnrollmentCodeRefusal =
  | "code_mismatch"
  | "code_not_usable"
  | "code_expired"
  | "signed_in_as_another_person"
  | "owner_inactive"
  | "device_not_eligible"
  | "binding_mismatch";

/** An enrollment write the code does not allow. Nothing was written. */
export class EnrollmentCodeRefusedError extends Error {
  readonly code = "enrollment_code_refused";
  readonly reason: EnrollmentCodeRefusal;

  constructor(reason: EnrollmentCodeRefusal, message: string) {
    super(message);
    this.name = "EnrollmentCodeRefusedError";
    this.reason = reason;
  }
}

const made = new WeakSet<object>();

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`an enrollment code scope needs the stored ${field}`);
  }
  return value;
}

/**
 * The enrollment route's one maker. Call it after the route found the stored
 * code by the presented code's hash and checked its status, expiry and the
 * request's sign-in, on every presentation (first or repeat). It checks the
 * same facts again and refuses the scope if any fails.
 */
export function personScopeFromEnrollmentCode(checked: {
  readonly stored: StoredEnrollmentCode;
  readonly presentedCodeHash: string;
  /** The person signed in on the request, or null for a bare device presentation. */
  readonly signedInPerson: string | null;
  readonly now: Date;
  readonly canonicalConnectorKey: (connectorId: string) => string | null;
}): EnrollmentCodeScope {
  const { stored } = checked;
  const personId = requireText(stored.ownerSubjectId, "owner");
  const codeHash = requireText(stored.codeHash, "code hash");
  if (!hashesEqual(codeHash, requireText(checked.presentedCodeHash, "presented code hash"))) {
    throw new EnrollmentCodeRefusedError("code_mismatch", "The enrollment code does not match the stored code.");
  }
  if (stored.status !== "pending" && !(stored.status === "consumed" && stored.deviceId)) {
    throw new EnrollmentCodeRefusedError("code_not_usable", "Enrollment code is invalid or already used.");
  }
  if (!(Date.parse(stored.expiresAt) > checked.now.getTime())) {
    throw new EnrollmentCodeRefusedError("code_expired", "Enrollment code has expired.");
  }
  if (checked.signedInPerson !== null && checked.signedInPerson !== personId) {
    throw new EnrollmentCodeRefusedError(
      "signed_in_as_another_person",
      "This enrollment code belongs to another person."
    );
  }
  const storedConnectorId = requireText(stored.connectorId, "connector");
  const canonicalize = checked.canonicalConnectorKey;
  const connectorId = canonicalize(storedConnectorId) ?? storedConnectorId;
  const scope = Object.freeze({
    codeHash,
    connectorId,
    enrollmentCodeId: requireText(stored.enrollmentCodeId, "enrollment code id"),
    kind: "enrollment_code" as const,
    localBindingId: requireText(stored.localBindingId, "local binding"),
    personId,
    sameConnector: (candidate: string) => (canonicalize(candidate) ?? candidate) === connectorId,
    storedConnectorId,
  });
  made.add(scope);
  return scope as unknown as EnrollmentCodeScope;
}

/** Refuses anything `personScopeFromEnrollmentCode` did not make. Every operation calls it on entry. */
export function requireEnrollmentCodeScope(value: unknown): EnrollmentCodeScope {
  if (typeof value !== "object" || value === null || !made.has(value)) {
    throw new TypeError("an enrollment code scope is required: it is made by personScopeFromEnrollmentCode");
  }
  return value as EnrollmentCodeScope;
}

// --- Request selectors ---

const OWNER_SELECTORS = ["owner_subject_id", "subject_id", "person_id"] as const;
const BINDING_SELECTORS = ["local_binding_name", "local_binding_id"] as const;
const ROW_SELECTORS = ["connector_instance_id", "source_instance_id"] as const;

/**
 * The first request field that names something other than the code's own
 * binding, or null. A request never names the person (the code does). A
 * connector or binding it names must be the code's. A device it names must be
 * the device the code was redeemed for, and a pending code has no device,
 * connection or source yet. Call it before any read of the person's rows.
 */
export function enrollmentSelectorRefusal(
  scope: EnrollmentCodeScope,
  body: Readonly<Record<string, unknown>>,
  redeemedDeviceId: string | null
): string | null {
  requireEnrollmentCodeScope(scope);
  const present = (field: string) => Object.hasOwn(body, field) && body[field] !== undefined;
  for (const field of OWNER_SELECTORS) {
    if (present(field)) {
      return field;
    }
  }
  if (present("connector_id") && !(typeof body.connector_id === "string" && scope.sameConnector(body.connector_id))) {
    return "connector_id";
  }
  for (const field of BINDING_SELECTORS) {
    if (present(field) && body[field] !== scope.localBindingId) {
      return field;
    }
  }
  if (present("device_id") && (redeemedDeviceId === null || body.device_id !== redeemedDeviceId)) {
    return "device_id";
  }
  for (const field of ROW_SELECTORS) {
    if (present(field) && (redeemedDeviceId === null || typeof body[field] !== "string")) {
      return field;
    }
  }
  return null;
}

// --- Rows every write locks or checks, in this order ---

interface CodeRow {
  readonly device_id: string | null;
  readonly expires_at: string;
  readonly status: string;
}

const ACTIVE_OWNER_SQL = `SELECT subject_id FROM people
   WHERE subject_id = ? AND removed_at IS NULL AND paused_at IS NULL`;

const STORED_CODE_SQL = `SELECT status, device_id, expires_at FROM device_enrollment_codes
   WHERE enrollment_code_id = ? AND code_hash = ? AND owner_subject_id = ? AND connector_id = ? AND local_binding_id = ?`;

// The person's active device.
const OWNED_DEVICE_SQL = `SELECT d.device_id FROM device_exporters d
   WHERE d.device_id = ? AND d.owner_subject_id = ? AND d.status = 'active' AND d.revoked_at IS NULL`;

// The same, for a first redemption: no code was ever consumed for the device.
const UNREDEEMED_DEVICE_SQL = `SELECT d.device_id FROM device_exporters d
   WHERE d.device_id = ? AND d.owner_subject_id = ? AND d.status = 'active' AND d.revoked_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM device_enrollment_codes c
        WHERE c.device_id = d.device_id AND c.status = 'consumed'
     )`;

// The person's live connection.
const OWNED_CONNECTION_SQL = `SELECT ci.connector_id FROM connector_instances ci
   WHERE ci.connector_instance_id = ? AND ci.owner_subject_id = ? AND ci.status <> 'revoked'`;

// The code's binding on that device, pointing at that connection.
const BOUND_SOURCE_SQL = `SELECT s.connector_id FROM device_source_instances s
   JOIN device_exporters d ON d.device_id = s.device_id
  WHERE s.device_id = ? AND s.source_instance_id = ? AND s.local_binding_id = ? AND s.connector_instance_id = ?
    AND s.status <> 'revoked' AND d.owner_subject_id = ?`;

// The one state row the code may write: the connection's `$collection_scope`,
// stamped with the connection's own manifest generation and no collection
// revision (a `$` row is not connector state), only on the person's live
// connection.
const INITIAL_SCOPE_SQLITE_SQL = `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
   SELECT ?, ci.connector_instance_id, ?, ?, ?, ci.manifest_generation, NULL
     FROM connector_instances ci
    WHERE ci.connector_instance_id = ? AND ci.owner_subject_id = ? AND ci.status <> 'revoked'
   ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
     connector_id = excluded.connector_id,
     state_json = excluded.state_json,
     updated_at = excluded.updated_at,
     manifest_generation = excluded.manifest_generation,
     collection_revision = excluded.collection_revision`;

const INITIAL_SCOPE_POSTGRES_SQL = `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at, manifest_generation, collection_revision)
   SELECT $1::text, ci.connector_instance_id, $2::text, $3::jsonb, $4::text, ci.manifest_generation, NULL::bigint
     FROM connector_instances ci
    WHERE ci.connector_instance_id = $5 AND ci.owner_subject_id = $6 AND ci.status <> 'revoked'
   ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
     connector_id = EXCLUDED.connector_id,
     state_json = EXCLUDED.state_json,
     updated_at = EXCLUDED.updated_at,
     manifest_generation = EXCLUDED.manifest_generation,
     collection_revision = EXCLUDED.collection_revision`;

const CONSUME_CODE_SQL = `UPDATE device_enrollment_codes SET status = 'consumed', device_id = ?, consumed_at = ?
   WHERE enrollment_code_id = ? AND owner_subject_id = ? AND status = 'pending'`;

function toPostgres(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

function storedCodeBinds(scope: EnrollmentCodeScope): string[] {
  return [scope.enrollmentCodeId, scope.codeHash, scope.personId, scope.storedConnectorId, scope.localBindingId];
}

function refuseInactiveOwner(): never {
  throw new EnrollmentCodeRefusedError("owner_inactive", "Access for this enrollment code's owner has ended.");
}

function refuseChangedCode(): never {
  throw new EnrollmentCodeRefusedError("code_not_usable", "Enrollment code is invalid or already used.");
}

function refuseDevice(): never {
  throw new EnrollmentCodeRefusedError("device_not_eligible", "This device cannot be enrolled with this code.");
}

function refuseBinding(): never {
  throw new EnrollmentCodeRefusedError(
    "binding_mismatch",
    "The device and connection do not hold this enrollment code's binding."
  );
}

/** Expiry against the clock now, after the locks, not the request's start time. */
function assertNotExpiredNow(row: CodeRow): void {
  if (!(Date.parse(row.expires_at) > Date.now())) {
    throw new EnrollmentCodeRefusedError("code_expired", "Enrollment code has expired.");
  }
}

interface EnrollmentTarget {
  readonly deviceId: string;
  readonly sourceInstanceId: string;
  readonly connectorInstanceId: string;
}

function targetBinds(scope: EnrollmentCodeScope, target: EnrollmentTarget) {
  return {
    connection: [target.connectorInstanceId, scope.personId],
    device: [target.deviceId, scope.personId],
    source: [
      target.deviceId,
      target.sourceInstanceId,
      scope.localBindingId,
      target.connectorInstanceId,
      scope.personId,
    ],
  };
}

interface SqliteHandle {
  prepare: (sql: string) => {
    get: (...params: unknown[]) => unknown;
    all: (...params: unknown[]) => unknown[];
    run: (...params: unknown[]) => { changes: number | bigint };
  };
}

interface PostgresClient {
  query: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

function lockSqliteOwnerAndCode(db: SqliteHandle, scope: EnrollmentCodeScope): CodeRow {
  if (!db.prepare(ACTIVE_OWNER_SQL).get(scope.personId)) {
    refuseInactiveOwner();
  }
  const code = db.prepare(STORED_CODE_SQL).get(...storedCodeBinds(scope)) as CodeRow | undefined;
  if (!code) {
    refuseChangedCode();
  }
  return code;
}

async function lockPostgresOwnerAndCode(client: PostgresClient, scope: EnrollmentCodeScope): Promise<CodeRow> {
  // Shared lock on the person: a pause or removal updates this row, so it
  // waits for this write or this write sees the person inactive.
  const owner = await client.query(`${toPostgres(ACTIVE_OWNER_SQL)} FOR SHARE`, [scope.personId]);
  if (owner.rows.length === 0) {
    refuseInactiveOwner();
  }
  // The code row lock serializes every enrollment write for this code.
  const code = await client.query(`${toPostgres(STORED_CODE_SQL)} FOR UPDATE`, storedCodeBinds(scope));
  const row = code.rows[0] as CodeRow | undefined;
  if (!row) {
    refuseChangedCode();
  }
  return row;
}

/** Device, then connection, then source, each checked against the scope. */
function checkSqliteTarget(
  db: SqliteHandle,
  scope: EnrollmentCodeScope,
  target: EnrollmentTarget,
  device: "unredeemed" | "redeemed"
): void {
  const binds = targetBinds(scope, target);
  const deviceSql = device === "unredeemed" ? UNREDEEMED_DEVICE_SQL : OWNED_DEVICE_SQL;
  if (!db.prepare(deviceSql).get(...binds.device)) {
    refuseDevice();
  }
  const connection = db.prepare(OWNED_CONNECTION_SQL).get(...binds.connection) as { connector_id: string } | undefined;
  if (!(connection && scope.sameConnector(connection.connector_id))) {
    refuseBinding();
  }
  const source = db.prepare(BOUND_SOURCE_SQL).get(...binds.source) as { connector_id: string } | undefined;
  if (!(source && scope.sameConnector(source.connector_id))) {
    refuseBinding();
  }
}

async function lockPostgresTarget(
  client: PostgresClient,
  scope: EnrollmentCodeScope,
  target: EnrollmentTarget,
  device: "unredeemed" | "redeemed"
): Promise<void> {
  const binds = targetBinds(scope, target);
  // Redemption shares the device row (a concurrent revoke waits); a retry
  // rotation takes it exclusively, the same lock rotateDeviceCredential takes,
  // so exactly one credential stays active.
  const deviceSql =
    device === "unredeemed"
      ? `${toPostgres(UNREDEEMED_DEVICE_SQL)} FOR SHARE OF d`
      : `${toPostgres(OWNED_DEVICE_SQL)} FOR UPDATE OF d`;
  if ((await client.query(deviceSql, binds.device)).rows.length === 0) {
    refuseDevice();
  }
  const connection = await client.query(`${toPostgres(OWNED_CONNECTION_SQL)} FOR SHARE OF ci`, binds.connection);
  const connectionRow = connection.rows[0] as { connector_id: string } | undefined;
  if (!(connectionRow && scope.sameConnector(connectionRow.connector_id))) {
    refuseBinding();
  }
  const source = await client.query(`${toPostgres(BOUND_SOURCE_SQL)} FOR SHARE OF s`, binds.source);
  const sourceRow = source.rows[0] as { connector_id: string } | undefined;
  if (!(sourceRow && scope.sameConnector(sourceRow.connector_id))) {
    refuseBinding();
  }
}

// --- 1. First redemption ---

export interface EnrollmentRedemptionInput extends EnrollmentTarget {
  /** The effective scope the route resolved from the code and the device's request; null is a full pass. */
  readonly collectionScope: CollectionScope | null;
  /** The request time: the scope's `declared_at` and the code's `consumed_at`. */
  readonly at: string;
}

export type EnrollmentRedemption =
  /** This call consumed the code, wrote the connection's first `$collection_scope` and its receipt. */
  | { readonly kind: "redeemed"; readonly deviceId: string }
  /** Another presentation consumed the code first; this call wrote nothing. */
  | { readonly kind: "already_redeemed"; readonly deviceId: string | null };

export const COLLECTION_SCOPE_INITIALIZED_EVENT = "device.enroll.collection_scope_initialized";

/** The receipt that ties the first scope row to this enrollment. It carries no code, token or hash. */
function scopeInitializedReceipt(
  scope: EnrollmentCodeScope,
  input: EnrollmentRedemptionInput,
  stored: { readonly declared_at: string; readonly fingerprint: string }
): SpineEventInput {
  return {
    actor_id: input.deviceId,
    actor_type: "device_enrollment",
    data: {
      collection_scope_fingerprint: stored.fingerprint,
      connector_id: scope.connectorId,
      connector_instance_id: input.connectorInstanceId,
      declared_at: stored.declared_at,
      device_id: input.deviceId,
      enrollment_code_id: scope.enrollmentCodeId,
      local_binding_name: scope.localBindingId,
      reason: "first_redemption",
      source_instance_id: input.sourceInstanceId,
    },
    event_type: COLLECTION_SCOPE_INITIALIZED_EVENT,
    object_id: input.connectorInstanceId,
    object_type: "connector_instance",
    occurred_at: input.at,
    status: "success",
    subject_id: scope.personId,
    subject_type: "subject",
  };
}

function initialScopeBinds(scope: EnrollmentCodeScope, input: EnrollmentRedemptionInput, stateJson: string): unknown[] {
  // `updated_at` is the write's own clock, as the general state writer stamps it.
  return [
    scope.connectorId,
    COLLECTION_SCOPE_STATE_KEY,
    stateJson,
    new Date().toISOString(),
    input.connectorInstanceId,
    scope.personId,
  ];
}

function consumeBinds(scope: EnrollmentCodeScope, input: EnrollmentRedemptionInput): unknown[] {
  return [input.deviceId, input.at, scope.enrollmentCodeId, scope.personId];
}

function redeemSqliteEnrollmentCode(
  scope: EnrollmentCodeScope,
  input: EnrollmentRedemptionInput
): EnrollmentRedemption {
  return writeTransaction(() => {
    const db = getDb() as SqliteHandle;
    const code = lockSqliteOwnerAndCode(db, scope);
    if (code.status === "consumed") {
      return { deviceId: code.device_id, kind: "already_redeemed" };
    }
    if (code.status !== "pending") {
      refuseChangedCode();
    }
    checkSqliteTarget(db, scope, input, "unredeemed");
    assertNotExpiredNow(code);
    const stored = buildStoredCollectionScope(input.collectionScope, input.at);
    if (
      db.prepare(INITIAL_SCOPE_SQLITE_SQL).run(...initialScopeBinds(scope, input, JSON.stringify(stored))).changes !== 1
    ) {
      refuseBinding();
    }
    if (db.prepare(CONSUME_CODE_SQL).run(...consumeBinds(scope, input)).changes !== 1) {
      throw new Error("redeemEnrollmentCode: the locked pending code was not consumed");
    }
    appendSqliteSpineEventInTransaction(scopeInitializedReceipt(scope, input, stored), db as unknown as SpineDatabase);
    return { deviceId: input.deviceId, kind: "redeemed" };
  });
}

async function redeemPostgresEnrollmentCode(
  scope: EnrollmentCodeScope,
  input: EnrollmentRedemptionInput
): Promise<EnrollmentRedemption> {
  return await withPostgresTransaction(async (poolClient) => {
    const client = poolClient as unknown as PostgresClient;
    const code = await lockPostgresOwnerAndCode(client, scope);
    if (code.status === "consumed") {
      return { deviceId: code.device_id, kind: "already_redeemed" };
    }
    if (code.status !== "pending") {
      refuseChangedCode();
    }
    await lockPostgresTarget(client, scope, input, "unredeemed");
    assertNotExpiredNow(code);
    const stored = buildStoredCollectionScope(input.collectionScope, input.at);
    const written = await client.query(
      INITIAL_SCOPE_POSTGRES_SQL,
      initialScopeBinds(scope, input, JSON.stringify(stored))
    );
    if (written.rowCount !== 1) {
      refuseBinding();
    }
    const consumed = await client.query(toPostgres(CONSUME_CODE_SQL), consumeBinds(scope, input));
    if (consumed.rowCount !== 1) {
      throw new Error("redeemEnrollmentCode: the locked pending code was not consumed");
    }
    await appendPostgresSpineEventInTransaction(poolClient, scopeInitializedReceipt(scope, input, stored));
    return { deviceId: input.deviceId, kind: "redeemed" };
  });
}

/**
 * Consume a pending code for this device, write the connection's first
 * `$collection_scope` and record its receipt, together. Returns
 * `already_redeemed` with the winning device, writing nothing, when the code
 * was consumed first; the caller compares that device with its own.
 */
export async function redeemEnrollmentCode(
  scope: EnrollmentCodeScope,
  input: EnrollmentRedemptionInput
): Promise<EnrollmentRedemption> {
  requireEnrollmentCodeScope(scope);
  return isPostgresStorageBackend()
    ? await redeemPostgresEnrollmentCode(scope, input)
    : redeemSqliteEnrollmentCode(scope, input);
}

// --- 2. Retry of a redeemed code ---

/** What a retry may name; each named row must be the code's own. */
export interface RedeemedTargetSelector {
  readonly deviceId: string;
  readonly connectorInstanceId?: string | null;
  readonly sourceInstanceId?: string | null;
}

// One device's live rows for one binding: a handful at most, so no cap that could hide the named row.
const REDEEMED_SOURCES_SQL = `SELECT s.source_instance_id, s.connector_id AS source_connector_id,
         s.connector_instance_id, ci.connector_id AS connection_connector_id
    FROM device_source_instances s
    JOIN device_exporters d ON d.device_id = s.device_id
    JOIN connector_instances ci ON ci.connector_instance_id = s.connector_instance_id
   WHERE s.device_id = ? AND s.local_binding_id = ? AND s.status <> 'revoked'
     AND d.owner_subject_id = ? AND d.status = 'active' AND d.revoked_at IS NULL
     AND ci.owner_subject_id = ? AND ci.status <> 'revoked'
     AND (CAST(? AS TEXT) IS NULL OR s.connector_instance_id = ?)
     AND (CAST(? AS TEXT) IS NULL OR s.source_instance_id = ?)
   ORDER BY s.created_at, s.source_instance_id`;

interface RedeemedSourceRow {
  readonly connection_connector_id: string;
  readonly connector_instance_id: string;
  readonly source_connector_id: string;
  readonly source_instance_id: string;
}

/** True only for a code redeemed for exactly this device and still unexpired now. */
function codeRedeemedFor(code: CodeRow | undefined, deviceId: string): boolean {
  return code?.status === "consumed" && code.device_id === deviceId && Date.parse(code.expires_at) > Date.now();
}

function pickRedeemedTarget(
  scope: EnrollmentCodeScope,
  selector: RedeemedTargetSelector,
  rows: readonly RedeemedSourceRow[]
): EnrollmentTarget | null {
  // The SQL already binds the named ids; the checks repeat here so a query change cannot widen the match.
  const row = rows.find(
    (candidate) =>
      scope.sameConnector(candidate.source_connector_id) &&
      scope.sameConnector(candidate.connection_connector_id) &&
      (selector.connectorInstanceId == null || candidate.connector_instance_id === selector.connectorInstanceId) &&
      (selector.sourceInstanceId == null || candidate.source_instance_id === selector.sourceInstanceId)
  );
  return row
    ? {
        connectorInstanceId: row.connector_instance_id,
        deviceId: selector.deviceId,
        sourceInstanceId: row.source_instance_id,
      }
    : null;
}

function redeemedSourceBinds(scope: EnrollmentCodeScope, selector: RedeemedTargetSelector): (string | null)[] {
  const connectorInstanceId = selector.connectorInstanceId ?? null;
  const sourceInstanceId = selector.sourceInstanceId ?? null;
  return [
    selector.deviceId,
    scope.localBindingId,
    scope.personId,
    scope.personId,
    connectorInstanceId,
    connectorInstanceId,
    sourceInstanceId,
    sourceInstanceId,
  ];
}

/**
 * The device, source and connection a retry of this code would rotate, or
 * null when the code was not redeemed for exactly that device or the device no
 * longer holds the code's binding on its person's live connection. Checks that
 * the person is active before it reads any of their rows. Read only; the
 * rotation checks all of it again under its locks.
 */
export async function findRedeemedEnrollmentTarget(
  scope: EnrollmentCodeScope,
  selector: RedeemedTargetSelector
): Promise<EnrollmentTarget | null> {
  requireEnrollmentCodeScope(scope);
  if (isPostgresStorageBackend()) {
    return await withPostgresSnapshotRead(async (poolClient) => {
      const client = poolClient as unknown as PostgresClient;
      if ((await client.query(toPostgres(ACTIVE_OWNER_SQL), [scope.personId])).rows.length === 0) {
        refuseInactiveOwner();
      }
      const code = (await client.query(toPostgres(STORED_CODE_SQL), storedCodeBinds(scope))).rows[0] as
        | CodeRow
        | undefined;
      if (!codeRedeemedFor(code, selector.deviceId)) {
        return null;
      }
      const rows = await client.query(toPostgres(REDEEMED_SOURCES_SQL), redeemedSourceBinds(scope, selector));
      return pickRedeemedTarget(scope, selector, rows.rows as unknown as RedeemedSourceRow[]);
    });
  }
  const db = getDb() as SqliteHandle;
  if (!db.prepare(ACTIVE_OWNER_SQL).get(scope.personId)) {
    refuseInactiveOwner();
  }
  const code = db.prepare(STORED_CODE_SQL).get(...storedCodeBinds(scope)) as CodeRow | undefined;
  if (!codeRedeemedFor(code, selector.deviceId)) {
    return null;
  }
  const rows = db.prepare(REDEEMED_SOURCES_SQL).all(...redeemedSourceBinds(scope, selector));
  return pickRedeemedTarget(scope, selector, rows as RedeemedSourceRow[]);
}

export interface RedeemedCredentialRotationInput extends EnrollmentTarget {
  readonly credentialId: string;
  readonly tokenHash: string;
  readonly at: string;
}

function assertRedeemedFor(code: CodeRow, deviceId: string): void {
  if (code.status !== "consumed" || code.device_id !== deviceId) {
    throw new EnrollmentCodeRefusedError("device_not_eligible", "Enrollment code was consumed by another device.");
  }
}

function rotateSqliteRedeemedCredential(scope: EnrollmentCodeScope, input: RedeemedCredentialRotationInput): void {
  writeTransaction(() => {
    const db = getDb() as SqliteHandle;
    const code = lockSqliteOwnerAndCode(db, scope);
    assertRedeemedFor(code, input.deviceId);
    checkSqliteTarget(db, scope, input, "redeemed");
    assertNotExpiredNow(code);
    exec(referenceQueries.deviceExportersRevokeCredentialsForDevice, [input.at, input.deviceId]);
    exec(referenceQueries.deviceExportersInsertCredential, [
      input.credentialId,
      input.deviceId,
      input.tokenHash,
      "active",
      input.at,
      null,
      null,
    ]);
  });
}

async function rotatePostgresRedeemedCredential(
  scope: EnrollmentCodeScope,
  input: RedeemedCredentialRotationInput
): Promise<void> {
  await withPostgresTransaction(async (poolClient) => {
    const client = poolClient as unknown as PostgresClient;
    const code = await lockPostgresOwnerAndCode(client, scope);
    assertRedeemedFor(code, input.deviceId);
    await lockPostgresTarget(client, scope, input, "redeemed");
    assertNotExpiredNow(code);
    await client.query(
      `UPDATE device_ingest_credentials SET status = 'revoked', revoked_at = $1 WHERE device_id = $2 AND status <> 'revoked'`,
      [input.at, input.deviceId]
    );
    await client.query(
      `INSERT INTO device_ingest_credentials(credential_id, device_id, token_hash, status, created_at, last_used_at, revoked_at)
       VALUES($1, $2, $3, 'active', $4, NULL, NULL)`,
      [input.credentialId, input.deviceId, input.tokenHash, input.at]
    );
  });
}

/**
 * Replace the token of the device a redeemed code was consumed for (design
 * D2): revoke its credentials and add one active credential. Refuses unless
 * the person is active, the code is consumed for exactly this device and not
 * expired, and the device still holds the code's binding on the named live
 * connection of that person. The route records the existing rotation receipt.
 */
export async function rotateRedeemedEnrollmentCredential(
  scope: EnrollmentCodeScope,
  input: RedeemedCredentialRotationInput
): Promise<void> {
  requireEnrollmentCodeScope(scope);
  if (isPostgresStorageBackend()) {
    await rotatePostgresRedeemedCredential(scope, input);
    return;
  }
  rotateSqliteRedeemedCredential(scope, input);
}

/** The code-scoped operations, as one object the enroll route's context carries. */
export const deviceEnrollmentRedemptionStore = Object.freeze({
  findRedeemedEnrollmentTarget,
  redeemEnrollmentCode,
  rotateRedeemedEnrollmentCredential,
});

export type DeviceEnrollmentRedemptionStore = typeof deviceEnrollmentRedemptionStore;
