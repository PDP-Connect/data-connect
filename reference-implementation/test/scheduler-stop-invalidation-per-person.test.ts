// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stopping the scheduler gives every schedule a fresh generation, so a sync queued before the stop cannot start
 * after it. When the write fails for one connection, no other connection may keep the generation its queued sync
 * holds: not the same person's other connection, and not another person's. Both backends.
 */

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { createScheduler } from "../runtime/scheduler.ts";
import { admitAutomaticStart } from "../runtime/scheduler/admission.ts";
import { getDb } from "../server/db.ts";
import { type PersonScope, personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { createSchedulerStore } from "../server/stores/scheduler-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const PERSON_A = "person_a";
const PERSON_B = "person_b";
const CONNECTOR_ID = "scheduler-stop-per-person";
const CIN_A1 = "cin_stop_a1";
const CIN_A2 = "cin_stop_a2";
const CIN_B = "cin_stop_b";
const NOW = "2026-12-08T00:00:00.000Z";
const MANIFEST = { connector_id: CONNECTOR_ID, name: "Stop Per Person", streams: [], version: "1.0.0" };

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

/** The first connection's generation write fails until `recover` runs, as if storage refused it. */
async function failGenerationWritesFor(connectorInstanceId: string): Promise<() => Promise<void>> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `CREATE FUNCTION test_fail_generation() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'storage unavailable'; END $$`
    );
    await postgresQuery(
      `CREATE TRIGGER test_fail_generation BEFORE UPDATE ON connector_schedules FOR EACH ROW
       WHEN (OLD.connector_instance_id = '${connectorInstanceId}') EXECUTE FUNCTION test_fail_generation()`
    );
    return async () => {
      await postgresQuery("DROP TRIGGER test_fail_generation ON connector_schedules");
    };
  }
  getDb().exec(
    `CREATE TRIGGER test_fail_generation BEFORE UPDATE OF generation ON connector_schedules
     WHEN OLD.connector_instance_id = '${connectorInstanceId}'
     BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`
  );
  return () => {
    getDb().exec("DROP TRIGGER test_fail_generation");
    return Promise.resolve();
  };
}

eachBackend("a stop whose generation write fails for one connection leaves no queued sync able to start", async () => {
  await createPeopleStore().adoptInstallOwner(PERSON_A);
  await exec("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING", [
    CONNECTOR_ID,
    JSON.stringify(MANIFEST),
  ]);
  // Each connection gets its own scope object, as the server's scheduler builds them: two of them are A's.
  const connections: [string, PersonScope][] = [
    [CIN_A1, personScopeFromCheckedSubject(PERSON_A, "owner_session")],
    [CIN_A2, personScopeFromCheckedSubject(PERSON_A, "owner_session")],
    [CIN_B, personScopeFromCheckedSubject(PERSON_B, "owner_session")],
  ];
  const store = createSchedulerStore();
  for (const [connectorInstanceId, scope] of connections) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding order is irrelevant; a few rows.
    await createRequestConnectorInstanceStore().upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId,
      createdAt: NOW,
      displayName: connectorInstanceId,
      ownerSubjectId: scope.personId,
      sourceBinding: {},
      sourceBindingKey: connectorInstanceId,
      sourceKind: "account",
      status: "active",
      updatedAt: NOW,
    });
    await store.createSchedule(scope, {
      connector_id: CONNECTOR_ID,
      connector_instance_id: connectorInstanceId,
      created_at: NOW,
      enabled: true,
      interval_seconds: 3600,
      jitter_seconds: 0,
      updated_at: NOW,
    });
    // A sync ran just now, so the scheduler's start dispatches nothing.
    await store.upsertLastRunTime(scope, connectorInstanceId, Date.now(), NOW, CONNECTOR_ID);
  }
  const scopeOf = new Map(connections);
  const readSchedule = (connectorInstanceId: string) =>
    store.getSchedule(scopeOf.get(connectorInstanceId) as PersonScope, connectorInstanceId);
  // The generation a sync queued before the stop holds.
  const queued = new Map<string, string>();
  for (const [connectorInstanceId] of connections) {
    // biome-ignore lint/performance/noAwaitInLoops: a few reads.
    const schedule = await readSchedule(connectorInstanceId);
    assert.ok(schedule, `${connectorInstanceId} has a schedule`);
    queued.set(connectorInstanceId, schedule.generation);
  }
  const startable = async () => {
    const result: string[] = [];
    for (const [connectorInstanceId, generation] of queued) {
      // biome-ignore lint/performance/noAwaitInLoops: a few reads.
      if (await admitAutomaticStart(readSchedule, { connectorInstanceId, generation })) {
        result.push(connectorInstanceId);
      }
    }
    return result;
  };
  assert.deepEqual(await startable(), [CIN_A1, CIN_A2, CIN_B], "before the stop every queued sync may start");

  const scheduler = createScheduler({
    admitRunConnection: () => Promise.reject(new Error("test: no sync starts in this test")),
    connectors: connections.map(([connectorInstanceId, scope]) => ({
      connectorId: CONNECTOR_ID,
      connectorInstanceId,
      connectorPath: "/nonexistent/connector.mjs",
      intervalMs: 3_600_000,
      manifest: MANIFEST,
      ownerToken: "owner-token",
      scope,
    })),
    getState: async () => null,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    schedulerStore: store,
    // biome-ignore lint/suspicious/noEmptyBlockStatements: the runs keep no state.
    setState: async () => {},
  });
  scheduler.start();
  await delay(50);

  const recover = await failGenerationWritesFor(CIN_A1);
  const stopped = await scheduler.stop();
  assert.equal(stopped.invalidated, false, "the stop reports that its write failed");
  assert.deepEqual(await startable(), [], "no queued sync can start while the write is still failing");

  await recover();
  await store.reconcileScheduleInvalidations?.(systemScope("test: storage recovered"));
  assert.deepEqual(await startable(), [], "no queued sync can start once storage recovers");
  for (const [connectorInstanceId] of connections) {
    // biome-ignore lint/performance/noAwaitInLoops: a few reads.
    const schedule = await readSchedule(connectorInstanceId);
    assert.equal(schedule?.invalidationPending, undefined, `${connectorInstanceId}'s new generation landed`);
  }
});
