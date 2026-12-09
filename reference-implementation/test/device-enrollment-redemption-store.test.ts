// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The enrollment-code scope and its writes, on SQLite and PostgreSQL.
 *
 * Each engine runs on a disposable database with two people, A and B. A
 * database trigger logs every write of a connection's `$collection_scope`
 * row, so the tests count writes, not rows: an overwrite of the same row
 * counts. They check that the first scope write and its receipt happen once
 * per code and only with the code's redemption, that a failed redemption
 * leaves nothing, that A's code cannot write to B's device or connection, to
 * another of A's devices, or for a paused, removed or unknown person, and
 * that expiry is judged by the clock after the locks.
 *
 * The device, source and connection rows a redemption needs are seeded
 * directly: they are prepared before redemption by the device store, not by
 * this scope.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { requirePersonScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  COLLECTION_SCOPE_INITIALIZED_EVENT,
  EnrollmentCodeRefusedError,
  type EnrollmentCodeScope,
  enrollmentSelectorRefusal,
  findRedeemedEnrollmentTarget,
  personScopeFromEnrollmentCode,
  redeemEnrollmentCode,
  requireEnrollmentCodeScope,
  rotateRedeemedEnrollmentCredential,
  type StoredEnrollmentCode,
} from "../server/stores/device-enrollment-redemption-store.ts";
import {
  installPostgresEnrollmentScopeWriteLog,
  installSqliteEnrollmentScopeWriteLog,
} from "./helpers/enrollment-scope-write-log.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// Expiry is compared with the wall clock inside each write, so the fixture's times follow it.
const NOW_DATE = new Date();
const NOW = NOW_DATE.toISOString();
const EXPIRES = new Date(NOW_DATE.getTime() + 60 * 60 * 1000).toISOString();
const PERSON_A = "subject-a";
const PERSON_B = "subject-b";
const CONNECTOR = "codex";
const LEGACY_ALIAS = "openai-codex";
const SCOPE_KEY = "$collection_scope";

/** The route canonicalizes connector ids; this fixture has one legacy alias. */
function canonicalConnectorKey(connectorId: string): string | null {
  return connectorId === LEGACY_ALIAS ? CONNECTOR : connectorId === CONNECTOR ? CONNECTOR : null;
}

interface Engine {
  readonly name: string;
  readonly run: (sql: string, params?: readonly unknown[]) => Promise<void>;
  readonly rows: <T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
  readonly installScopeWriteLog: () => Promise<void>;
  readonly refuseConsume: (on: boolean) => Promise<void>;
  readonly refuseReceipt: (on: boolean) => Promise<void>;
}

function toPostgres(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

const sqliteEngine: Engine = {
  installScopeWriteLog: () => {
    installSqliteEnrollmentScopeWriteLog();
    return Promise.resolve();
  },
  name: "SQLite",
  refuseConsume: (on) => {
    getDb().exec(
      on
        ? `CREATE TRIGGER refuse_consume BEFORE UPDATE ON device_enrollment_codes WHEN NEW.status = 'consumed'
           BEGIN SELECT RAISE(ABORT, 'injected consume failure'); END;`
        : "DROP TRIGGER refuse_consume;"
    );
    return Promise.resolve();
  },
  refuseReceipt: (on) => {
    getDb().exec(
      on
        ? `CREATE TRIGGER refuse_receipt BEFORE INSERT ON spine_events WHEN NEW.event_type = '${COLLECTION_SCOPE_INITIALIZED_EVENT}'
           BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;`
        : "DROP TRIGGER refuse_receipt;"
    );
    return Promise.resolve();
  },
  rows: <T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
    Promise.resolve(
      getDb()
        .prepare(sql)
        .all(...params) as T[]
    ),
  run: (sql, params = []) => {
    getDb()
      .prepare(sql)
      .run(...params);
    return Promise.resolve();
  },
};

const postgresEngine: Engine = {
  installScopeWriteLog: installPostgresEnrollmentScopeWriteLog,
  name: "PostgreSQL",
  refuseConsume: async (on) => {
    await postgresQuery(
      on
        ? `CREATE FUNCTION refuse_consume() RETURNS trigger LANGUAGE plpgsql AS $fn$
           BEGIN
             IF NEW.status = 'consumed' THEN RAISE EXCEPTION 'injected consume failure'; END IF;
             RETURN NEW;
           END $fn$;
           CREATE TRIGGER refuse_consume BEFORE UPDATE ON device_enrollment_codes
             FOR EACH ROW EXECUTE FUNCTION refuse_consume();`
        : "DROP TRIGGER refuse_consume ON device_enrollment_codes; DROP FUNCTION refuse_consume();"
    );
  },
  refuseReceipt: async (on) => {
    await postgresQuery(
      on
        ? `CREATE FUNCTION refuse_receipt() RETURNS trigger LANGUAGE plpgsql AS $fn$
           BEGIN
             IF NEW.event_type = '${COLLECTION_SCOPE_INITIALIZED_EVENT}' THEN RAISE EXCEPTION 'injected receipt failure'; END IF;
             RETURN NEW;
           END $fn$;
           CREATE TRIGGER refuse_receipt BEFORE INSERT ON spine_events
             FOR EACH ROW EXECUTE FUNCTION refuse_receipt();`
        : "DROP TRIGGER refuse_receipt ON spine_events; DROP FUNCTION refuse_receipt();"
    );
  },
  rows: async <T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
    (await postgresQuery(toPostgres(sql), [...params])).rows as T[],
  run: async (sql, params = []) => {
    await postgresQuery(toPostgres(sql), [...params]);
  },
};

// --- Fixture rows ---

async function seedPerson(db: Engine, subjectId: string): Promise<void> {
  await db.run("INSERT INTO people(person_id, subject_id, name, created_at) VALUES(?, ?, ?, ?)", [
    `person-${subjectId}`,
    subjectId,
    subjectId,
    1,
  ]);
}

async function seedConnector(db: Engine): Promise<void> {
  await db.run("INSERT INTO connectors(connector_id, manifest, created_at) VALUES(?, ?, ?)", [
    CONNECTOR,
    JSON.stringify({
      connector_id: CONNECTOR,
      streams: [],
      version: "1.0.0",
    }),
    NOW,
  ]);
}

async function seedCode(
  db: Engine,
  code: {
    id: string;
    owner: string;
    binding: string;
    connectorId?: string;
    status?: string;
    deviceId?: string;
    expiresAt?: string;
  }
): Promise<StoredEnrollmentCode> {
  const stored: StoredEnrollmentCode = {
    codeHash: `hash-${code.id}`,
    connectorId: code.connectorId ?? CONNECTOR,
    deviceId: code.deviceId ?? null,
    enrollmentCodeId: code.id,
    expiresAt: code.expiresAt ?? EXPIRES,
    localBindingId: code.binding,
    ownerSubjectId: code.owner,
    status: code.status ?? "pending",
  };
  await db.run(
    `INSERT INTO device_enrollment_codes(enrollment_code_id, code_hash, owner_subject_id, connector_id, local_binding_id, device_id, status, created_at, expires_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      stored.enrollmentCodeId,
      stored.codeHash,
      stored.ownerSubjectId,
      stored.connectorId,
      stored.localBindingId,
      stored.deviceId,
      stored.status,
      NOW,
      stored.expiresAt,
    ]
  );
  return stored;
}

async function seedConnection(db: Engine, id: string, owner: string, binding: string): Promise<void> {
  await db.run(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, ?, 'active', 'local_device', ?, ?, ?)`,
    [id, owner, CONNECTOR, id, `binding:${binding}`, NOW, NOW]
  );
}

/** What the route does before redemption: point the device's source row at a connection. */
async function bindSource(db: Engine, deviceId: string, connectorInstanceId: string): Promise<void> {
  await db.run("UPDATE device_source_instances SET connector_instance_id = ? WHERE device_id = ?", [
    connectorInstanceId,
    deviceId,
  ]);
}

/** A device with one source row on a binding and one active credential. */
async function seedDevice(
  db: Engine,
  device: {
    deviceId: string;
    owner: string;
    connectorInstanceId: string;
    binding?: string;
  }
): Promise<void> {
  const { deviceId, owner, connectorInstanceId } = device;
  await db.run(
    `INSERT INTO device_exporters(device_id, owner_subject_id, display_name, status, created_at, updated_at)
     VALUES(?, ?, ?, 'active', ?, ?)`,
    [deviceId, owner, deviceId, NOW, NOW]
  );
  await db.run(
    `INSERT INTO device_source_instances(source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, source_kind, display_name, status, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'local_device', ?, 'active', ?, ?)`,
    [`src-${deviceId}`, deviceId, CONNECTOR, connectorInstanceId, device.binding ?? "laptop", deviceId, NOW, NOW]
  );
  await db.run(
    `INSERT INTO device_ingest_credentials(credential_id, device_id, token_hash, status, created_at)
     VALUES(?, ?, ?, 'active', ?)`,
    [`cred-${deviceId}`, deviceId, `token-${deviceId}`, NOW]
  );
}

function scopeFor(stored: StoredEnrollmentCode, now: Date = NOW_DATE): EnrollmentCodeScope {
  return personScopeFromEnrollmentCode({
    canonicalConnectorKey,
    now,
    presentedCodeHash: stored.codeHash,
    signedInPerson: null,
    stored,
  });
}

/** The repeat presentation's scope: made from the now-consumed stored row. */
function repeatScopeFor(stored: StoredEnrollmentCode, deviceId: string): EnrollmentCodeScope {
  return scopeFor({ ...stored, deviceId, status: "consumed" });
}

async function scopeWrites(db: Engine): Promise<{ connector_instance_id: string }[]> {
  return await db.rows("SELECT connector_instance_id FROM scope_write_log");
}

interface Receipt {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly object_id: string;
  readonly subject_id: string;
  readonly data: Record<string, unknown>;
  readonly raw: string;
}

async function receipts(db: Engine): Promise<Receipt[]> {
  const rows = await db.rows<{
    actor_id: string;
    actor_type: string;
    object_id: string;
    subject_id: string;
    data_json: unknown;
  }>("SELECT actor_id, actor_type, object_id, subject_id, data_json FROM spine_events WHERE event_type = ?", [
    COLLECTION_SCOPE_INITIALIZED_EVENT,
  ]);
  return rows.map(({ data_json, ...row }) => {
    const raw = typeof data_json === "string" ? data_json : JSON.stringify(data_json);
    return { ...row, data: JSON.parse(raw) as Record<string, unknown>, raw };
  });
}

async function codeRow(db: Engine, id: string) {
  const [row] = await db.rows<{
    status: string;
    device_id: string | null;
    consumed_at: string | null;
  }>("SELECT status, device_id, consumed_at FROM device_enrollment_codes WHERE enrollment_code_id = ?", [id]);
  assert.ok(row, `code ${id} exists`);
  return row;
}

async function credentials(db: Engine, deviceId: string) {
  return await db.rows<{
    credential_id: string;
    status: string;
    revoked_at: string | null;
  }>(
    "SELECT credential_id, status, revoked_at FROM device_ingest_credentials WHERE device_id = ? ORDER BY credential_id",
    [deviceId]
  );
}

function refusedWith(reason: string) {
  return (error: unknown) => error instanceof EnrollmentCodeRefusedError && error.reason === reason;
}

/**
 * A's first enrollment up to redemption, as the device store and the route
 * leave it: a device with its first credential, a source row on the code's
 * binding, and the person's connection it points at. The code stays pending
 * with no device (design D6).
 */
async function seedPendingEnrollment(
  db: Engine,
  stored: StoredEnrollmentCode,
  suffix: string,
  connectorInstanceId: string
) {
  const deviceId = `dev-${suffix}`;
  await seedConnection(db, connectorInstanceId, stored.ownerSubjectId, stored.localBindingId);
  await seedDevice(db, {
    binding: stored.localBindingId,
    connectorInstanceId,
    deviceId,
    owner: stored.ownerSubjectId,
  });
  return {
    redemption: {
      at: NOW,
      collectionScope: null,
      connectorInstanceId,
      deviceId,
      sourceInstanceId: `src-${deviceId}`,
    },
    scope: scopeFor(stored),
  };
}

// --- Scenarios, the same on both engines ---

async function firstRedemptionWritesScopeOnce(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption: pending, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  await db.run("UPDATE connector_instances SET manifest_generation = 7 WHERE connector_instance_id = 'cin-a'");
  const redemption = { ...pending, collectionScope: { since: "2026-11-01" } };

  // D6: before redemption the code is bound to nothing and nothing is written.
  assert.deepEqual(await codeRow(db, "code-a"), {
    consumed_at: null,
    device_id: null,
    status: "pending",
  });
  assert.equal((await scopeWrites(db)).length, 0);

  assert.deepEqual(await redeemEnrollmentCode(scope, redemption), {
    deviceId: "dev-a",
    kind: "redeemed",
  });
  assert.deepEqual(await codeRow(db, "code-a"), {
    consumed_at: NOW,
    device_id: "dev-a",
    status: "consumed",
  });
  assert.deepEqual(await scopeWrites(db), [{ connector_instance_id: "cin-a" }]);
  const [state] = await db.rows<{
    connector_id: string;
    state_json: unknown;
    manifest_generation: number | string;
    collection_revision: unknown;
  }>(
    "SELECT connector_id, state_json, manifest_generation, collection_revision FROM connector_state WHERE connector_instance_id = ? AND stream = ?",
    ["cin-a", SCOPE_KEY]
  );
  assert.ok(state);
  assert.equal(state.connector_id, CONNECTOR);
  assert.equal(Number(state.manifest_generation), 7, "the row carries the connection's manifest generation");
  assert.equal(state.collection_revision, null, "a `$` row advances no collection revision");
  const stateJson = typeof state.state_json === "string" ? JSON.parse(state.state_json) : state.state_json;
  assert.equal(stateJson.declared_at, NOW);
  assert.ok(String(stateJson.scope?.since).startsWith("2026-11-01"), "the stored scope is the requested one");
  assert.ok(stateJson.fingerprint, "the stored scope carries its fingerprint");

  // The receipt ties that row to this code and device, and carries no secret.
  const [receipt, ...extra] = await receipts(db);
  assert.equal(extra.length, 0);
  assert.ok(receipt);
  assert.deepEqual(
    {
      actor_id: receipt.actor_id,
      actor_type: receipt.actor_type,
      object_id: receipt.object_id,
      subject_id: receipt.subject_id,
    },
    {
      actor_id: "dev-a",
      actor_type: "device_enrollment",
      object_id: "cin-a",
      subject_id: PERSON_A,
    }
  );
  assert.deepEqual(receipt.data, {
    collection_scope_fingerprint: stateJson.fingerprint,
    connector_id: CONNECTOR,
    connector_instance_id: "cin-a",
    declared_at: NOW,
    device_id: "dev-a",
    enrollment_code_id: "code-a",
    local_binding_name: "laptop",
    reason: "first_redemption",
    // The event log tags every event that names a connector with its source.
    source: { id: CONNECTOR, kind: "connector" },
    source_instance_id: "src-dev-a",
  });
  assert.ok(!receipt.raw.includes(stored.codeHash) && !receipt.raw.includes("token-"), "no code hash or token");

  // A repeat presentation writes nothing and names the winner.
  assert.deepEqual(await redeemEnrollmentCode(scope, { ...redemption, collectionScope: null }), {
    deviceId: "dev-a",
    kind: "already_redeemed",
  });
  assert.equal((await scopeWrites(db)).length, 1, "the first scope write happened once for this code");
  assert.equal((await receipts(db)).length, 1, "one receipt for the one write");
}

async function retryRotatesOnlyTheRedeemedDevice(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  const pendingTarget = await findRedeemedEnrollmentTarget(scope, {
    deviceId: "dev-a",
  });
  assert.equal(pendingTarget, null, "a pending code has no retry target");
  await redeemEnrollmentCode(scope, redemption);
  await seedConnection(db, "cin-b", PERSON_B, "laptop");
  await seedDevice(db, {
    connectorInstanceId: "cin-b",
    deviceId: "dev-b",
    owner: PERSON_B,
  });
  await seedDevice(db, {
    connectorInstanceId: "cin-a",
    deviceId: "dev-a2",
    owner: PERSON_A,
  });

  const repeat = repeatScopeFor(stored, "dev-a");
  const target = {
    connectorInstanceId: "cin-a",
    deviceId: "dev-a",
    sourceInstanceId: "src-dev-a",
  };
  // The exact bound lookup: the redeemed device's own binding, and nothing a request names beyond it.
  assert.deepEqual(await findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" }), target);
  assert.deepEqual(await findRedeemedEnrollmentTarget(repeat, target), target);
  for (const selector of [
    { connectorInstanceId: "cin-b", deviceId: "dev-a" },
    { deviceId: "dev-a", sourceInstanceId: "src-dev-b" },
    { deviceId: "dev-a", sourceInstanceId: "src-dev-a2" },
    { deviceId: "dev-b" },
    { deviceId: "dev-a2" },
  ]) {
    assert.equal(await findRedeemedEnrollmentTarget(repeat, selector), null, JSON.stringify(selector));
  }

  const rotation = {
    ...target,
    at: NOW,
    credentialId: "cred-1",
    tokenHash: "token-1",
  };
  await rotateRedeemedEnrollmentCredential(repeat, rotation);
  await rotateRedeemedEnrollmentCredential(repeat, {
    ...rotation,
    credentialId: "cred-2",
    tokenHash: "token-2",
  });
  assert.deepEqual(await credentials(db, "dev-a"), [
    { credential_id: "cred-1", revoked_at: NOW, status: "revoked" },
    { credential_id: "cred-2", revoked_at: null, status: "active" },
    { credential_id: "cred-dev-a", revoked_at: NOW, status: "revoked" },
  ]);

  // Not for another person's device or connection, even when named exactly.
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...rotation,
      connectorInstanceId: "cin-b",
      credentialId: "cred-x",
      deviceId: "dev-b",
      sourceInstanceId: "src-dev-b",
    }),
    refusedWith("device_not_eligible")
  );
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...rotation,
      connectorInstanceId: "cin-b",
      credentialId: "cred-y",
    }),
    refusedWith("binding_mismatch")
  );
  // Not for another of A's own devices on the same binding and connection: only the redeemed device.
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...rotation,
      credentialId: "cred-z",
      deviceId: "dev-a2",
      sourceInstanceId: "src-dev-a2",
    }),
    refusedWith("device_not_eligible")
  );
  // Not for B's device even if the code row were pointed at it.
  await db.run("UPDATE device_enrollment_codes SET device_id = 'dev-b' WHERE enrollment_code_id = 'code-a'");
  assert.equal(
    await findRedeemedEnrollmentTarget(repeatScopeFor(stored, "dev-b"), {
      deviceId: "dev-b",
    }),
    null
  );
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...rotation,
      connectorInstanceId: "cin-b",
      credentialId: "cred-w",
      deviceId: "dev-b",
      sourceInstanceId: "src-dev-b",
    }),
    refusedWith("device_not_eligible")
  );
  await db.run("UPDATE device_enrollment_codes SET device_id = 'dev-a' WHERE enrollment_code_id = 'code-a'");

  // A revoked connection ends retries for its device.
  await db.run("UPDATE connector_instances SET status = 'revoked' WHERE connector_instance_id = 'cin-a'");
  assert.equal(await findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" }), null);
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...rotation,
      credentialId: "cred-v",
    }),
    refusedWith("binding_mismatch")
  );

  assert.deepEqual(await credentials(db, "dev-b"), [
    { credential_id: "cred-dev-b", revoked_at: null, status: "active" },
  ]);
  assert.deepEqual(await credentials(db, "dev-a2"), [
    { credential_id: "cred-dev-a2", revoked_at: null, status: "active" },
  ]);
  assert.equal((await credentials(db, "dev-a")).length, 3, "refused rotations wrote no credential");
  assert.equal((await scopeWrites(db)).length, 1, "rotation writes no collection scope");
  assert.equal((await receipts(db)).length, 1, "rotation writes no scope receipt");
}

async function failedRedemptionLeavesNothing(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  const nothingWritten = async (step: string) => {
    assert.deepEqual(await codeRow(db, "code-a"), { consumed_at: null, device_id: null, status: "pending" }, step);
    assert.equal((await scopeWrites(db)).length, 0, `${step}: the scope write rolled back`);
    assert.deepEqual(
      await db.rows("SELECT stream FROM connector_state WHERE connector_instance_id = ?", ["cin-a"]),
      []
    );
    assert.equal((await receipts(db)).length, 0, `${step}: no receipt`);
  };
  // The consume fails after the scope write.
  await db.refuseConsume(true);
  await assert.rejects(redeemEnrollmentCode(scope, redemption), /injected consume failure/);
  await db.refuseConsume(false);
  await nothingWritten("consume failure");
  // The receipt fails after the scope write and the consume.
  await db.refuseReceipt(true);
  await assert.rejects(redeemEnrollmentCode(scope, redemption), /injected receipt failure/);
  await db.refuseReceipt(false);
  await nothingWritten("receipt failure");
  // The retry after the failures redeems normally.
  assert.equal((await redeemEnrollmentCode(scope, redemption)).kind, "redeemed");
  assert.equal((await scopeWrites(db)).length, 1);
  assert.equal((await receipts(db)).length, 1);
}

async function codeCannotReachOtherRows(db: Engine): Promise<void> {
  await seedConnection(db, "cin-b", PERSON_B, "laptop");
  await seedDevice(db, {
    connectorInstanceId: "cin-b",
    deviceId: "dev-b",
    owner: PERSON_B,
  });
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption: base, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");

  // B's device, and A's device pointed at B's connection.
  await assert.rejects(
    redeemEnrollmentCode(scope, {
      ...base,
      connectorInstanceId: "cin-b",
      deviceId: "dev-b",
      sourceInstanceId: "src-dev-b",
    }),
    refusedWith("device_not_eligible")
  );
  await assert.rejects(
    redeemEnrollmentCode(scope, { ...base, connectorInstanceId: "cin-b" }),
    refusedWith("binding_mismatch")
  );
  // Even a source row that points at B's connection does not let A's code write there.
  await bindSource(db, "dev-a", "cin-b");
  await assert.rejects(
    redeemEnrollmentCode(scope, { ...base, connectorInstanceId: "cin-b" }),
    refusedWith("binding_mismatch")
  );
  await bindSource(db, "dev-a", "cin-a");

  // Another of A's devices that already finished enrolling with a different code.
  await seedConnection(db, "cin-a-old", PERSON_A, "desktop");
  await seedDevice(db, {
    binding: "desktop",
    connectorInstanceId: "cin-a-old",
    deviceId: "dev-a-old",
    owner: PERSON_A,
  });
  await seedCode(db, {
    binding: "desktop",
    deviceId: "dev-a-old",
    id: "code-old",
    owner: PERSON_A,
    status: "consumed",
  });
  await assert.rejects(
    redeemEnrollmentCode(scope, {
      ...base,
      connectorInstanceId: "cin-a-old",
      deviceId: "dev-a-old",
      sourceInstanceId: "src-dev-a-old",
    }),
    refusedWith("device_not_eligible")
  );
  // A's own connection for a different binding.
  await assert.rejects(
    redeemEnrollmentCode(scope, { ...base, connectorInstanceId: "cin-a-old" }),
    refusedWith("binding_mismatch")
  );

  // B's code does not open A's rows either.
  const storedB = await seedCode(db, {
    binding: "laptop",
    id: "code-b",
    owner: PERSON_B,
  });
  await assert.rejects(redeemEnrollmentCode(scopeFor(storedB), base), refusedWith("device_not_eligible"));

  assert.equal((await scopeWrites(db)).length, 0, "no refused redemption wrote a collection scope");
  assert.equal((await receipts(db)).length, 0);
  assert.equal((await codeRow(db, "code-a")).status, "pending");
  assert.equal((await codeRow(db, "code-b")).status, "pending");
  assert.deepEqual(await credentials(db, "dev-b"), [
    { credential_id: "cred-dev-b", revoked_at: null, status: "active" },
  ]);

  // A code row that changed after the scope was made (revoked) refuses every write.
  await db.run("UPDATE device_enrollment_codes SET status = 'revoked' WHERE enrollment_code_id = 'code-a'");
  await assert.rejects(redeemEnrollmentCode(scope, base), refusedWith("code_not_usable"));
}

async function inactiveOwnerIsRefused(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  const rotation = {
    ...redemption,
    credentialId: "cred-1",
    tokenHash: "token-1",
  };
  for (const [column, value] of [
    ["paused_at", 2],
    ["removed_at", 2],
  ] as const) {
    await db.run(`UPDATE people SET ${column} = ? WHERE subject_id = ?`, [value, PERSON_A]);
    await assert.rejects(redeemEnrollmentCode(scope, redemption), refusedWith("owner_inactive"));
    await db.run(`UPDATE people SET ${column} = NULL WHERE subject_id = ?`, [PERSON_A]);
  }
  // Redeemed while active; then the person is paused before a retry.
  await redeemEnrollmentCode(scope, redemption);
  const repeat = repeatScopeFor(stored, "dev-a");
  await db.run("UPDATE people SET paused_at = 3 WHERE subject_id = ?", [PERSON_A]);
  await assert.rejects(findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" }), refusedWith("owner_inactive"));
  await assert.rejects(rotateRedeemedEnrollmentCredential(repeat, rotation), refusedWith("owner_inactive"));
  assert.deepEqual(await credentials(db, "dev-a"), [
    { credential_id: "cred-dev-a", revoked_at: null, status: "active" },
  ]);
  // A person with no people row at all is not active (the check is positive).
  const storedGhost = await seedCode(db, {
    binding: "laptop",
    id: "code-ghost",
    owner: "subject-unknown",
  });
  await assert.rejects(redeemEnrollmentCode(scopeFor(storedGhost), redemption), refusedWith("owner_inactive"));
  assert.equal((await scopeWrites(db)).length, 1, "only the active redemption wrote a scope");
}

async function expiryIsJudgedAfterTheLocks(db: Engine): Promise<void> {
  // The request started while the code was live; it expired before the write took its locks.
  const requestStart = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const expiredAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const live = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption } = await seedPendingEnrollment(db, live, "a", "cin-a");
  await db.run("UPDATE device_enrollment_codes SET expires_at = ? WHERE enrollment_code_id = 'code-a'", [expiredAt]);
  const stored = { ...live, expiresAt: expiredAt };
  const scope = scopeFor(stored, requestStart);
  await assert.rejects(redeemEnrollmentCode(scope, redemption), refusedWith("code_expired"));
  assert.deepEqual(await codeRow(db, "code-a"), {
    consumed_at: null,
    device_id: null,
    status: "pending",
  });
  assert.equal((await scopeWrites(db)).length, 0);
  assert.equal((await receipts(db)).length, 0);

  // The same for a retry of a code redeemed earlier.
  await db.run(
    "UPDATE device_enrollment_codes SET status = 'consumed', device_id = 'dev-a' WHERE enrollment_code_id = 'code-a'"
  );
  const repeat = scopeFor({ ...stored, deviceId: "dev-a", status: "consumed" }, requestStart);
  assert.equal(await findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" }), null);
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(repeat, {
      ...redemption,
      credentialId: "cred-1",
      tokenHash: "token-1",
    }),
    refusedWith("code_expired")
  );
  assert.deepEqual(await credentials(db, "dev-a"), [
    { credential_id: "cred-dev-a", revoked_at: null, status: "active" },
  ]);
}

async function legacyAliasCodeUsesCanonicalConnector(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    connectorId: LEGACY_ALIAS,
    id: "code-alias",
    owner: PERSON_A,
  });
  const { redemption, scope } = await seedPendingEnrollment(db, stored, "alias", "cin-alias");
  assert.equal(scope.storedConnectorId, LEGACY_ALIAS);
  assert.equal(scope.connectorId, CONNECTOR);
  await redeemEnrollmentCode(scope, redemption);
  const [state] = await db.rows<{ connector_id: string }>(
    "SELECT connector_id FROM connector_state WHERE connector_instance_id = ? AND stream = ?",
    ["cin-alias", SCOPE_KEY]
  );
  assert.equal(state?.connector_id, CONNECTOR, "the scope row carries the canonical connector id");
  assert.equal((await receipts(db))[0]?.data.connector_id, CONNECTOR);
  // A source row that still carries the alias is the same connector for a retry.
  await db.run("UPDATE device_source_instances SET connector_id = ? WHERE device_id = 'dev-alias'", [LEGACY_ALIAS]);
  const repeat = repeatScopeFor(stored, "dev-alias");
  assert.deepEqual(await findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-alias" }), {
    connectorInstanceId: "cin-alias",
    deviceId: "dev-alias",
    sourceInstanceId: "src-dev-alias",
  });
  await rotateRedeemedEnrollmentCredential(repeat, {
    ...redemption,
    credentialId: "cred-alias",
    tokenHash: "token-alias",
  });
  assert.equal((await credentials(db, "dev-alias")).filter((row) => row.status === "active").length, 1);
}

async function concurrentRedemptionsWriteOnce(db: Engine): Promise<void> {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  const results = await Promise.all([1, 2, 3, 4].map(() => redeemEnrollmentCode(scopeFor(stored), redemption)));
  assert.deepEqual(results.map((result) => result.kind).sort(), [
    "already_redeemed",
    "already_redeemed",
    "already_redeemed",
    "redeemed",
  ]);
  assert.ok(results.every((result) => result.deviceId === "dev-a"));
  assert.equal((await scopeWrites(db)).length, 1);
  assert.equal((await receipts(db)).length, 1);
}

const SCENARIOS: readonly [string, (db: Engine) => Promise<void>][] = [
  ["the first redemption writes the collection scope and its receipt once", firstRedemptionWritesScopeOnce],
  ["a retry finds and rotates only the redeemed device's own binding", retryRotatesOnlyTheRedeemedDevice],
  ["a redemption that fails leaves the code pending, no scope and no receipt", failedRedemptionLeavesNothing],
  ["a code cannot write another person's or another enrollment's rows", codeCannotReachOtherRows],
  ["a paused, removed or unknown person's code writes nothing", inactiveOwnerIsRefused],
  ["a code that expired before the locks writes nothing", expiryIsJudgedAfterTheLocks],
  [
    "a code stored under a legacy connector alias writes the canonical connector",
    legacyAliasCodeUsesCanonicalConnector,
  ],
  ["concurrent redemptions of one code write the scope once", concurrentRedemptionsWriteOnce],
];

async function seedPeople(db: Engine): Promise<void> {
  await seedPerson(db, PERSON_A);
  await seedPerson(db, PERSON_B);
  await seedConnector(db);
  await db.installScopeWriteLog();
}

for (const [name, scenario] of SCENARIOS) {
  test(`SQLite: ${name}`, async () => {
    initDb(":memory:");
    try {
      await seedPeople(sqliteEngine);
      await scenario(sqliteEngine);
    } finally {
      closeDb();
    }
  });
}

const POSTGRES_SKIP = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

async function withPostgres(callback: (databaseUrl: string) => Promise<void>): Promise<void> {
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl ?? "",
      databaseName: `pdpp_enroll_redeem_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seedPeople(postgresEngine);
      await callback(databaseUrl);
    }
  );
}

for (const [name, scenario] of SCENARIOS) {
  test(`PostgreSQL: ${name}`, { skip: POSTGRES_SKIP }, async () => {
    await withPostgres(() => scenario(postgresEngine));
  });
}

/**
 * Hold one row in another transaction, start the redemptions, and release the
 * row only once every redemption is waiting on it. pg_stat_activity is a
 * per-transaction snapshot, so it is read from a client outside the holder.
 */
async function whileRowIsHeld<T>(
  databaseUrl: string,
  holdSql: string,
  waiters: number,
  start: () => Promise<T>[],
  beforeRelease: (holder: pg.Client) => Promise<void> = async () => undefined
): Promise<PromiseSettledResult<T>[]> {
  const holder = new pg.Client({ connectionString: databaseUrl });
  await holder.connect();
  const watcher = new pg.Client({ connectionString: databaseUrl });
  await watcher.connect();
  const lockWaiters = async () =>
    (
      await watcher.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"
      )
    ).rows[0]?.n;
  try {
    await holder.query("BEGIN");
    await holder.query(holdSql);
    const racing = start();
    for (let waited = 0; waited < 500 && (await lockWaiters()) !== waiters; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(await lockWaiters(), waiters, "every redemption waits on the held row");
    await beforeRelease(holder);
    await holder.query("COMMIT");
    return await Promise.allSettled(racing);
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    await holder.end();
    await watcher.end();
  }
}

test("PostgreSQL: redemptions held on the code row lock still write the scope once", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    const db = postgresEngine;
    const stored = await seedCode(db, {
      binding: "laptop",
      id: "code-a",
      owner: PERSON_A,
    });
    const { redemption } = await seedPendingEnrollment(db, stored, "a", "cin-a");
    const results = await whileRowIsHeld(
      databaseUrl,
      "SELECT 1 FROM device_enrollment_codes WHERE enrollment_code_id = 'code-a' FOR UPDATE",
      2,
      () => [redeemEnrollmentCode(scopeFor(stored), redemption), redeemEnrollmentCode(scopeFor(stored), redemption)]
    );
    assert.deepEqual(results.map((result) => (result.status === "fulfilled" ? result.value.kind : "rejected")).sort(), [
      "already_redeemed",
      "redeemed",
    ]);
    assert.equal((await scopeWrites(db)).length, 1);
    assert.equal((await receipts(db)).length, 1);
  });
});

test("PostgreSQL: a redemption waits on its connection row and rechecks it", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    const db = postgresEngine;
    const stored = await seedCode(db, {
      binding: "laptop",
      id: "code-a",
      owner: PERSON_A,
    });
    const { redemption, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
    // The connection is revoked while the redemption waits on it.
    const [result] = await whileRowIsHeld(
      databaseUrl,
      "SELECT 1 FROM connector_instances WHERE connector_instance_id = 'cin-a' FOR UPDATE",
      1,
      () => [redeemEnrollmentCode(scope, redemption)],
      async (holder) => {
        await holder.query("UPDATE connector_instances SET status = 'revoked' WHERE connector_instance_id = 'cin-a'");
      }
    );
    assert.equal(result?.status, "rejected");
    assert.ok(result?.status === "rejected" && refusedWith("binding_mismatch")(result.reason));
    assert.deepEqual(await codeRow(db, "code-a"), {
      consumed_at: null,
      device_id: null,
      status: "pending",
    });
    assert.equal((await scopeWrites(db)).length, 0);
    assert.equal((await receipts(db)).length, 0);
  });
});

/** A redeemed code-a for dev-a, plus the code-row states a retry lookup must refuse before any source read. */
async function seedRedeemedForLookup(db: Engine) {
  const stored = await seedCode(db, {
    binding: "laptop",
    id: "code-a",
    owner: PERSON_A,
  });
  const { redemption, scope } = await seedPendingEnrollment(db, stored, "a", "cin-a");
  await redeemEnrollmentCode(scope, redemption);
  await seedDevice(db, {
    connectorInstanceId: "cin-a",
    deviceId: "dev-a2",
    owner: PERSON_A,
  });
  const repeat = repeatScopeFor(stored, "dev-a");
  const target = {
    connectorInstanceId: "cin-a",
    deviceId: "dev-a",
    sourceInstanceId: "src-dev-a",
  };
  const pastExpiry = new Date(Date.now() - 60 * 1000).toISOString();
  const refusedCodeStates: [string, string, readonly unknown[], string][] = [
    ["expired since the request began", "UPDATE device_enrollment_codes SET expires_at = ?", [pastExpiry], "dev-a"],
    ["revoked after redemption", "UPDATE device_enrollment_codes SET status = 'revoked'", [], "dev-a"],
    ["back to pending", "UPDATE device_enrollment_codes SET status = 'pending'", [], "dev-a"],
    ["redeemed for another device", "UPDATE device_enrollment_codes SET status = status", [], "dev-a2"],
  ];
  const restore = async () =>
    await db.run(
      "UPDATE device_enrollment_codes SET status = 'consumed', device_id = 'dev-a', expires_at = ? WHERE enrollment_code_id = 'code-a'",
      [EXPIRES]
    );
  return { refusedCodeStates, repeat, restore, target };
}

test("SQLite: a retry lookup checks the code row before it reads any source row, and loads only the named row", async () => {
  initDb(":memory:");
  const prepared: string[] = [];
  __setSqlitePrepareObserverForTest((text) => prepared.push(text));
  try {
    await seedPeople(sqliteEngine);
    const { refusedCodeStates, repeat, restore, target } = await seedRedeemedForLookup(sqliteEngine);
    const sourceQueries = () => prepared.filter((text) => text.includes("FROM device_source_instances s"));
    prepared.length = 0;
    for (const [state, sql, params, deviceId] of refusedCodeStates) {
      await sqliteEngine.run(`${sql} WHERE enrollment_code_id = 'code-a'`, params);
      assert.equal(await findRedeemedEnrollmentTarget(repeat, { deviceId }), null, state);
      assert.deepEqual(sourceQueries(), [], `${state}: no source query ran`);
      await restore();
    }
    assert.deepEqual(await findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" }), target);
    const [sourceSql] = sourceQueries();
    assert.ok(sourceSql, "a live code's lookup reads the source rows");
    // Count, without changing, the rows each later source query loads.
    const statement = (
      getDb() as unknown as { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }
    ).prepare(sourceSql);
    const all = statement.all;
    const loaded: number[] = [];
    statement.all = (...args: unknown[]) => {
      const rows = all.apply(statement, args);
      loaded.push(rows.length);
      return rows;
    };
    assert.deepEqual(await findRedeemedEnrollmentTarget(repeat, target), target);
    // A named connection or source that is not the device's own loads no row at all.
    for (const selector of [
      { connectorInstanceId: "cin-other", deviceId: "dev-a" },
      { deviceId: "dev-a", sourceInstanceId: "src-dev-a2" },
      { connectorInstanceId: "cin-a", deviceId: "dev-a", sourceInstanceId: "src-dev-a2" },
    ]) {
      assert.equal(await findRedeemedEnrollmentTarget(repeat, selector), null, JSON.stringify(selector));
    }
    assert.deepEqual(loaded, [1, 0, 0, 0]);
  } finally {
    __setSqlitePrepareObserverForTest(null);
    closeDb();
  }
});

test("PostgreSQL: a retry lookup checks the code row before it reads any source row", {
  skip: POSTGRES_SKIP,
}, async () => {
  await withPostgres(async (databaseUrl) => {
    const db = postgresEngine;
    const { refusedCodeStates, repeat, restore, target } = await seedRedeemedForLookup(db);
    // While another transaction holds the source table, any read of it waits; a refused lookup must not.
    const holder = new pg.Client({ connectionString: databaseUrl });
    await holder.connect();
    const watcher = new pg.Client({ connectionString: databaseUrl });
    await watcher.connect();
    try {
      for (const [state, sql, params, deviceId] of refusedCodeStates) {
        await db.run(`${sql} WHERE enrollment_code_id = 'code-a'`, params);
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE device_source_instances IN ACCESS EXCLUSIVE MODE");
        let completed = false;
        const lookup = findRedeemedEnrollmentTarget(repeat, { deviceId })
          .catch((error: unknown) => error)
          .finally(() => {
            completed = true;
          });
        const deadline = performance.now() + 5000;
        while (!completed && performance.now() < deadline) {
          const waiting = await watcher.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
          );
          if (waiting.rows.length) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const completedBeforeUnlock = completed;
        await holder.query("COMMIT");
        assert.equal(await lookup, null, state);
        assert.ok(completedBeforeUnlock, `${state}: lookup completes while the source table is locked`);
        await restore();
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await watcher.end();
    }
    // Control: a live code's lookup does read the source table, so it waits on the same lock.
    const [found] = await whileRowIsHeld(
      databaseUrl,
      "LOCK TABLE device_source_instances IN ACCESS EXCLUSIVE MODE",
      1,
      () => [findRedeemedEnrollmentTarget(repeat, { deviceId: "dev-a" })]
    );
    assert.deepEqual(found, { status: "fulfilled", value: target });
    for (const selector of [
      { connectorInstanceId: "cin-other", deviceId: "dev-a" },
      { deviceId: "dev-a", sourceInstanceId: "src-dev-a2" },
    ]) {
      assert.equal(await findRedeemedEnrollmentTarget(repeat, selector), null, JSON.stringify(selector));
    }
  });
});

function pureScope(override: Partial<StoredEnrollmentCode> = {}, signedIn: string | null = null, presented?: string) {
  const stored: StoredEnrollmentCode = {
    codeHash: "hash-x",
    connectorId: CONNECTOR,
    deviceId: null,
    enrollmentCodeId: "code-x",
    expiresAt: EXPIRES,
    localBindingId: "laptop",
    ownerSubjectId: PERSON_A,
    status: "pending",
    ...override,
  };
  return personScopeFromEnrollmentCode({
    canonicalConnectorKey,
    now: NOW_DATE,
    presentedCodeHash: presented ?? stored.codeHash,
    signedInPerson: signedIn,
    stored,
  });
}

test("the enrollment code scope is checked, frozen and not a person scope", () => {
  assert.throws(() => pureScope({}, null, "hash-other"), refusedWith("code_mismatch"));
  assert.throws(() => pureScope({ status: "revoked" }), refusedWith("code_not_usable"));
  assert.throws(
    () => pureScope({ status: "consumed" }),
    refusedWith("code_not_usable"),
    "a consumed code names its device"
  );
  assert.throws(() => pureScope({ expiresAt: NOW }), refusedWith("code_expired"));
  assert.throws(() => pureScope({}, PERSON_B), refusedWith("signed_in_as_another_person"));
  assert.equal(pureScope({}, PERSON_A).personId, PERSON_A, "the code's own person may be signed in");

  const scope = pureScope();
  assert.ok(Object.isFrozen(scope));
  assert.throws(() => requirePersonScope(scope), /a person scope is required/);
  const forged = { ...scope };
  assert.throws(() => requireEnrollmentCodeScope(forged), /enrollment code scope is required/);
  assert.equal(requireEnrollmentCodeScope(scope), scope);
});

test("a request may name only the code's own connector, binding and redeemed device", () => {
  const scope = pureScope({ connectorId: LEGACY_ALIAS });
  const refusal = (body: Record<string, unknown>, redeemed: string | null = null) =>
    enrollmentSelectorRefusal(scope, body, redeemed);
  // What enroll clients send today.
  assert.equal(
    refusal({
      agent_version: "1",
      collection_scope: {},
      deviceLabel: "x",
      device_label: "x",
      enrollment_code: "c",
    }),
    null
  );
  // Never the person.
  for (const field of ["owner_subject_id", "subject_id", "person_id"]) {
    assert.equal(refusal({ [field]: PERSON_A }), field);
  }
  // The code's connector under either name, and its binding.
  assert.equal(
    refusal({
      connector_id: CONNECTOR,
      local_binding_id: "laptop",
      local_binding_name: "laptop",
    }),
    null
  );
  assert.equal(refusal({ connector_id: LEGACY_ALIAS }), null);
  assert.equal(refusal({ connector_id: "other" }), "connector_id");
  assert.equal(refusal({ connector_id: 7 }), "connector_id");
  assert.equal(refusal({ local_binding_name: "desktop" }), "local_binding_name");
  assert.equal(refusal({ local_binding_id: "desktop" }), "local_binding_id");
  // A pending code has no device, connection or source to name.
  for (const field of ["device_id", "connector_instance_id", "source_instance_id"]) {
    assert.equal(refusal({ [field]: "x" }), field);
  }
  // A redeemed code: only its own device; rows are then matched exactly by the store.
  assert.equal(
    refusal(
      {
        connector_instance_id: "cin-a",
        device_id: "dev-a",
        source_instance_id: "src",
      },
      "dev-a"
    ),
    null
  );
  assert.equal(refusal({ device_id: "dev-b" }, "dev-a"), "device_id");
  assert.equal(refusal({ connector_instance_id: 1 }, "dev-a"), "connector_instance_id");
  // An absent value is not a selector.
  assert.equal(refusal({ device_id: undefined }), null);
});

test("every enrollment operation refuses a scope this module did not make", async () => {
  const forged = {
    connectorId: CONNECTOR,
    kind: "enrollment_code",
    personId: PERSON_A,
  } as unknown as EnrollmentCodeScope;
  assert.throws(() => enrollmentSelectorRefusal(forged, {}, null), TypeError);
  await assert.rejects(findRedeemedEnrollmentTarget(forged, { deviceId: "d" }), TypeError);
  await assert.rejects(
    redeemEnrollmentCode(forged, {
      at: NOW,
      collectionScope: null,
      connectorInstanceId: "c",
      deviceId: "d",
      sourceInstanceId: "s",
    }),
    TypeError
  );
  await assert.rejects(
    rotateRedeemedEnrollmentCredential(forged, {
      at: NOW,
      connectorInstanceId: "c",
      credentialId: "x",
      deviceId: "d",
      sourceInstanceId: "s",
      tokenHash: "t",
    }),
    TypeError
  );
});
