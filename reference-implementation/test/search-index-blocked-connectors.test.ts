// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per connector, the dirty search scopes ("groups") that wait their turn, fail
 * repeatedly or are parked. A scope that failed once and is about to retry is
 * waiting, not failed. The reason shown is the most recently retried blocked one.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  listSearchIndexBacklog,
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  recordSearchIndexDirtyEvidence,
  recordSearchIndexDirtyFailure,
  recordSearchIndexWordsChecked,
  SEARCH_INDEX_BLOCKED_AFTER_FAILURES,
} from "../server/stores/search-index-dirty-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const CHECK_SCOPE = systemScope("test: the words of a scope are proven");
const MARKED_AT = "2026-11-29T10:00:00.000Z";

async function assertBlockedConnectors(mark: (connector: string, instance: string) => Promise<void>): Promise<void> {
  await mark("healthy", "cin_healthy");
  await mark("failed_once", "cin_failed_once");
  await recordSearchIndexDirtyFailure({ connectorInstanceId: "cin_failed_once", stream: "items" }, 1, "boom");
  await mark("failing", "cin_failing");
  for (let i = 0; i < SEARCH_INDEX_BLOCKED_AFTER_FAILURES; i++) {
    await recordSearchIndexDirtyFailure({ connectorInstanceId: "cin_failing", stream: "items" }, 1, "boom");
  }
  await mark("parked", "cin_parked");
  await parkSearchIndexDirtyScope({ connectorInstanceId: "cin_parked", stream: "items" });

  // One connector, four groups: a waiting one, two failing (the one retried
  // later, with the longer backoff, supplies the reason), and a parked one
  // whose message is never offered as a reason for the failed rows.
  const fail = (instance: string, times: number, message: string) =>
    (async () => {
      for (let i = 0; i < times; i++) {
        await recordSearchIndexDirtyFailure({ connectorInstanceId: instance, stream: "items" }, 1, message);
      }
    })();
  await mark("multi", "cin_multi_wait");
  await mark("multi", "cin_multi_a");
  await mark("multi", "cin_multi_b");
  await mark("multi", "cin_multi_parked");
  await fail("cin_multi_a", SEARCH_INDEX_BLOCKED_AFTER_FAILURES, "reason A");
  await fail("cin_multi_b", SEARCH_INDEX_BLOCKED_AFTER_FAILURES + 1, "reason B");
  await recordSearchIndexDirtyEvidence({ connectorInstanceId: "cin_multi_parked", stream: "items" }, "evidence only");
  await parkSearchIndexDirtyScope({ connectorInstanceId: "cin_multi_parked", stream: "items" });

  // Two connectors where the alphabetically first failed earlier (fewer failures, shorter backoff):
  // its retry time must be older, so the aggregate reason can come from the other one.
  await mark("aaa", "cin_aaa");
  await mark("zzz", "cin_zzz");
  await fail("cin_aaa", SEARCH_INDEX_BLOCKED_AFTER_FAILURES, "reason aaa");
  await fail("cin_zzz", SEARCH_INDEX_BLOCKED_AFTER_FAILURES + 2, "reason zzz");

  const backlog = await listSearchIndexBacklog();
  const aaa = backlog.find((r) => r.connectorId === "aaa");
  const zzz = backlog.find((r) => r.connectorId === "zzz");
  assert.ok(aaa?.lastErrorAt && zzz?.lastErrorAt && zzz.lastErrorAt > aaa.lastErrorAt);
  // The retry time is a stamp from the clock; pin that it is set exactly when a reason is.
  const stamped = backlog.map((r) => {
    assert.equal(r.lastErrorAt === null, r.lastError === null, r.connectorId);
    return { ...r, lastErrorAt: null };
  });
  assert.deepEqual(stamped, [
    { connectorId: "aaa", dirtyGroups: 1, failedGroups: 1, lastError: "reason aaa", lastErrorAt: null, parkedGroups: 0 },
    { connectorId: "failed_once", dirtyGroups: 1, failedGroups: 0, lastError: null, lastErrorAt: null, parkedGroups: 0 },
    { connectorId: "failing", dirtyGroups: 1, failedGroups: 1, lastError: "boom", lastErrorAt: null, parkedGroups: 0 },
    { connectorId: "healthy", dirtyGroups: 1, failedGroups: 0, lastError: null, lastErrorAt: null, parkedGroups: 0 },
    { connectorId: "multi", dirtyGroups: 4, failedGroups: 2, lastError: "reason B", lastErrorAt: null, parkedGroups: 1 },
    { connectorId: "parked", dirtyGroups: 1, failedGroups: 0, lastError: null, lastErrorAt: null, parkedGroups: 1 },
    { connectorId: "zzz", dirtyGroups: 1, failedGroups: 1, lastError: "reason zzz", lastErrorAt: null, parkedGroups: 0 },
  ]);

  // Without a search model only the words count: a group whose words are proven at its mark is not behind,
  // and it does not lend its reason to its connector.
  const wordsProven = (connectorInstanceId: string) =>
    recordSearchIndexWordsChecked(CHECK_SCOPE, { connectorInstanceId, stream: "items" }, 1);
  await wordsProven("cin_failing");
  await wordsProven("cin_multi_b");
  const words = await listSearchIndexBacklog({ wordsOnly: true });
  assert.equal(words.find((r) => r.connectorId === "failing"), undefined);
  const multi = words.find((r) => r.connectorId === "multi");
  assert.deepEqual([multi?.dirtyGroups, multi?.failedGroups, multi?.lastError], [3, 1, "reason A"]);
  assert.equal((await listSearchIndexBacklog()).find((r) => r.connectorId === "failing")?.failedGroups, 1);
}

test("search backlog: waiting, failing repeatedly and parked (SQLite)", async () => {
  initDb(":memory:");
  try {
    await assertBlockedConnectors((connectorId, connectorInstanceId) => {
      markSearchIndexDirtySqlite({ connectorId, connectorInstanceId, stream: "items" }, MARKED_AT);
      return Promise.resolve();
    });
  } finally {
    closeDb();
  }
});

test("search backlog: waiting, failing repeatedly and parked (PostgreSQL)", { skip: POSTGRES_SKIP }, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_blocked_connectors_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await assertBlockedConnectors((connectorId, connectorInstanceId) =>
        markSearchIndexDirtyPostgres(
          { query: (sql, params) => postgresQuery(sql, params) },
          { connectorId, connectorInstanceId, stream: "items" },
          MARKED_AT
        )
      );
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});
