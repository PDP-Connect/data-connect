// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people share one install. The scheduler's history and last-run readers that the Sources, Home and setup pages
 * use answer for one person: person B cannot read person A's run history, failure streaks, schedules, active runs or
 * last run times, even when B names A's connection. Both backends.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { type PersonScope, personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
  createSchedulerStore,
  type SchedulerRunHistoryRecord,
  type SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const PERSON_A = "person_a";
const PERSON_B = "person_b";
const A = personScopeFromCheckedSubject(PERSON_A, "owner_session");
const B = personScopeFromCheckedSubject(PERSON_B, "owner_session");
const CONNECTOR_ID = "scheduler-history-readers";
const CIN_A = "cin_history_a";
const CIN_B = "cin_history_b";
const NOW = "2026-12-08T00:00:00.000Z";

const MANIFEST = {
  connector_id: CONNECTOR_ID,
  name: "Scheduler History Readers",
  runtime_requirements: {},
  streams: [
    {
      name: "items",
      primary_key: "id",
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "1.0.0",
};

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

async function seedConnections(): Promise<void> {
  await createPeopleStore().adoptInstallOwner(PERSON_A);
  await exec("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING", [
    CONNECTOR_ID,
    JSON.stringify(MANIFEST),
  ]);
  const instances = createRequestConnectorInstanceStore();
  for (const [connectorInstanceId, ownerSubjectId] of [
    [CIN_A, PERSON_A],
    [CIN_B, PERSON_B],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding order is irrelevant; two rows.
    await instances.upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId,
      createdAt: NOW,
      displayName: connectorInstanceId,
      ownerSubjectId,
      sourceBinding: {},
      sourceBindingKey: connectorInstanceId,
      sourceKind: "account",
      status: "active",
      updatedAt: NOW,
    });
  }
}

function historyRecord(
  connectorInstanceId: string,
  runId: string,
  status: "failed" | "succeeded",
  completedAt: string
): SchedulerRunHistoryRecord {
  return {
    attempt: 1,
    checkpointSummary: null,
    completedAt,
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    knownGaps: [],
    recordsEmitted: 0,
    runId,
    source: {},
    startedAt: completedAt,
    status,
  };
}

type ReaderStore = Pick<
  SchedulerStore,
  | "getLatestRunHistoryForProductByConnectionId"
  | "getLatestSettledRunHistoryForProductByConnectionId"
  | "listActiveRuns"
  | "listLastRunTimes"
  | "listLatestRunHistoryForProductByConnectionIds"
  | "listLatestSettledRunHistoryForProductByConnectionIds"
  | "listRunHistory"
  | "listScheduledFailureStreaks"
  | "listSchedulesByConnectionIds"
>;

const schedule = (connectorInstanceId: string) => ({
  connector_id: CONNECTOR_ID,
  connector_instance_id: connectorInstanceId,
  created_at: NOW,
  enabled: true,
  interval_seconds: 3600,
  jitter_seconds: 0,
  updated_at: NOW,
});

function activeRun(connectorInstanceId: string, runId: string) {
  return {
    connector_id: CONNECTOR_ID,
    connector_instance_id: connectorInstanceId,
    run_generation: 1,
    run_id: runId,
    scenario_id: "scenario",
    started_at: NOW,
    trace_id: `trc_${runId}`,
  };
}

/** One person's schedule, a settled and a failed scheduled run, a last run time and an active run. */
async function seedPerson(store: SchedulerStore, scope: PersonScope, cin: string, tag: string): Promise<void> {
  await store.createSchedule(scope, schedule(cin));
  await store.appendRunHistory(scope, historyRecord(cin, `run_${tag}_ok`, "succeeded", "2026-12-08T01:00:00.000Z"));
  await store.appendRunHistory(scope, historyRecord(cin, `run_${tag}_bad`, "failed", "2026-12-08T02:00:00.000Z"));
  await store.upsertLastRunTime(scope, cin, 1000, NOW, CONNECTOR_ID);
  assert.equal(await store.upsertActiveRun(scope, activeRun(cin, `run_${tag}_active`)), true);
}

/** The person reads their own rows through every reader, so the empty answers for the other person are the filter's. */
async function expectOwnRows(store: Required<ReaderStore>, scope: PersonScope, cin: string, tag: string): Promise<void> {
  assert.equal((await store.getLatestRunHistoryForProductByConnectionId(scope, cin))?.runId, `run_${tag}_bad`);
  assert.equal((await store.getLatestSettledRunHistoryForProductByConnectionId(scope, cin))?.runId, `run_${tag}_bad`);
  assert.equal(
    (await store.getLatestRunHistoryForProductByConnectionId(scope, cin, "succeeded"))?.runId,
    `run_${tag}_ok`
  );
  assert.deepEqual(
    (await store.listLatestRunHistoryForProductByConnectionIds(scope, [cin])).map((row) => row.runId),
    [`run_${tag}_bad`]
  );
  assert.deepEqual(
    (await store.listLatestSettledRunHistoryForProductByConnectionIds(scope, [cin])).map((row) => row.runId),
    [`run_${tag}_bad`]
  );
  assert.deepEqual(
    (await store.listScheduledFailureStreaks(scope, [cin])).map((row) => [row.connectionId, row.failures]),
    [[cin, 1]]
  );
  assert.deepEqual(
    (await store.listSchedulesByConnectionIds(scope, [cin])).map((row) => row.connector_instance_id),
    [cin]
  );
  assert.deepEqual(
    (await store.listActiveRuns(scope)).map((row) => row.run_id),
    [`run_${tag}_active`]
  );
  assert.deepEqual(
    (await store.listLastRunTimes(scope)).map((row) => row.connector_instance_id),
    [cin]
  );
  assert.deepEqual(
    (await store.listRunHistory(scope, 10)).map((row) => row.runId).sort(),
    [`run_${tag}_bad`, `run_${tag}_ok`]
  );
}

eachBackend("person B's scope cannot read person A's run history, streaks, schedules or last run times", async () => {
  await seedConnections();
  const store = createSchedulerStore();
  await seedPerson(store, A, CIN_A, "a");
  await seedPerson(store, B, CIN_B, "b");
  assert.ok(store.getLatestRunHistoryForProductByConnectionId);
  assert.ok(store.getLatestSettledRunHistoryForProductByConnectionId);
  assert.ok(store.listLatestRunHistoryForProductByConnectionIds);
  assert.ok(store.listLatestSettledRunHistoryForProductByConnectionIds);
  assert.ok(store.listScheduledFailureStreaks);
  assert.ok(store.listSchedulesByConnectionIds);
  const readers = store as Required<ReaderStore>;
  await expectOwnRows(readers, A, CIN_A, "a");
  await expectOwnRows(readers, B, CIN_B, "b");

  // B names A's connection: single-connection readers answer nothing.
  assert.equal(await store.getLatestRunHistoryForProductByConnectionId(B, CIN_A), null);
  assert.equal(await store.getLatestRunHistoryForProductByConnectionId(B, CIN_A, "succeeded"), null);
  assert.equal(await store.getLatestSettledRunHistoryForProductByConnectionId(B, CIN_A), null);

  // B names A's connection next to B's own: the batch readers answer for B's only.
  const both = [CIN_A, CIN_B];
  assert.deepEqual(
    (await store.listLatestRunHistoryForProductByConnectionIds(B, both)).map((row) => row.connectorInstanceId),
    [CIN_B]
  );
  assert.deepEqual(
    (await store.listLatestRunHistoryForProductByConnectionIds(B, both, "succeeded")).map((row) => row.runId),
    ["run_b_ok"]
  );
  assert.deepEqual(
    (await store.listLatestSettledRunHistoryForProductByConnectionIds(B, both)).map((row) => row.connectorInstanceId),
    [CIN_B]
  );
  assert.deepEqual(
    (await store.listScheduledFailureStreaks(B, both)).map((row) => row.connectionId),
    [CIN_B]
  );
  assert.deepEqual(
    (await store.listSchedulesByConnectionIds(B, both)).map((row) => row.connector_instance_id),
    [CIN_B]
  );
  assert.deepEqual(await store.listLatestRunHistoryForProductByConnectionIds(B, [CIN_A]), []);
  assert.deepEqual(await store.listLatestSettledRunHistoryForProductByConnectionIds(B, [CIN_A]), []);
  assert.deepEqual(await store.listScheduledFailureStreaks(B, [CIN_A]), []);
  assert.deepEqual(await store.listSchedulesByConnectionIds(B, [CIN_A]), []);

  // The same holds the other way round, so neither person's filter is the other's.
  assert.deepEqual(
    (await store.listLatestRunHistoryForProductByConnectionIds(A, both)).map((row) => row.connectorInstanceId),
    [CIN_A]
  );
  assert.deepEqual(
    (await store.listSchedulesByConnectionIds(A, both)).map((row) => row.connector_instance_id),
    [CIN_A]
  );

  // A's rows are unchanged by all of the above.
  assert.equal((await store.getLatestRunHistoryForProductByConnectionId(A, CIN_A))?.runId, "run_a_bad");
  assert.equal((await store.getSchedule(A, CIN_A))?.enabled, true);
});
