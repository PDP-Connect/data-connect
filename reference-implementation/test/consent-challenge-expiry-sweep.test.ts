// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A sign-in an owner walked away from stays `pending` forever unless something
 * sweeps it: nothing reads or decides it, so the lazy expiry never runs. The
 * maintenance sweep marks past-due ones `expired`, a bounded few per tick, and
 * leaves open and already-decided ones alone.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { runConnectorMaintenanceSweep } from "../server/connector-maintenance-sweep.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { type ConsentChallengeRecord, createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { systemScope } from "../server/person-scope.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const NOW = Date.parse("2026-11-29T12:00:00.000Z");

function challenge(id: string, expiresAt: number): ConsentChallengeRecord {
  return {
    authorizeParams: { client_id: "client", redirect_uri: "https://client.example/callback" },
    client: { client_id: "client" },
    createdAt: NOW - 60 * 60 * 1000,
    expiresAt,
    id,
    ownerSubjectId: "owner_local",
    renderModelInputs: {},
  };
}

async function statuses(): Promise<Record<string, string>> {
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery<{ id: string; status: string }>("SELECT id, status FROM consent_challenges")).rows
    : (getDb().prepare("SELECT id, status FROM consent_challenges").all() as { id: string; status: string }[]);
  return Object.fromEntries(rows.map((row) => [row.id, row.status]));
}

async function assertSweepExpiresAbandonedSignIns(): Promise<void> {
  const store = createConsentChallengeStore();
  for (const id of ["old_1", "old_2", "old_3"]) {
    await store.create(scopeFor("owner_local"), challenge(id, NOW - 1000));
  }
  await store.create(scopeFor("owner_local"), challenge("still_open", NOW + 60_000));
  await store.create(scopeFor("owner_local"), challenge("due_exactly_now", NOW));
  await store.create(scopeFor("owner_local"), challenge("approved_then_lapsed", NOW - 1000));
  await store.consume(scopeFor("owner_local"), "approved_then_lapsed", "accepted", "sha256:d", NOW - 2000);

  const sweepScope = systemScope("consent expiry sweep test");
  assert.equal(await store.expireDue(sweepScope, NOW, -1), 0, "a negative limit marks nothing instead of everything");
  assert.equal(await store.expireDue(sweepScope, NOW, 2), 2, "a round marks at most its limit");
  const afterOne = await statuses();
  assert.equal(Object.values(afterOne).filter((status) => status === "expired").length, 2);

  const phases: string[] = [];
  await runConnectorMaintenanceSweep({
    nowIso: () => new Date(NOW).toISOString(),
    onPhaseError: (phase) => phases.push(phase),
    runEvidenceSweep: async () => ({ incomplete: false, resumeAfterId: null }),
  });
  assert.ok(!phases.includes("consent_challenges"), `expiry phase failed: ${phases.join(",")}`);

  assert.deepEqual(await statuses(), {
    approved_then_lapsed: "accepted",
    due_exactly_now: "expired",
    old_1: "expired",
    old_2: "expired",
    old_3: "expired",
    still_open: "pending",
  });
}

test("the maintenance sweep expires abandoned sign-ins, a bounded few at a time (SQLite)", async () => {
  initDb(":memory:");
  try {
    await assertSweepExpiresAbandonedSignIns();
  } finally {
    closeDb();
  }
});

test(
  "the maintenance sweep expires abandoned sign-ins, a bounded few at a time (PostgreSQL)",
  { skip: POSTGRES_SKIP },
  async () => {
    assert.ok(TEST_POSTGRES_URL);
    const databaseName = `pdpp_test_consent_expiry_${randomBytes(4).toString("hex")}_1`;
    await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
      initDb(":memory:");
      try {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await assertSweepExpiresAbandonedSignIns();
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    });
  }
);
