// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people share one install. Each person's schedules, runs and run history belong to that person: person B
 * cannot list, read, change or run person A's, and a scheduled sync of A's connection reads and writes as A.
 * Both backends.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Scheduler } from "../runtime/scheduler.ts";
import { getDb } from "../server/db.ts";
import { type PersonScope, personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
  createSchedulerStore,
  type SchedulerRunHistoryRecord,
  type SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { createScheduler } from "./helpers/bundled-launch-admission.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const PERSON_A = "person_a";
const PERSON_B = "person_b";
const A = personScopeFromCheckedSubject(PERSON_A, "owner_session");
const B = personScopeFromCheckedSubject(PERSON_B, "owner_session");
const CONNECTOR_ID = "scheduler-two-person";
const CIN_A = "cin_two_person_a";
const CIN_A2 = "cin_two_person_a2";
const CIN_B = "cin_two_person_b";
const NOW = "2026-12-08T00:00:00.000Z";

const MANIFEST = {
  connector_id: CONNECTOR_ID,
  name: "Scheduler Two Person",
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

async function seedConnections(connections: readonly (readonly [string, string])[]): Promise<void> {
  await createPeopleStore().adoptInstallOwner(PERSON_A);
  await exec("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING", [
    CONNECTOR_ID,
    JSON.stringify(MANIFEST),
  ]);
  const instances = createRequestConnectorInstanceStore();
  for (const [connectorInstanceId, ownerSubjectId] of connections) {
    // biome-ignore lint/performance/noAwaitInLoops: seeding order is irrelevant; a few rows.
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

function historyRecord(connectorInstanceId: string, runId: string): SchedulerRunHistoryRecord {
  return {
    attempt: 1,
    checkpointSummary: null,
    completedAt: NOW,
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    knownGaps: [],
    recordsEmitted: 0,
    runId,
    source: {},
    startedAt: NOW,
    status: "succeeded",
  };
}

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

const schedule = (connectorInstanceId: string) => ({
  connector_id: CONNECTOR_ID,
  connector_instance_id: connectorInstanceId,
  created_at: NOW,
  enabled: true,
  interval_seconds: 3600,
  jitter_seconds: 0,
  updated_at: NOW,
});

eachBackend("person B's scope cannot list, read, change or run person A's schedules and runs", async () => {
  await seedConnections([
    [CIN_A, PERSON_A],
    [CIN_A2, PERSON_A],
    [CIN_B, PERSON_B],
  ]);
  const store = createSchedulerStore();

  await store.createSchedule(A, schedule(CIN_A));
  await store.createSchedule(B, schedule(CIN_B));
  await store.appendRunHistory(A, historyRecord(CIN_A, "run_a_1"));
  await store.upsertLastRunTime(A, CIN_A, 1000, NOW, CONNECTOR_ID);
  assert.equal(await store.upsertActiveRun(A, activeRun(CIN_A, "run_a_active")), true);

  // Control: A sees A's own data.
  assert.deepEqual(
    (await store.listSchedules(A)).map((row) => row.connector_instance_id),
    [CIN_A]
  );
  assert.ok(await store.getSchedule(A, CIN_A));
  assert.equal((await store.getLatestRunHistoryForConnection(A, CIN_A))?.runId, "run_a_1");
  assert.equal((await store.getActiveRun(A, CIN_A))?.run_id, "run_a_active");

  // B cannot list or read A's.
  assert.deepEqual(
    (await store.listSchedules(B)).map((row) => row.connector_instance_id),
    [CIN_B]
  );
  assert.equal(await store.getSchedule(B, CIN_A), null);
  assert.equal(await store.getLatestRunHistoryForConnection(B, CIN_A), null);
  assert.equal(await store.getActiveRun(B, CIN_A), null);
  assert.ok(store.listLatestRunHistoryByConnectionIds);
  assert.ok(store.listLastRunTimesByConnectionIds);
  assert.deepEqual(await store.listLatestRunHistoryByConnectionIds(B, [CIN_A]), []);
  assert.deepEqual(await store.listLastRunTimesByConnectionIds(B, [CIN_A]), []);
  assert.equal((await store.listLatestRunHistoryByConnectionIds(A, [CIN_A])).length, 1);
  assert.equal((await store.listLastRunTimesByConnectionIds(A, [CIN_A])).length, 1);

  // B cannot change A's.
  await store.setScheduleEnabled(B, CIN_A, false, NOW);
  await store.updateSchedule(B, CIN_A, { enabled: false, interval_seconds: 60, jitter_seconds: 5, updated_at: NOW });
  await store.deleteSchedule(B, CIN_A);
  await store.deleteActiveRun(B, CIN_A, "run_a_active");
  const kept = await store.getSchedule(A, CIN_A);
  assert.equal(kept?.enabled, true);
  assert.equal(kept?.interval_seconds, 3600);
  assert.equal((await store.getActiveRun(A, CIN_A))?.run_id, "run_a_active");

  // B cannot write to A's connections.
  await assert.rejects(async () => store.createSchedule(B, schedule(CIN_A2)), /belongs to another person/);
  await assert.rejects(
    async () => store.appendRunHistory(B, historyRecord(CIN_A, "run_b_on_a")),
    /belongs to another person/
  );
  await assert.rejects(
    async () => store.upsertLastRunTime(B, CIN_A, 2000, NOW, CONNECTOR_ID),
    /belongs to another person/
  );
  assert.equal(await store.upsertActiveRun(B, activeRun(CIN_A2, "run_b_on_a2")), false);
  assert.equal(await store.getSchedule(A, CIN_A2), null);
  assert.equal(await store.getActiveRun(A, CIN_A2), null);
  assert.equal((await store.getLatestRunHistoryForConnection(A, CIN_A))?.runId, "run_a_1");

  // An install-wide sweep sees every schedule with its connection's owner.
  const all = await store.listAllSchedules(systemScope("test: list every schedule with its owner"));
  assert.deepEqual(
    all.map((row) => [row.connector_instance_id, row.connection_owner]).sort(),
    [
      [CIN_A, PERSON_A],
      [CIN_B, PERSON_B],
    ]
  );
});

interface ScopedCall {
  readonly connection: string | null;
  readonly method: string;
  readonly person: string;
}

function isPersonScope(value: unknown): value is PersonScope {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "person";
}

function connectionOf(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as { connectorInstanceId?: unknown; connector_instance_id?: unknown };
    const id = record.connector_instance_id ?? record.connectorInstanceId;
    return typeof id === "string" ? id : null;
  }
  return null;
}

/** The real store, recording whose scope each person call carried and which connection it named. */
function recordingStore(store: SchedulerStore, calls: ScopedCall[]): SchedulerStore {
  return new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        const [first, second] = args;
        if (isPersonScope(first)) {
          calls.push({ connection: connectionOf(second), method: String(key), person: first.personId });
        }
        return value.apply(target, args);
      };
    },
  });
}

function writeQuickConnector() {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-scheduler-two-person-"));
  const connectorPath = join(dir, "connector.mjs");
  writeFileSync(
    connectorPath,
    `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  process.stdout.write(JSON.stringify({ type: 'DONE', status: 'succeeded', records_emitted: 0 }) + '\\n');
  rl.close();
});
`,
    "utf8"
  );
  chmodSync(connectorPath, 0o755);
  return { connectorPath, dir };
}

async function eventually(assertion: () => Promise<void>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: polling until the scheduled runs finish.
      await assertion();
      return;
    } catch (err) {
      lastError = err;
      await delay(50);
    }
  }
  throw new Error(`${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

eachBackend("a scheduled sync of person A's connection reads and writes as person A", async () => {
  await seedConnections([
    [CIN_A, PERSON_A],
    [CIN_B, PERSON_B],
  ]);
  const realStore = createSchedulerStore();
  await realStore.createSchedule(A, schedule(CIN_A));
  await realStore.createSchedule(B, schedule(CIN_B));
  const calls: ScopedCall[] = [];
  const schedulerStore = recordingStore(realStore, calls);
  const admitted: [string, string][] = [];
  const connector = writeQuickConnector();
  let scheduler: Scheduler | null = null;
  try {
    scheduler = createScheduler({
      admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) => {
        admitted.push([String(connectorInstanceId), String(ownerSubjectId)]);
        return Promise.resolve({
          connectorId,
          connectorInstanceId: String(connectorInstanceId),
          ownerSubjectId: String(ownerSubjectId),
        });
      },
      connectors: [
        { connectorInstanceId: CIN_A, scope: A },
        { connectorInstanceId: CIN_B, scope: B },
      ].map(({ connectorInstanceId, scope }) => ({
        connectorId: CONNECTOR_ID,
        connectorInstanceId,
        connectorPath: connector.connectorPath,
        intervalMs: 60_000,
        manifest: MANIFEST,
        ownerToken: "owner-token",
        scope,
      })),
      getState: async () => null,
      onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
      schedulerStore,
      // biome-ignore lint/suspicious/noEmptyBlockStatements: the runs keep no state.
      setState: async () => {},
    });
    scheduler.start();

    await eventually(async () => {
      assert.equal((await realStore.getLatestRunHistoryForConnection(A, CIN_A))?.status, "succeeded");
      assert.equal((await realStore.getLatestRunHistoryForConnection(B, CIN_B))?.status, "succeeded");
    }, "both scheduled syncs did not finish");
  } finally {
    scheduler?.stop();
    rmSync(connector.dir, { force: true, recursive: true });
  }

  assert.deepEqual([...new Set(admitted.map(([connection, person]) => `${connection} as ${person}`))].sort(), [
    `${CIN_A} as ${PERSON_A}`,
    `${CIN_B} as ${PERSON_B}`,
  ]);
  const owners = new Map([
    [CIN_A, PERSON_A],
    [CIN_B, PERSON_B],
  ]);
  const wrong = calls.filter((call) => call.connection !== null && owners.get(call.connection) !== call.person);
  assert.deepEqual(wrong, [], "every person call about a connection carries its owner's scope");
  for (const [connection, person] of owners) {
    assert.ok(
      calls.some((call) => call.method === "appendRunHistory" && call.connection === connection && call.person === person),
      `${connection}'s run history was written as ${person}`
    );
  }
  assert.equal(await realStore.getLatestRunHistoryForConnection(B, CIN_A), null, "B cannot read A's run");
  assert.equal(await realStore.getLatestRunHistoryForConnection(A, CIN_B), null, "A cannot read B's run");
});
