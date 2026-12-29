// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Real-PostgreSQL parity proof for the automatic-update state. The SQLite backend is exercised in
 * `connector-auto-update-durability.test.ts` and `connector-auto-updater.test.ts`; this file reads and writes the same
 * facts through the PostgreSQL path of the same store, and proves both backends answer alike:
 * versioned writes, the retry gate (`restoredDigest`, `since`), the write-ahead intent, the owner switch, the
 * gate that keeps a swap from finishing after the switch is turned off, a row that cannot be read, and the owners of
 * a connector's sources.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  AutoUpdateStateUnreadableError,
  type ConnectorAutoUpdateState,
  createDbAutoUpdateStateStore,
} from "../server/connector-install/auto-update-state.ts";
import { ownersOfSources, settledRunsOfConnector } from "../server/connector-auto-update-runtime.ts";
import { systemScope } from "../server/person-scope.ts";
import { writePostgresRunHistoryForSpineEvent } from "../server/stores/run-history-writer.ts";
import { assertStoredAutoUpdateTimes, assertUnreadableDecisionKeepsSkip, readAutoUpdateRoute } from "./helpers/auto-update-route.ts";
import { launchFailureEvents, succeededRunEvents } from "./helpers/refused-launch-runs.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { UPDATE_RULE } from "../server/connector-install/update-classifier.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";

const NOW = "2026-12-08T12:00:00.000Z";
const CONNECTOR = "autoupdate_state_pg";
const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;

function storageConfig(): { backend: "postgres"; databaseUrl: string } {
  assert.ok(POSTGRES_URL, "Postgres test requires PDPP_TEST_POSTGRES_URL");
  return { backend: "postgres", databaseUrl: POSTGRES_URL };
}

async function cleanState(): Promise<void> {
  await postgresQuery("DELETE FROM connector_auto_update_state WHERE state_key = 'owner' OR state_key LIKE $1", [`connector:${CONNECTOR}%`]);
}

test("real PostgreSQL: versioned writes, the retry gate and the write-ahead intent survive a second store, and a stale writer is refused", {
  skip: POSTGRES_SKIP,
}, async () => {
  await initPostgresStorage(storageConfig());
  try {
    await cleanState();
    const store = createDbAutoUpdateStateStore();
    assert.deepEqual(await store.read(CONNECTOR), { state: {}, version: 0 });

    const state: ConnectorAutoUpdateState = {
      attempts: { [NEW]: { awaitingOldSuccess: true, count: 2, restoredDigest: OLD, since: NOW } },
      intent: {
        fromDigest: OLD,
        kind: "auto",
        previousSucceeded: { source_a: true, source_b: false },
        startedAt: NOW,
        toDigest: NEW,
        toVersion: "1.3.0",
      },
    };
    assert.equal(await store.compareAndWrite(CONNECTOR, 0, state), true);
    // A second writer that read the same version is refused, and what it would have written is not stored.
    assert.equal(await store.compareAndWrite(CONNECTOR, 0, { blocked: { at: NOW, reason: "other writer" } }), false);

    // A new store object (a restart) reads the same row back, field for field.
    const reopened = createDbAutoUpdateStateStore();
    const { state: read, version } = await reopened.read(CONNECTOR);
    assert.equal(version, 1);
    assert.equal(read.attempts?.[NEW]?.restoredDigest, OLD);
    assert.equal(read.attempts?.[NEW]?.since, NOW);
    assert.equal(read.attempts?.[NEW]?.count, 2);
    assert.equal(read.blocked, undefined);
    assert.deepEqual(read.intent?.previousSucceeded, { source_a: true, source_b: false });
    assert.equal(read.intent?.toDigest, NEW);

    // Read-modify-write sees the freshest row; clearing the intent keeps the retry gate.
    const mutated = await reopened.mutate(CONNECTOR, (state) => ({ attempts: state.attempts }));
    assert.equal(mutated.intent, undefined);
    assert.equal(mutated.attempts?.[NEW]?.restoredDigest, OLD);
    assert.equal((await store.read(CONNECTOR)).version, 2);
    assert.deepEqual(Object.keys(await store.all()), [CONNECTOR]);

    // `undefined` removes the row; a write that expected the old version then reads as a conflict.
    assert.equal(await store.compareAndWrite(CONNECTOR, 2, undefined), true);
    assert.deepEqual(await store.read(CONNECTOR), { state: {}, version: 0 });
    assert.equal(await store.compareAndWrite(CONNECTOR, 2, { updatedAt: NOW }), false);
  } finally {
    await cleanState();
    await closePostgresStorage();
  }
});

test("real PostgreSQL: the owner switch, the gate that keeps a swap inside it, and a row that cannot be read", {
  skip: POSTGRES_SKIP,
}, async () => {
  await initPostgresStorage(storageConfig());
  try {
    await cleanState();
    const store = createDbAutoUpdateStateStore();
    assert.equal(await store.enabled(), true, "no row: the default is on");
    let ran = 0;
    assert.deepEqual(await store.admitWhileEnabled(async () => ++ran), { admitted: true, value: 1 });

    await store.setEnabled(false);
    assert.equal(await store.enabled(), false);
    assert.deepEqual(await store.admitWhileEnabled(async () => ++ran), { admitted: false });
    assert.equal(ran, 1, "with the switch off the swap did not run");

    await store.setEnabled(true);
    assert.deepEqual(await store.admitWhileEnabled(async () => ++ran), { admitted: true, value: 2 });

    // A restored digest that is not a digest is unreadable: the state is an error and the list leaves it out.
    await postgresQuery(
      "INSERT INTO connector_auto_update_state(state_key, state_json, version, updated_at) VALUES ($1, $2, 1, $3)",
      [`connector:${CONNECTOR}_bad`, JSON.stringify({ attempts: { [NEW]: { awaitingOldSuccess: true, count: 1, restoredDigest: "not-a-digest" } } }), NOW]
    );
    await assert.rejects(store.connector(`${CONNECTOR}_bad`), AutoUpdateStateUnreadableError);
    assert.equal(Object.keys(await store.all()).includes(`${CONNECTOR}_bad`), false);

    // A bad decision time makes only the date unknown, never the decision.
    const good = "2026-12-05T09:00:00.000Z";
    const bad = "2026-02-30T09:00:00Z";
    const held = { at: good, digest: `sha256:${"a".repeat(64)}`, kinds: [], reason: "sign_in" as const, rule: UPDATE_RULE, version: "1.3.0" };
    const blocked = { at: good, reason: "interrupted update" };
    const validId = `${CONNECTOR}_strict`;
    const heldId = `${validId}_held`;
    const blockedId = `${validId}_blocked`;
    const wallId = `${validId}_wall`;
    assert.equal(await store.compareAndWrite(validId, 0, { held, blocked }), true);
    assert.equal(await store.compareAndWrite(heldId, 0, { held: { ...held, at: bad } }), true);
    assert.equal(await store.compareAndWrite(blockedId, 0, { blocked: { ...blocked, at: bad } }), true);
    assert.equal(await store.compareAndWrite(wallId, 0, { held: { ...held, at: "2026-12-05T09:00:00" } }), true);
    const reopened = createDbAutoUpdateStateStore();
    assert.deepEqual(await reopened.connector(validId), { held, blocked });
    const states = await reopened.all();
    assert.deepEqual(states[validId], { held, blocked });
    assert.deepEqual(states[heldId], { held: { ...held, at: null } });
    assert.deepEqual(states[blockedId], { blocked: { ...blocked, at: null } });
    assert.deepEqual(states[wallId], { held: { ...held, at: null } });
    const projection = await readAutoUpdateRoute(reopened);
    assert.equal(projection[validId]?.held?.at, good);
    assert.equal(projection[heldId]?.held?.at, null);
    assert.equal(projection[heldId]?.held?.digest, held.digest);
    assert.equal(projection[wallId]?.held?.at, null);
    assert.equal(projection[blockedId]?.blocked?.at, null);
    await reopened.mutate(heldId, () => undefined);
    await reopened.mutate(blockedId, () => undefined);
    assert.equal((await reopened.all())[heldId], undefined);
    assert.equal((await reopened.all())[blockedId], undefined);

    // An owner row that cannot be read reads as off: nothing installs on a guess.
    await postgresQuery("UPDATE connector_auto_update_state SET state_json = '{ nope' WHERE state_key = 'owner'");
    assert.equal(await store.enabled(), false);
  } finally {
    await cleanState();
    await closePostgresStorage();
  }
});

test("real PostgreSQL: automatic-update display and decision times read as strict instants", {
  skip: POSTGRES_SKIP,
}, async () => {
  await initPostgresStorage(storageConfig());
  try {
    await cleanState();
    await assertStoredAutoUpdateTimes(createDbAutoUpdateStateStore(), `${CONNECTOR}_decision_times`);
    await assertUnreadableDecisionKeepsSkip(createDbAutoUpdateStateStore(), `${CONNECTOR}_unreadable_skip`);
  } finally {
    await cleanState();
    await closePostgresStorage();
  }
});

test("real PostgreSQL: the owners of a connector's sources are read from the instance rows, one entry per person", {
  skip: POSTGRES_SKIP,
}, async () => {
  await initPostgresStorage(storageConfig());
  const ids = ["pgown_s1", "pgown_s2", "pgown_s3", "pgown_s4"];
  const owners = ["person-a", "person-b", "person-b", "person-c"];
  const cleanup = async () => {
    await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [`${CONNECTOR}_owners`]);
  };
  try {
    await cleanup();
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [
      `${CONNECTOR}_owners`,
      JSON.stringify({ connector_id: `${CONNECTOR}_owners` }),
      NOW,
    ]);
    for (const [index, id] of ids.entries()) {
      await postgresQuery(
        `INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at
         ) VALUES ($1, $2, $3, $1, 'active', 'account', $1, '{}'::jsonb, $4, $4)`,
        [id, owners[index], `${CONNECTOR}_owners`, NOW]
      );
    }
    assert.deepEqual([...(await ownersOfSources(["pgown_s2", "pgown_s3", "pgown_s1", "missing"]))].sort(), ["person-a", "person-b"]);
    assert.deepEqual(await ownersOfSources([]), []);
  } finally {
    await cleanup();
    await closePostgresStorage();
  }
});

test("real PostgreSQL: a run the controller refused before launch is stored as that and is not first-run evidence; a launch that failed is", {
  skip: POSTGRES_SKIP,
}, async () => {
  await initPostgresStorage(storageConfig());
  const connector = `${CONNECTOR}_refused`;
  const instances = ["pgref_refused", "pgref_failed", "pgref_changed"];
  const runs = ["run_pgref_refused", "run_pgref_launch_failed", "run_pgref_changed", "run_pgref_before_change", "run_pgref_after_change", "run_pgref_good_1", "run_pgref_good_2"];
  const cleanup = async () => {
    await postgresQuery("DELETE FROM run_history WHERE run_id = ANY($1::text[])", [runs]);
    await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = ANY($1::text[])", [instances]);
    await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [connector]);
  };
  try {
    await cleanup();
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [connector, JSON.stringify({ connector_id: connector }), NOW]);
    for (const id of instances) {
      await postgresQuery(
        `INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at
         ) VALUES ($1, 'person-a', $2, $1, 'active', 'account', $1, '{}'::jsonb, $3, $3)`,
        [id, connector, NOW]
      );
    }
    const events = [
      ...succeededRunEvents({ at: "2026-12-08T11:00:00.000Z", connectorId: connector, instanceId: "pgref_changed", runId: "run_pgref_before_change" }),
      ...launchFailureEvents({ at: "2026-12-08T13:15:00.000Z", connectorId: connector, instanceId: "pgref_changed", refused: "implementation-changed", runId: "run_pgref_changed" }),
      ...succeededRunEvents({ at: "2026-12-08T16:00:00.000Z", connectorId: connector, instanceId: "pgref_changed", runId: "run_pgref_after_change" }),
      ...launchFailureEvents({ at: "2026-12-08T13:00:00.000Z", connectorId: connector, instanceId: "pgref_refused", refused: true, runId: "run_pgref_refused" }),
      ...launchFailureEvents({ at: "2026-12-08T13:30:00.000Z", connectorId: connector, instanceId: "pgref_failed", refused: false, runId: "run_pgref_launch_failed" }),
      ...succeededRunEvents({ at: "2026-12-08T15:00:00.000Z", connectorId: connector, instanceId: "pgref_refused", runId: "run_pgref_good_1" }),
      ...succeededRunEvents({ at: "2026-12-08T15:00:00.000Z", connectorId: connector, instanceId: "pgref_failed", runId: "run_pgref_good_2" }),
    ];
    const client = await getPostgresPool().connect();
    try {
      for (const event of events) {
        // biome-ignore lint/performance/noAwaitInLoops: events must apply in order.
        await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client, event);
      }
    } finally {
      client.release();
    }
    const stored = await postgresQuery("SELECT run_id, status, terminal_reason FROM run_history WHERE run_id = ANY($1::text[]) ORDER BY run_id", [["run_pgref_refused", "run_pgref_launch_failed", "run_pgref_changed"]]);
    assert.deepEqual(stored.rows.map((r) => [r.run_id, r.status, r.terminal_reason]), [["run_pgref_changed", "failed", "implementation_changed_before_launch"], ["run_pgref_launch_failed", "failed", "launch_failed"], ["run_pgref_refused", "failed", "refused_before_launch"]]);
    const beforeSwap = await settledRunsOfConnector(connector, null, { before: "2026-12-08T13:20:00.000Z" });
    assert.equal(beforeSwap.find(({ sourceId }) => sourceId === "pgref_changed")?.runId, "run_pgref_before_change");
    const assertFirstRuns = async () => {
      const first = await settledRunsOfConnector(connector, NOW);
      assert.deepEqual(
        first.map(({ runId, sourceId, status }) => [sourceId, runId, status]).sort(),
        [["pgref_changed", "run_pgref_after_change", "succeeded"], ["pgref_failed", "run_pgref_launch_failed", "failed"], ["pgref_refused", "run_pgref_good_1", "succeeded"]],
        "only the exact refusal is skipped; the failed launch is still the first run"
      );
    };
    await assertFirstRuns();
    await postgresQuery("UPDATE run_history SET error = $1 WHERE run_id = $2", [
      "Cleanup failed after refused_before_launch was checked", "run_pgref_launch_failed",
    ]);
    await assertFirstRuns();
    await postgresQuery("UPDATE run_history SET error = NULL, failure_reason = $1 WHERE run_id = $2", [
      "cleanup_after_refused_before_launch_failed", "run_pgref_launch_failed",
    ]);
    await assertFirstRuns();
  } finally {
    await cleanup();
    await closePostgresStorage();
  }
});
