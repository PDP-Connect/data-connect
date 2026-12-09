// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector observation run store (Collection Profile v0.2.0, data-connectors
 * spec sections 5.10.3 and 5.10.4) on both backends.
 *
 * Fixtures come from the typed runtime (`createObservationRun`), so retired
 * facts and runtime defects are produced by the same code that the runtime
 * uses, not hand-built. The Postgres cases skip unless PDPP_TEST_POSTGRES_URL
 * is set, as in checkpoint-withhold-store.test.ts.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createObservationRun,
  type Diagnosis,
  type DiagnosticDescriptors,
  type ObservationSnapshot,
  validateDiagnosticDescriptors,
} from "../runtime/observations.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import {
  CONNECTOR_OBSERVATION_RECORD_MAX_BYTES,
  CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR,
  type ConnectorObservationRunInput,
  type ConnectorObservationRunStore,
  ConnectorObservationStoreError,
  createConnectorObservationRunStore,
  getDefaultConnectorObservationStore,
  resetDefaultConnectorObservationStoreCache,
} from "../server/stores/connector-observation-store.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { CONNECTOR_ID_RENAMES, CONNECTOR_ID_RENAME_MIGRATION_ID } from "../server/connector-id-rename-migration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const NOW = "2026-11-02T00:00:00.000Z";
/** The person who owns every connection the harness seeds ("owner_local"). */
const OWNER = personScopeFromCheckedSubject("owner_local", "owner_session");
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const CAP = CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR;
const PRUNE_FAULT = /seeded prune fault/;
const INSERT_FAULT = /seeded insert fault/;

type FaultKind = "prune" | "insert";

/** One storage engine under test. Both implementations expose the same seams. */
interface Harness {
  corruptPayload: (connectorId: string, runId: string, payloadJson: string) => Promise<void>;
  deleteConnection: (connectorInstanceId: string) => Promise<void>;
  installFault: (kind: FaultKind) => Promise<void>;
  removeFault: (kind: FaultKind) => Promise<void>;
  reopen: () => Promise<void>;
  retainedSequences: (connectorId: string) => Promise<number[]>;
  rowCount: (connectorId: string) => Promise<number>;
  seedConnection: (connectorId: string, connectorInstanceId: string) => Promise<void>;
}

function uniq(tag: string): string {
  return `${tag}-${randomUUID()}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Runs a synchronous SQLite step; a throw becomes a rejection, as the async Postgres seam does. */
function settle<T>(step: () => T): Promise<T> {
  try {
    return Promise.resolve(step());
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Runs `step` for each item one at a time, in list order. Store sequence numbers
 * follow call order, so the writes must not interleave. A plain `await` loop is
 * flagged by noAwaitInLoops, and Promise.all would interleave them.
 */
function inOrder<T>(items: readonly T[], step: (item: T) => Promise<unknown>): Promise<void> {
  return items
    .reduce<Promise<unknown>>((done, item) => done.then(() => step(item)), Promise.resolve())
    .then(() => undefined);
}

/** Runtime-built snapshot: one retired fact, one auth failure, one runtime defect. */
function observedRun(tag: string): {
  descriptors: DiagnosticDescriptors;
  diagnosis: Diagnosis;
  doneBasis: string[];
  snapshot: ObservationSnapshot;
} {
  const descriptors = validateDiagnosticDescriptors({
    expectations: [{ id: "login_button", step: "login" }],
    rules: [{ id: "bad_password", kind: "auth", step: "login" }],
    steps: [{ id: "login" }],
  });
  const doneBasis = [`${tag}-auth`, `${tag}-expect`];
  const run = createObservationRun({ declared: true, descriptors });
  const expect = run.accept({
    attrs: {
      expectation: "login_button",
      final: "absent",
      states_seen: ["absent"],
    },
    fact: "element_expectation",
    id: `${tag}-expect`,
    step: "login",
    type: "OBSERVATION",
  });
  const auth = run.accept({
    attrs: { kind: "auth_failure", rule: "bad_password" },
    fact: "provider_message",
    id: `${tag}-auth`,
    step: "login",
    type: "OBSERVATION",
  });
  const retry = run.accept({
    attrs: {
      expectation: "login_button",
      final: "matched",
      states_seen: ["absent", "matched"],
    },
    fact: "element_expectation",
    id: `${tag}-retry`,
    resolves: [`${tag}-expect`],
    step: "login",
    type: "OBSERVATION",
  });
  // A runtime fact type from a connector is discarded and recorded as a defect.
  run.accept({ fact: "rule_match", id: `${tag}-forged`, type: "OBSERVATION" });
  for (const outcome of [expect, auth, retry]) {
    assert.equal(outcome.status, "accepted", "runtime fixture fact must be accepted");
  }
  return {
    descriptors,
    diagnosis: run.diagnose(doneBasis),
    doneBasis,
    snapshot: {
      ...run.snapshot(),
      connector_suggestions: [{ action: "refresh_credentials", attribution: "connector", origin: "done_error" }],
    },
  };
}

function runInput(connectorId: string, connectorInstanceId: string, runId: string): ConnectorObservationRunInput {
  const { descriptors, doneBasis, snapshot } = observedRun(runId);
  return { connectorId, connectorInstanceId, descriptors, doneBasis, runId, snapshot };
}

function storeOf(): ConnectorObservationRunStore {
  return getDefaultConnectorObservationStore();
}

async function expectStoreError(promise: Promise<unknown>, code: string, message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ConnectorObservationStoreError, `${message}: expected ConnectorObservationStoreError`);
    assert.equal(error.code, code, message);
    return true;
  });
}

function faultSql(kind: FaultKind, action: "install" | "remove"): string[] {
  const label = kind === "prune" ? "seeded prune fault" : "seeded insert fault";
  const event = kind === "prune" ? "DELETE" : "INSERT";
  const name = `observation_${kind}_fault`;
  if (action === "remove") {
    return [`DROP TRIGGER IF EXISTS ${name}`];
  }
  return [
    `CREATE TRIGGER ${name} BEFORE ${event} ON connector_observation_runs BEGIN SELECT RAISE(ABORT, '${label}'); END`,
  ];
}

function sqliteHarness(path: string): Harness {
  return {
    corruptPayload: (connectorId, runId, payloadJson) =>
      settle(() => {
        getDb()
          .prepare("UPDATE connector_observation_runs SET payload_json = ? WHERE connector_id = ? AND run_id = ?")
          .run(payloadJson, connectorId, runId);
      }),
    deleteConnection: (connectorInstanceId) =>
      settle(() => {
        getDb().prepare("DELETE FROM connector_instances WHERE connector_instance_id = ?").run(connectorInstanceId);
      }),
    installFault: (kind) =>
      settle(() => {
        for (const sql of faultSql(kind, "install")) {
          getDb().exec(sql);
        }
      }),
    removeFault: (kind) =>
      settle(() => {
        for (const sql of faultSql(kind, "remove")) {
          getDb().exec(sql);
        }
      }),
    reopen: () =>
      settle(() => {
        closeDb();
        initDb(path);
        resetDefaultConnectorObservationStoreCache();
      }),
    retainedSequences: (connectorId) =>
      settle(() => {
        const rows = getDb()
          .prepare(
            "SELECT recorded_seq AS seq FROM connector_observation_runs WHERE connector_id = ? ORDER BY recorded_seq"
          )
          .all(connectorId) as { seq: number }[];
        return rows.map((row) => Number(row.seq));
      }),
    rowCount: (connectorId) =>
      settle(() => {
        const row = getDb()
          .prepare("SELECT COUNT(*) AS n FROM connector_observation_runs WHERE connector_id = ?")
          .get(connectorId) as { n: number };
        return row.n;
      }),
    seedConnection: (connectorId, connectorInstanceId) =>
      settle(() => {
        getDb()
          .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)")
          .run(connectorId, NOW);
        getDb()
          .prepare(
            `INSERT OR IGNORE INTO connector_instances(
             connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
           ) VALUES (?, 'owner_local', ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
          )
          .run(connectorInstanceId, connectorId, connectorInstanceId, NOW, NOW);
      }),
  };
}

function postgresHarness(databaseUrl: string): Harness {
  return {
    async corruptPayload(connectorId, runId, payloadJson) {
      await postgresQuery(
        "UPDATE connector_observation_runs SET payload_json = $1 WHERE connector_id = $2 AND run_id = $3",
        [payloadJson, connectorId, runId]
      );
    },
    async deleteConnection(connectorInstanceId) {
      await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = $1", [connectorInstanceId]);
    },
    async installFault(kind) {
      const label = kind === "prune" ? "seeded prune fault" : "seeded insert fault";
      const event = kind === "prune" ? "DELETE" : "INSERT";
      const fn = `observation_${kind}_fault_fn`;
      await postgresQuery(
        `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${label}'; END $$`
      );
      await postgresQuery(
        `CREATE TRIGGER observation_${kind}_fault BEFORE ${event} ON connector_observation_runs FOR EACH STATEMENT EXECUTE FUNCTION ${fn}()`
      );
    },
    async removeFault(kind) {
      await postgresQuery(`DROP TRIGGER IF EXISTS observation_${kind}_fault ON connector_observation_runs`);
      await postgresQuery(`DROP FUNCTION IF EXISTS observation_${kind}_fault_fn()`);
    },
    async reopen() {
      await closePostgresStorage();
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      resetDefaultConnectorObservationStoreCache();
    },
    async retainedSequences(connectorId) {
      const result = await postgresQuery<{ seq: string | number }>(
        "SELECT recorded_seq AS seq FROM connector_observation_runs WHERE connector_id = $1 ORDER BY recorded_seq",
        [connectorId]
      );
      return result.rows.map((row) => Number(row.seq));
    },
    async rowCount(connectorId) {
      const result = await postgresQuery<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM connector_observation_runs WHERE connector_id = $1",
        [connectorId]
      );
      return result.rows[0]?.n ?? 0;
    },
    async seedConnection(connectorId, connectorInstanceId) {
      await postgresQuery(
        "INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING",
        [connectorId, "{}"]
      );
      await postgresQuery(
        `INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
         ) VALUES ($1, 'owner_local', $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)
         ON CONFLICT DO NOTHING`,
        [connectorInstanceId, connectorId, NOW]
      );
    },
  };
}

async function withSqlite(fn: (harness: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-observation-store-"));
  const path = join(dir, "pdpp.sqlite");
  resetDefaultConnectorObservationStoreCache();
  initDb(path);
  try {
    await fn(sqliteHarness(path));
  } finally {
    closeDb();
    resetDefaultConnectorObservationStoreCache();
    rmSync(dir, { force: true, recursive: true });
  }
}

async function withPostgres(fn: (harness: Harness) => Promise<void>): Promise<void> {
  const databaseUrl = POSTGRES_URL ?? "";
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  resetDefaultConnectorObservationStoreCache();
  try {
    await fn(postgresHarness(databaseUrl));
  } finally {
    await closePostgresStorage();
    resetDefaultConnectorObservationStoreCache();
  }
}

/** Seeds one connection per (connector, instance) pair, then writes runs for it. */
async function seedAndPut(
  harness: Harness,
  connectorId: string,
  connectorInstanceId: string,
  runIds: readonly string[]
): Promise<void> {
  await harness.seedConnection(connectorId, connectorInstanceId);
  await inOrder(runIds, (runId) => storeOf().put(runInput(connectorId, connectorInstanceId, runId)));
}

async function contractPersistsExactSnapshot(harness: Harness): Promise<void> {
  const c = uniq("c-persist");
  const i = uniq("i-persist");
  await harness.seedConnection(c, i);
  const input = runInput(c, i, "run-persist");
  await storeOf().put(input);

  const expected = {
    ...(JSON.parse(JSON.stringify(input)) as ConnectorObservationRunInput),
    diagnosis: observedRun("run-persist").diagnosis,
  };
  const readBack = await storeOf().get(OWNER, {
    connectorId: c,
    connectorInstanceId: i,
    runId: "run-persist",
  });
  assert.ok(readBack, "the record persists in the same process");
  assert.deepEqual(readBack.snapshot, expected.snapshot, "snapshot reads back exactly");
  assert.deepEqual(readBack.diagnosis, expected.diagnosis, "the derived diagnosis equals the runtime's");
  assert.deepEqual(readBack.doneBasis, expected.doneBasis, "the cited basis reads back exactly");
  assert.deepEqual(readBack.descriptors, expected.descriptors, "the declared descriptors read back exactly");
  assert.equal(readBack.runId, "run-persist");
  assert.equal(readBack.connectorId, c);
  assert.equal(readBack.connectorInstanceId, i);

  await harness.reopen();
  const afterReopen = await storeOf().get(OWNER, {
    connectorId: c,
    connectorInstanceId: i,
    runId: "run-persist",
  });
  assert.deepEqual(afterReopen?.snapshot, expected.snapshot, "snapshot survives a reopen unchanged");
  assert.deepEqual(afterReopen?.diagnosis, expected.diagnosis, "diagnosis survives a reopen unchanged");

  const retired = readBack.snapshot.facts.filter((fact) => fact.retired);
  assert.deepEqual(
    retired.map((fact) => fact.id),
    ["run-persist-expect"],
    "the retirement flag set by the runtime is read back as supplied"
  );
  assert.deepEqual(
    readBack.snapshot.defects.map((defect) => defect.class),
    ["protocol_violation"],
    "the runtime defect is read back as supplied"
  );
}

async function contractNamespaceAndInstanceSeparation(harness: Harness): Promise<void> {
  const c1 = uniq("c1");
  const c2 = uniq("c2");
  const i1 = uniq("i1");
  const i2 = uniq("i2");
  const i3 = uniq("i3");
  await harness.seedConnection(c1, i1);
  await harness.seedConnection(c1, i2);
  await harness.seedConnection(c2, i3);
  await storeOf().put(runInput(c1, i1, "shared"));
  await storeOf().put(runInput(c1, i2, "shared"));
  await storeOf().put(runInput(c2, i3, "shared"));

  const fromI1 = await storeOf().get(OWNER, {
    connectorId: c1,
    connectorInstanceId: i1,
    runId: "shared",
  });
  const fromI2 = await storeOf().get(OWNER, {
    connectorId: c1,
    connectorInstanceId: i2,
    runId: "shared",
  });
  assert.equal(fromI1?.connectorInstanceId, i1, "exact instance lookup returns its own record");
  assert.equal(fromI2?.connectorInstanceId, i2, "a sibling instance with the same run id is a separate record");
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c1,
      connectorInstanceId: uniq("i-missing"),
      runId: "shared",
    }),
    null,
    "an instance that did not write the run is not returned"
  );
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c2,
      connectorInstanceId: i1,
      runId: "shared",
    }),
    null,
    "a different connector cannot read another connector's record by instance"
  );

  const c1All = await storeOf().list(OWNER, { connectorId: c1 });
  assert.equal(c1All.length, 2, "list without an instance covers every instance of the connector");
  const c1OnlyI1 = await storeOf().list(OWNER, {
    connectorId: c1,
    connectorInstanceId: i1,
  });
  assert.deepEqual(
    c1OnlyI1.map((record) => record.connectorInstanceId),
    [i1],
    "list with an instance returns only that instance"
  );
  const c2Only = await storeOf().list(OWNER, { connectorId: c2 });
  assert.deepEqual(
    c2Only.map((record) => record.connectorId),
    [c2],
    "list never returns another connector's records"
  );
}

async function contractRetentionIsPerConnection(harness: Harness): Promise<void> {
  const c1 = uniq("c1-retain");
  const c2 = uniq("c2-retain");
  const i1 = uniq("i1-retain");
  const i2 = uniq("i2-retain");
  const i3 = uniq("i3-retain");
  await harness.seedConnection(c1, i1);
  await harness.seedConnection(c1, i2);
  await harness.seedConnection(c2, i3);
  // Retention is per connection (lead-approved): i1 overflows its own 8, i2 holds two.
  await inOrder(
    Array.from({ length: CAP + 2 }, (_, index) => index + 1),
    (n) => storeOf().put(runInput(c1, i1, `run-${pad(n)}`))
  );
  await inOrder(["other-01", "other-02"], (runId) => storeOf().put(runInput(c1, i2, runId)));
  await inOrder(
    Array.from({ length: 3 }, (_, index) => index + 1),
    (n) => storeOf().put(runInput(c2, i3, `run-${pad(n)}`))
  );

  const expectedRuns = Array.from({ length: CAP }, (_, index) => `run-${pad(CAP + 2 - index)}`);
  assert.deepEqual(
    (await storeOf().list(OWNER, { connectorId: c1, connectorInstanceId: i1 })).map((record) => record.runId),
    expectedRuns,
    "connection i1 retains exactly its 8 newest runs, newest first"
  );
  assert.deepEqual(
    (await storeOf().list(OWNER, { connectorId: c1, connectorInstanceId: i2 })).map((record) => record.runId),
    ["other-02", "other-01"],
    "a second connection of the same connector keeps all of its records"
  );
  assert.equal(await harness.rowCount(c1), CAP + 2, "the 8-record cap counts runs of one connection, not of the connector");
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c1,
      connectorInstanceId: i1,
      runId: "run-01",
    }),
    null,
    "the oldest run of connection i1 is pruned"
  );
  assert.ok(
    await storeOf().get(OWNER, {
      connectorId: c1,
      connectorInstanceId: i2,
      runId: "other-01",
    }),
    "the oldest run of the sibling connection is not pruned by i1's runs"
  );
  assert.equal(await harness.rowCount(c2), 3, "pruning connector c1 leaves connector c2 untouched");
  assert.ok(
    await storeOf().get(OWNER, {
      connectorId: c2,
      connectorInstanceId: i3,
      runId: "run-01",
    }),
    "connector c2 keeps its oldest record"
  );
}

async function contractOversizeRejectedBeforeMutation(harness: Harness): Promise<void> {
  const c = uniq("c-oversize");
  const i = uniq("i-oversize");
  await seedAndPut(
    harness,
    c,
    i,
    Array.from({ length: CAP }, (_, index) => `run-${pad(index + 1)}`)
  );
  const before = await harness.retainedSequences(c);
  const base = observedRun("oversize");
  const oversize = {
    connectorId: c,
    connectorInstanceId: i,
    descriptors: base.descriptors,
    doneBasis: base.doneBasis,
    runId: "run-oversize",
    snapshot: {
      ...base.snapshot,
      facts: [
        ...base.snapshot.facts,
        {
          attrs: {
            kind: "other",
            pad: "x".repeat(CONNECTOR_OBSERVATION_RECORD_MAX_BYTES),
          },
          fact: "provider_message",
          id: "pad",
          type: "OBSERVATION",
        },
      ],
    },
  } as unknown as ConnectorObservationRunInput;

  await expectStoreError(storeOf().put(oversize), "record_oversize", "an oversize record is rejected");
  assert.equal(await harness.rowCount(c), CAP, "an oversize write does not change the row count");
  assert.deepEqual(await harness.retainedSequences(c), before, "an oversize write does not prune or renumber");
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c,
      connectorInstanceId: i,
      runId: "run-oversize",
    }),
    null,
    "the rejected record is not stored"
  );
  assert.ok(
    await storeOf().get(OWNER, {
      connectorId: c,
      connectorInstanceId: i,
      runId: "run-01",
    }),
    "the oldest retained run survives a rejected write"
  );
}

async function contractRepeatPutIsIdempotent(harness: Harness): Promise<void> {
  const c1 = uniq("c1-repeat");
  const c2 = uniq("c2-repeat");
  const i1 = uniq("i1-repeat");
  const i3 = uniq("i3-repeat");
  await harness.seedConnection(c1, i1);
  await harness.seedConnection(c2, i3);
  const original = runInput(c1, i1, "dup");
  await storeOf().put(original);
  await storeOf().put(original);
  assert.equal(await harness.rowCount(c1), 1, "a repeat put of the same run does not grow the row count");

  const conflicting: ConnectorObservationRunInput = { ...original, doneBasis: [] };
  await expectStoreError(
    storeOf().put(conflicting),
    "record_conflict",
    "different content for the same run is rejected"
  );
  const stored = await storeOf().get(OWNER, {
    connectorId: c1,
    connectorInstanceId: i1,
    runId: "dup",
  });
  assert.equal(stored?.diagnosis.category, "auth_rejected", "the stored record keeps its original content");

  const other = runInput(c2, i3, "dup");
  await storeOf().put(other);
  const c1After = await storeOf().get(OWNER, {
    connectorId: c1,
    connectorInstanceId: i1,
    runId: "dup",
  });
  assert.deepEqual(c1After?.snapshot, original.snapshot, "a same-id run in another connector does not overwrite c1");
  assert.equal(
    (
      await storeOf().get(OWNER, {
        connectorId: c2,
        connectorInstanceId: i3,
        runId: "dup",
      })
    )?.connectorId,
    c2,
    "the other connector gets its own record"
  );
}

async function contractValidationAndLimit(harness: Harness): Promise<void> {
  const c = uniq("c-valid");
  const i = uniq("i-valid");
  await seedAndPut(
    harness,
    c,
    i,
    Array.from({ length: CAP + 2 }, (_, index) => `run-${pad(index + 1)}`)
  );

  await expectStoreError(
    storeOf().put({ ...runInput(c, i, "run-blank"), runId: "   " }),
    "record_invalid",
    "a blank run id is rejected"
  );
  const missingFacts = {
    ...runInput(c, i, "run-bad"),
    snapshot: { defects: [], truncated: false },
  } as unknown as ConnectorObservationRunInput;
  await expectStoreError(storeOf().put(missingFacts), "record_invalid", "a snapshot without facts is rejected");
  await inOrder(
    [
      { action: "refresh_credentials", attribution: "runtime", origin: "done_error" },
      { action: "arbitrary_action", attribution: "connector", origin: "done_error" },
      { action: "refresh_credentials", attribution: "connector", origin: "arbitrary_origin" },
      { action: "refresh_credentials", attribution: "connector", message: "private text", origin: "done_error" },
    ],
    (suggestion) => {
      const input = runInput(c, i, "invalid-suggestion");
      return expectStoreError(
        storeOf().put({
          ...input,
          snapshot: { ...input.snapshot, connector_suggestions: [suggestion] },
        } as unknown as ConnectorObservationRunInput),
        "record_invalid",
        "only closed connector-attributed suggestion fields may be persisted"
      );
    }
  );
  const excessiveSuggestions = runInput(c, i, "excessive-suggestions");
  await expectStoreError(
    storeOf().put({
      ...excessiveSuggestions,
      snapshot: {
        ...excessiveSuggestions.snapshot,
        connector_suggestions: Array.from({ length: 17 }, () => ({
          action: "refresh_credentials",
          attribution: "connector",
          origin: "done_error",
        })),
      },
    } as unknown as ConnectorObservationRunInput),
    "record_invalid",
    "suggestion storage is bounded by the sixteen portable action and origin pairs"
  );
  assert.equal(await harness.rowCount(c), CAP, "rejected records do not change the stored rows");

  assert.equal((await storeOf().list(OWNER, { connectorId: c, limit: 100 })).length, CAP, "list limit clamps to 8");
  assert.equal((await storeOf().list(OWNER, { connectorId: c, limit: 1 })).length, 1, "list honors a smaller limit");
  await assert.rejects(
    storeOf().list(OWNER, { connectorId: c, limit: 0 }),
    ConnectorObservationStoreError,
    "limit 0 is rejected"
  );
}

async function contractDeletingConnectionCascades(harness: Harness): Promise<void> {
  const c = uniq("c-cascade");
  const deleted = uniq("i-cascade-deleted");
  const sibling = uniq("i-cascade-sibling");
  await seedAndPut(harness, c, deleted, ["run-01", "run-02"]);
  await harness.seedConnection(c, sibling);
  await storeOf().put(runInput(c, sibling, "run-03"));
  assert.equal(await harness.rowCount(c), 3, "three runs are recorded before the deletion");

  await harness.deleteConnection(deleted);
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c,
      connectorInstanceId: deleted,
      runId: "run-01",
    }),
    null,
    "deleting a connection removes its run records through the foreign key"
  );
  assert.equal(await harness.rowCount(c), 1, "only the deleted connection's records are removed");
  assert.ok(
    await storeOf().get(OWNER, {
      connectorId: c,
      connectorInstanceId: sibling,
      runId: "run-03",
    }),
    "a sibling instance of the same connector keeps its record"
  );
}

async function contractRollsBackOnFault(harness: Harness): Promise<void> {
  const c = uniq("c-fault");
  const i = uniq("i-fault");
  await seedAndPut(
    harness,
    c,
    i,
    Array.from({ length: CAP }, (_, index) => `run-${pad(index + 1)}`)
  );
  const before = await harness.retainedSequences(c);

  await harness.installFault("prune");
  try {
    await assert.rejects(storeOf().put(runInput(c, i, "run-09")), PRUNE_FAULT, "a prune fault fails the write");
  } finally {
    await harness.removeFault("prune");
  }
  assert.equal(
    await storeOf().get(OWNER, {
      connectorId: c,
      connectorInstanceId: i,
      runId: "run-09",
    }),
    null,
    "the insert is rolled back when its prune fails"
  );
  assert.deepEqual(await harness.retainedSequences(c), before, "a rolled-back prune leaves sequences unchanged");

  await harness.installFault("insert");
  try {
    await assert.rejects(storeOf().put(runInput(c, i, "run-09")), INSERT_FAULT, "an insert fault fails the write");
  } finally {
    await harness.removeFault("insert");
  }
  assert.equal(await harness.rowCount(c), CAP, "a failed insert leaves the retained rows as they were");
  assert.deepEqual(await harness.retainedSequences(c), before, "a failed insert leaves sequences unchanged");

  await storeOf().put(runInput(c, i, "run-09"));
  assert.equal(await harness.rowCount(c), CAP, "after the faults are removed the write succeeds and prunes once");
}

async function contractConcurrentPutsKeepRetention(harness: Harness): Promise<void> {
  const c = uniq("c-race");
  const other = uniq("c-race-other");
  const instances = [uniq("i-race-a"), uniq("i-race-b"), uniq("i-race-c")];
  await inOrder(instances, (instance) => harness.seedConnection(c, instance));
  const otherInstance = uniq("i-race-other");
  await harness.seedConnection(other, otherInstance);
  const total = 3 * CAP;
  const writes = Array.from({ length: total }, (_, index) =>
    storeOf().put(runInput(c, instances[index % instances.length] ?? "", `run-${pad(index + 1)}`))
  );
  await Promise.all(writes);

  // Retention is per connection (lead-approved): each of the three connections wrote exactly 8.
  assert.equal(await harness.rowCount(c), total, "concurrent writers keep 8 records for each connection");
  assert.deepEqual(
    await harness.retainedSequences(c),
    Array.from({ length: total }, (_, index) => index + 1),
    "every write took a distinct sequence, shared by the connector's connections"
  );

  const same = runInput(other, otherInstance, "same");
  await Promise.all([storeOf().put(same), storeOf().put(same)]);
  assert.equal(await harness.rowCount(other), 1, "concurrent identical puts store one row");
}

async function contractRejectsMalformedElements(harness: Harness): Promise<void> {
  const c = uniq("c-elements");
  const i = uniq("i-elements");
  await harness.seedConnection(c, i);
  const base = runInput(c, i, "run-elements");
  const goodFact = base.snapshot.facts[0];
  const goodDefect = base.snapshot.defects[0];
  assert.ok(goodFact && goodDefect, "the runtime fixture has a fact and a defect");
  const malformed: [string, ConnectorObservationRunInput["snapshot"]][] = [
    ["a string fact", { ...base.snapshot, facts: ["x"] } as never],
    ["a null fact", { ...base.snapshot, facts: [null] } as never],
    ["a fact of an unknown type", { ...base.snapshot, facts: [{ ...goodFact, fact: "credential_submission" }] } as never],
    ["a fact with free text in its attrs", { ...base.snapshot, facts: [{ ...goodFact, attrs: { note: "private text" } }] } as never],
    ["a fact without a retired flag", { ...base.snapshot, facts: [{ ...goodFact, retired: undefined }] } as never],
    ["a number defect", { ...base.snapshot, defects: [7] } as never],
    ["a defect of an unknown class", { ...base.snapshot, defects: [{ ...goodDefect, class: "free_text" }] } as never],
    ["a defect carrying connector text", { ...base.snapshot, defects: [{ ...goodDefect, message: "private text" }] } as never],
  ];
  await inOrder(malformed, ([label, snapshot]) =>
    expectStoreError(storeOf().put({ ...base, runId: "run-bad-element", snapshot }), "record_invalid", label)
  );
  assert.equal(await harness.rowCount(c), 0, "a rejected record mutates nothing");
  await storeOf().put(base);
  assert.equal(await harness.rowCount(c), 1, "the runtime-built record is still accepted");
}

/**
 * The diagnosis is not stored. Rewriting the stored inputs changes what a read
 * derives, which a persisted verdict could not do.
 */
async function contractDiagnosisIsDerivedOnRead(harness: Harness): Promise<void> {
  const c = uniq("c-derive");
  const i = uniq("i-derive");
  await harness.seedConnection(c, i);
  const input = runInput(c, i, "run-derive");
  await storeOf().put(input);
  const key = { connectorId: c, connectorInstanceId: i, runId: "run-derive" };
  assert.equal((await storeOf().get(OWNER, key))?.diagnosis.category, "auth_rejected");

  const stored = (inputs: { descriptors: unknown; doneBasis: unknown }): string =>
    JSON.stringify({ ...inputs, snapshot: input.snapshot });
  await harness.corruptPayload(c, "run-derive", stored({ descriptors: input.descriptors, doneBasis: [] }));
  assert.equal((await storeOf().get(OWNER, key))?.diagnosis.category, "unknown", "a run that cited nothing derives unknown");

  await harness.corruptPayload(
    c,
    "run-derive",
    stored({ descriptors: { expectations: [], rules: [], steps: [] }, doneBasis: input.doneBasis })
  );
  assert.equal(
    (await storeOf().get(OWNER, key))?.diagnosis.category,
    "unknown",
    "undeclared descriptors leave the cited facts supporting nothing"
  );

  await harness.corruptPayload(c, "run-derive", stored({ descriptors: { steps: "x" }, doneBasis: input.doneBasis }));
  await expectStoreError(storeOf().get(OWNER, key), "record_invalid", "stored descriptors that are not valid fail the read");
}

async function contractListSkipsCorruptRows(harness: Harness): Promise<void> {
  const c = uniq("c-corrupt");
  const i = uniq("i-corrupt");
  await seedAndPut(harness, c, i, ["run-01", "run-02", "run-03"]);
  await harness.corruptPayload(c, "run-02", '{"snapshot":{"facts":["x"],"defects":[],"truncated":false}}');
  const listed = await storeOf().list(OWNER, { connectorId: c });
  assert.deepEqual(
    listed.map((record) => record.runId),
    ["run-03", "run-01"],
    "one corrupt row must not hide the connector's other records"
  );
  await expectStoreError(storeOf().get(OWNER, { connectorId: c, connectorInstanceId: i, runId: "run-02" }), "record_invalid", "a direct read of the corrupt row fails");
  await harness.corruptPayload(c, "run-03", "not json");
  assert.deepEqual(
    (await storeOf().list(OWNER, { connectorId: c })).map((record) => record.runId),
    ["run-01"],
    "an unparseable payload is skipped the same way"
  );
}

async function retainedRenameHistory(harness: Harness, postgres: boolean): Promise<void> {
  const instance = uniq("rename-history");
  await harness.seedConnection("claude-code", instance);
  await harness.seedConnection("claude_code", instance);
  const current = runInput("claude-code", instance, "shared");
  const retired = { ...runInput("claude_code", instance, "shared"), doneBasis: [] };
  await storeOf().put(retired);
  await storeOf().put(current);
  await storeOf().put(runInput("claude_code", instance, "old-only"));
  const unrelatedInstance = uniq("unrelated");
  const unrelated = runInput("unrelated-history", unrelatedInstance, uniq("untouched"));
  await harness.seedConnection("unrelated-history", unrelatedInstance);
  await storeOf().put(unrelated);
  if (postgres) await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id = $1", [CONNECTOR_ID_RENAME_MIGRATION_ID]);
  await harness.reopen();
  const history = await storeOf().list(OWNER, { connectorId: "claude-code" });
  assert.deepEqual(history.map(row => [row.connectorId, row.runId]), [
    ["claude-code", "shared"], ["claude-code", "old-only"], ["claude_code", "shared"],
  ]);
  assert.deepEqual(await storeOf().list(OWNER, { connectorId: "claude-code", connectorInstanceId: instance }), history);
  assert.deepEqual((await storeOf().get(OWNER, { connectorId: "claude-code", connectorInstanceId: instance, runId: "shared" }))?.doneBasis, current.doneBasis);
  // Removing the current row exposes the retained conflicting row through get.
  if (postgres) await postgresQuery("DELETE FROM connector_observation_runs WHERE connector_id = 'claude-code' AND run_id = 'shared'");
  else getDb().prepare("DELETE FROM connector_observation_runs WHERE connector_id = 'claude-code' AND run_id = 'shared'").run();
  assert.equal((await storeOf().get(OWNER, { connectorId: "claude-code", connectorInstanceId: instance, runId: "shared" }))?.connectorId, "claude_code");
  for (let i = 0; i < CAP; i++) {
    await storeOf().put(runInput("claude-code", instance, `later-${i}`));
    if (i === CAP - 3) {
      assert.equal(await harness.rowCount("claude_code"), 1, "retired row survives while inside merged latest eight");
      assert.equal(await harness.rowCount("claude-code"), CAP - 1);
    }
  }
  assert.equal(await harness.rowCount("claude_code"), 0, "prune removes the retired row outside merged latest eight");
  assert.deepEqual((await storeOf().list(OWNER, { connectorId: "claude-code" })).map(row => row.runId), Array.from({ length: CAP }, (_, i) => `later-${CAP - 1 - i}`));
  assert.equal(await harness.rowCount("claude-code"), CAP);
  assert.ok(await storeOf().get(OWNER, unrelated), "merged prune leaves unrelated connectors alone");
  await harness.deleteConnection(instance);
  await harness.deleteConnection(unrelatedInstance);
}

test("SQLite connector observation store: retained rename history reads and prunes across spellings", () => withSqlite(h => retainedRenameHistory(h, false)));
test("Postgres connector observation store: retained rename history reads and prunes across spellings", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => withPostgres(h => retainedRenameHistory(h, true)));

async function highRetiredRenameHistory(harness: Harness, postgres: boolean, migrate = true, fromV2Receipt = false): Promise<void> {
  const instance = uniq("high-retired-history");
  await harness.seedConnection("claude-code", instance);
  await harness.seedConnection("claude_code", instance);
  for (let i = 1; i <= CAP; i++) {
    for (const connectorId of ["claude_code", "claude-code"]) {
      const input = runInput(connectorId, instance, `shared-${i}`);
      const payload = JSON.stringify({ descriptors: input.descriptors, snapshot: input.snapshot, doneBasis: connectorId === "claude_code" ? [] : input.doneBasis });
      const params = [connectorId, instance, input.runId, connectorId === "claude_code" ? 100 + i : i, NOW, payload];
      if (postgres) await postgresQuery("INSERT INTO connector_observation_runs VALUES ($1, $2, $3, $4, 1, $5, $6)", params);
      else getDb().prepare("INSERT INTO connector_observation_runs VALUES (?, ?, ?, ?, 1, ?, ?)").run(...params);
    }
  }
  if (migrate) {
    if (postgres && fromV2Receipt) {
      // A store that completed v2 kept this shape: its receipt names v2, so only the v3 id makes it run again.
      await postgresQuery("UPDATE storage_migration_ledger SET migration_id = 'renamed_connector_ids_v2' WHERE migration_id = $1", [CONNECTOR_ID_RENAME_MIGRATION_ID]);
    } else if (postgres) {
      await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id = $1", [CONNECTOR_ID_RENAME_MIGRATION_ID]);
    }
    await harness.reopen();
    if (postgres && fromV2Receipt) {
      const receipts = await postgresQuery("SELECT migration_id, status FROM storage_migration_ledger WHERE migration_id LIKE 'renamed_connector_ids_%' ORDER BY migration_id");
      assert.deepEqual(receipts.rows, [{ migration_id: "renamed_connector_ids_v2", status: "complete" }, { migration_id: CONNECTOR_ID_RENAME_MIGRATION_ID, status: "complete" }]);
    }
    for (let i = 1; i <= CAP; i++) {
      const current = runInput("claude-code", instance, `shared-${i}`);
      assert.deepEqual((await storeOf().get(OWNER, current))?.doneBasis, current.doneBasis, "current payload wins over high retired history");
    }
    assert.deepEqual(await harness.retainedSequences("claude_code"), [-7, -6, -5, -4, -3, -2, -1, 0], "retired order fits below current minimum 1");
  }
  const fresh = runInput("claude-code", instance, "fresh");
  await storeOf().put(fresh);
  assert.ok(await storeOf().get(OWNER, fresh), "new canonical run survives its prune");
  assert.deepEqual((await storeOf().list(OWNER, { connectorId: "claude-code" })).map(row => row.runId), ["fresh", "shared-8", "shared-7", "shared-6", "shared-5", "shared-4", "shared-3", "shared-2"]);
  assert.equal(await harness.rowCount("claude_code"), migrate ? 0 : 7);
  assert.deepEqual(await harness.retainedSequences("claude-code"), migrate ? [2, 3, 4, 5, 6, 7, 8, 9] : [109], "allocation follows the group maximum even without migration");
  await harness.deleteConnection(instance);
}

test("SQLite connector observation store: high retired history stays older after rename", () => withSqlite(h => highRetiredRenameHistory(h, false)));
test("Postgres connector observation store: high retired history stays older after rename", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => withPostgres(h => highRetiredRenameHistory(h, true)));
test("Postgres connector observation store: a store that completed the v2 rename re-runs once and ends rebased", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => withPostgres(h => highRetiredRenameHistory(h, true, true, true)));
test("SQLite connector observation store: allocation follows high retired history without migration", () => withSqlite(h => highRetiredRenameHistory(h, false, false)));
test("Postgres connector observation store: allocation follows high retired history without migration", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => withPostgres(h => highRetiredRenameHistory(h, true, false)));

test("SQLite connector observation store: persists, reopens and reads back the exact snapshot", async () => {
  await withSqlite(contractPersistsExactSnapshot);
});

test("SQLite connector observation store: derives the diagnosis from the stored inputs on every read", async () => {
  await withSqlite(contractDiagnosisIsDerivedOnRead);
});

test("SQLite connector observation store: separates connector namespace and exact instance", async () => {
  await withSqlite(contractNamespaceAndInstanceSeparation);
});

test("SQLite connector observation store: retains 8 runs per connection", async () => {
  await withSqlite(contractRetentionIsPerConnection);
});

test("SQLite connector observation store: rejects an oversize record before any mutation", async () => {
  await withSqlite(contractOversizeRejectedBeforeMutation);
});

test("SQLite connector observation store: a repeat put is idempotent and never takes another connector's run", async () => {
  await withSqlite(contractRepeatPutIsIdempotent);
});

test("SQLite connector observation store: validates identity and clamps list limit to 8", async () => {
  await withSqlite(contractValidationAndLimit);
});

test("SQLite connector observation store: rolls back the write when the prune or insert faults", async () => {
  await withSqlite(contractRollsBackOnFault);
});

test("SQLite connector observation store: deleting a connection cascades its run records", async () => {
  await withSqlite(contractDeletingConnectionCascades);
});

test("SQLite connector observation store: rejects malformed fact and defect elements", async () => {
  await withSqlite(contractRejectsMalformedElements);
});

test("SQLite connector observation store: list skips a corrupt stored row", async () => {
  await withSqlite(contractListSkipsCorruptRows);
});

test("Postgres connector observation store: rejects malformed fact and defect elements", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractRejectsMalformedElements);
});

test("Postgres connector observation store: list skips a corrupt stored row", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractListSkipsCorruptRows);
});

test("Postgres connector observation store: persists, reopens and reads back the exact snapshot", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractPersistsExactSnapshot);
});

test("Postgres connector observation store: separates connector namespace and exact instance", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractNamespaceAndInstanceSeparation);
});

test("Postgres connector observation store: retains 8 runs per connection", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractRetentionIsPerConnection);
});

test("Postgres connector observation store: rejects an oversize record before any mutation", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractOversizeRejectedBeforeMutation);
});

test("Postgres connector observation store: a repeat put is idempotent and never takes another connector's run", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractRepeatPutIsIdempotent);
});

test("Postgres connector observation store: derives the diagnosis from the stored inputs on every read", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractDiagnosisIsDerivedOnRead);
});

test("Postgres connector observation store: validates identity and clamps list limit to 8", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractValidationAndLimit);
});

test("Postgres connector observation store: rolls back the write when the prune or insert faults", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractRollsBackOnFault);
});

test("Postgres connector observation store: concurrent puts keep retention and unique sequences", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractConcurrentPutsKeepRetention);
});

test("Postgres connector observation store: deleting a connection cascades its run records", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withPostgres(contractDeletingConnectionCascades);
});

async function contractWriteWaitIsBounded(harness: Harness): Promise<void> {
  const c = uniq("c-lock");
  const i = uniq("i-lock");
  await harness.seedConnection(c, i);
  const bounded = createConnectorObservationRunStore({ writeTimeoutMs: 300 });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked: () => void = () => undefined;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  // Another transaction keeps this connector's writer lock, as a stalled writer would.
  const holder = withPostgresTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `connector_observation_runs:${c}`,
    ]);
    locked();
    await held;
  });
  try {
    await lockTaken;
    const started = Date.now();
    await assert.rejects(bounded.put(runInput(c, i, "run-blocked")), "a put behind a stalled writer must fail");
    assert.ok(Date.now() - started < 5000, "the wait for the writer lock is bounded");
  } finally {
    release();
    await holder;
  }
  await bounded.put(runInput(c, i, "run-after"));
  assert.equal(await harness.rowCount(c), 1, "a later put succeeds once the lock is free");
}

test("Postgres connector observation store: a put behind a stalled writer fails within a bound", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
  timeout: 20_000,
}, async () => {
  await withPostgres(contractWriteWaitIsBounded);
});

/** Seeds a connection owned by `ownerSubjectId` on whichever backend is open. */
async function seedOwnedConnection(postgres: boolean, connectorId: string, connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (postgres) {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING", [connectorId, "{}"]);
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $4, $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
      [connectorInstanceId, connectorId, NOW, ownerSubjectId]
    );
    return;
  }
  getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(connectorId, NOW);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, connectorId, connectorInstanceId, NOW, NOW);
}

// Two people connect the same connector. One person's new run must never push
// out the other person's records.
async function otherPersonRunKeepsRecords(postgres: boolean): Promise<void> {
  const c = uniq("shared-connector");
  const mine = uniq("person-a-connection");
  const theirs = uniq("person-b-connection");
  await seedOwnedConnection(postgres, c, mine, "person_a");
  await seedOwnedConnection(postgres, c, theirs, "person_b");
  const myRuns = Array.from({ length: CAP }, (_, n) => `a-run-${pad(n)}`);
  await inOrder(myRuns, (runId) => storeOf().put(runInput(c, mine, runId)));
  await storeOf().put(runInput(c, theirs, "b-run-00"));

  const kept = await storeOf().list(PERSON_A, { connectorId: c, connectorInstanceId: mine });
  assert.deepEqual(
    kept.map((record) => record.runId).sort(),
    [...myRuns].sort(),
    "person B's run deleted person A's run records"
  );
}

test("SQLite connector observation store: another person's run never prunes my records", () => withSqlite(() => otherPersonRunKeepsRecords(false)));
test("Postgres connector observation store: another person's run never prunes my records", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, () => withPostgres(() => otherPersonRunKeepsRecords(true)));

type RetiredSnapshot = "untouched" | "rewritten" | "mixed";

function auditSpellings(): readonly [string, string] {
  const pair = CONNECTOR_ID_RENAMES.find(([, , installOnly]) => !installOnly);
  assert.ok(pair, "use a real storage rename, not an install-only alias");
  return [pair[0], pair[1]];
}

async function writeAuditFixture(postgres: boolean, sql: string, values: (number | string)[]): Promise<void> {
  if (postgres) {
    let bind = 0;
    await postgresQuery(sql.replaceAll("?", () => `$${++bind}`), values);
  } else {
    getDb().prepare(sql).run(...values);
  }
}

async function exactRetiredBindingAndDelete(
  harness: Harness,
  postgres: boolean,
  snapshot: RetiredSnapshot,
): Promise<void> {
  const [retired, current] = auditSpellings();
  const targetId = uniq("audit-target");
  const otherId = uniq("audit-other");
  const binding = uniq("audit-binding");
  const targetSpelling = snapshot === "rewritten" ? current : retired;
  const otherSpelling = targetSpelling === retired ? current : retired;
  const store = postgres ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  const selector = { ownerSubjectId: "owner_local", sourceBindingKey: binding, sourceKind: "account" };
  try {
    await harness.seedConnection(retired, targetId);
    await writeAuditFixture(postgres, "UPDATE connector_instances SET source_binding_key = ? WHERE connector_instance_id = ?", [binding, targetId]);
    await inOrder(["ordered-first", "ordered-second"], runId => storeOf().put(runInput(retired, targetId, runId)));
    if (snapshot === "rewritten") {
      if (postgres) {
        await postgresQuery("DELETE FROM storage_migration_ledger WHERE migration_id = $1", [CONNECTOR_ID_RENAME_MIGRATION_ID]);
      }
      await harness.reopen();
    }
    if (snapshot === "mixed") {
      // Seed after boot: it represents a store with both exact binding tuples, without changing boot policy.
      await harness.seedConnection(current, otherId);
      await writeAuditFixture(postgres, "UPDATE connector_instances SET source_binding_key = ? WHERE connector_instance_id = ?", [binding, otherId]);
      await storeOf().put(runInput(current, otherId, "surviving-run"));
    }

    const targetHistory = await storeOf().list(OWNER, { connectorId: targetSpelling, connectorInstanceId: targetId });
    assert.deepEqual(targetHistory.map(row => [row.connectorId, row.runId]), [
      [targetSpelling, "ordered-second"], [targetSpelling, "ordered-first"],
    ]);
    assert.equal((await store.getForOwner(targetId, selector.ownerSubjectId))?.connectorId, targetSpelling);
    assert.equal((await store.getByBinding({ ...selector, connectorId: targetSpelling }))?.connectorInstanceId, targetId);
    assert.equal((await store.getByBinding({ ...selector, connectorId: otherSpelling }))?.connectorInstanceId, snapshot === "mixed" ? otherId : undefined);

    const eraseRecordRows = (id: string): number => {
      assert.equal(id, targetId, "the erase phase receives the selected instance, not a type alias");
      return 0;
    };
    await store.deleteConnection(targetId, {
      now: NOW,
      ownerSubjectId: selector.ownerSubjectId,
      purge: {
        deleteRecordRejectionsPostgres: () => Promise.resolve(0),
        deleteRecordRejectionsSqlite: () => 0,
        deleteRecordRowsPostgres: (_client, id) => Promise.resolve(eraseRecordRows(id)),
        deleteRecordRowsSqlite: eraseRecordRows,
        enumerateStreams: (target) => {
          assert.deepEqual(target, { connector_id: targetSpelling, connector_instance_id: targetId });
          return Promise.resolve({ connectorId: targetSpelling, connectorInstanceId: targetId, streams: [] });
        },
        teardownProjection: () => Promise.resolve(),
      },
    });

    assert.equal(await store.getForOwner(targetId, selector.ownerSubjectId), null);
    assert.equal((await store.getTombstoneByConnectionId(targetId))?.connectorId, targetSpelling);
    assert.equal((await store.getTombstoneByBinding({ ...selector, connectorId: targetSpelling }))?.connectorInstanceId, targetId);
    assert.equal(await store.getTombstoneByBinding({ ...selector, connectorId: otherSpelling }), null);
    if (snapshot === "mixed") {
      assert.equal((await store.getForOwner(otherId, selector.ownerSubjectId))?.connectorId, current);
      assert.equal((await store.getByBinding({ ...selector, connectorId: current }))?.connectorInstanceId, otherId);
      assert.ok(await storeOf().get(OWNER, { connectorId: current, connectorInstanceId: otherId, runId: "surviving-run" }));
    }
  } finally {
    await harness.deleteConnection(targetId);
    await harness.deleteConnection(otherId);
    await writeAuditFixture(postgres, "DELETE FROM connector_instance_tombstones WHERE connector_instance_id = ?", [targetId]);
  }
}

for (const backend of ["SQLite", "Postgres"] as const) {
  const postgres = backend === "Postgres";
  const withStore = postgres ? withPostgres : withSqlite;
  const skip = postgres && !POSTGRES_URL ? "PDPP_TEST_POSTGRES_URL unset" : false;
  for (const snapshot of ["untouched", "rewritten", "mixed"] as const) {
    test(`${backend} retired-id audit: exact binding and tombstone stay on the selected ${snapshot} instance`, { skip }, () =>
      withStore(harness => exactRetiredBindingAndDelete(harness, postgres, snapshot)));
  }
}
