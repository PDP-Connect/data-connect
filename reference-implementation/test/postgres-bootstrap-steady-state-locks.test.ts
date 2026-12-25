// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Restarting or redeploying a server whose database is already up to date
 * must never stop syncs or reads, and never hang at startup behind a
 * long-running query. The three boot sites that used to take table locks
 * (or ACCESS EXCLUSIVE ALTERs) on every boot now check the catalog first:
 * a second boot over an already-current catalog issues no LOCK TABLE and
 * no ALTER TABLE, and when a change IS needed the lock is taken only
 * after SET LOCAL lock_timeout bounds the wait.
 *
 * This recording fake only checks statement ordering; it does not evaluate catalog SQL.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { systemScope } from "../server/person-scope.ts";
import {
  enforcePostgresBloatControlAutovacuumPolicy,
  ensurePostgresConnectorSummarySourceRevisionPrimitive,
} from "../server/postgres-storage.ts";
import { installPostgresRecordLiveCounts } from "../server/record-live-counts.ts";

const TEST_SCOPE = systemScope("bootstrap steady-state locks test");

const CURRENT_RELOPTIONS = [
  "autovacuum_enabled=true",
  "autovacuum_vacuum_threshold=1",
  "autovacuum_vacuum_scale_factor=0.01",
  "autovacuum_vacuum_insert_threshold=50",
  "autovacuum_vacuum_insert_scale_factor=0.02",
  "autovacuum_analyze_threshold=50",
  "autovacuum_analyze_scale_factor=0.02",
];
const CURRENT_TOAST_RELOPTIONS = CURRENT_RELOPTIONS.slice(0, 5);

/** A recording client whose catalog answers say current or stale. */
class FakeBootClient {
  statements: string[] = [];
  catalogCurrent = true;
  lockErrorCode: string | undefined;

  async query(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const statement = sql.trim().replace(/\s+/g, " ");
    this.statements.push(statement);
    if (statement.startsWith("LOCK TABLE") && this.lockErrorCode) {
      const code = this.lockErrorCode;
      this.lockErrorCode = undefined;
      throw Object.assign(new Error("fixture migration failure"), { code });
    }
    if (statement.includes("AS current")) {
      return { rows: [{ current: this.catalogCurrent }], rowCount: 1 };
    }
    if (statement.includes("to_regclass($1)") && statement.includes("pg_namespace")) {
      // Every table the boot helpers touch exists in public in this fixture.
      return { rows: [{ name: params?.[0], oid: "1", schema: "public" }], rowCount: 1 };
    }
    if (statement.includes("toast_reloptions")) {
      const tables = (params?.[0] as string[]) ?? [];
      const rows = tables.map((table_name) => ({
        table_name,
        reloptions: this.catalogCurrent ? CURRENT_RELOPTIONS : null,
        toast_reloptions: this.catalogCurrent ? CURRENT_TOAST_RELOPTIONS : null,
      }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  }

  asStorageClient(): Parameters<typeof ensurePostgresConnectorSummarySourceRevisionPrimitive>[1] {
    return this as unknown as Parameters<typeof ensurePostgresConnectorSummarySourceRevisionPrimitive>[1];
  }

  asLiveCountsClient(): Parameters<typeof installPostgresRecordLiveCounts>[1] {
    return this as unknown as Parameters<typeof installPostgresRecordLiveCounts>[1];
  }
}

function assertNoLockOrAlter(client: FakeBootClient): void {
  assert.ok(
    !client.statements.some((s) => s.includes("LOCK TABLE")),
    `steady-state boot issued a table lock: ${client.statements.join(" | ")}`
  );
  assert.ok(
    !client.statements.some((s) => s.includes("ALTER TABLE")),
    `steady-state boot issued ALTER TABLE: ${client.statements.join(" | ")}`
  );
}

function assertLockTimeoutBefore(client: FakeBootClient, needle: string): void {
  const timeoutAt = client.statements.findIndex((s) => s.includes("SET LOCAL lock_timeout"));
  const lockAt = client.statements.findIndex((s) => s.includes(needle));
  assert.ok(lockAt >= 0, `expected a statement containing ${needle}: ${client.statements.join(" | ")}`);
  assert.ok(
    timeoutAt >= 0 && timeoutAt < lockAt,
    `lock_timeout must be set before ${needle}: ${client.statements.join(" | ")}`
  );
}

test("boot helpers with a fake positive catalog issues no LOCK TABLE or ALTER TABLE at any boot site", async () => {
  const client = new FakeBootClient();
  await ensurePostgresConnectorSummarySourceRevisionPrimitive(TEST_SCOPE, client.asStorageClient());
  await installPostgresRecordLiveCounts(TEST_SCOPE, client.asLiveCountsClient());
  await enforcePostgresBloatControlAutovacuumPolicy(client.asStorageClient());
  assertNoLockOrAlter(client);
  assert.ok(
    !client.statements.some((s) => /CREATE OR REPLACE (FUNCTION|TRIGGER)|DROP TRIGGER/.test(s)),
    `steady-state boot replaced functions/triggers: ${client.statements.join(" | ")}`
  );
});

test("a needed source-revision change sets lock_timeout before its LOCK TABLE", async () => {
  const client = new FakeBootClient();
  client.catalogCurrent = false;
  await ensurePostgresConnectorSummarySourceRevisionPrimitive(TEST_SCOPE, client.asStorageClient());
  assertLockTimeoutBefore(client, "LOCK TABLE");
});

test("source-revision boot retries lock contention but not statement cancellation", async () => {
  const contended = new FakeBootClient();
  contended.catalogCurrent = false;
  contended.lockErrorCode = "55P03";
  await ensurePostgresConnectorSummarySourceRevisionPrimitive(TEST_SCOPE, contended.asStorageClient());
  assert.equal(contended.statements.filter((sql) => sql.startsWith("SET LOCAL lock_timeout")).length, 2);
  assert.equal(contended.statements.filter((sql) => sql.startsWith("ROLLBACK")).length, 1);

  const cancelled = new FakeBootClient();
  cancelled.catalogCurrent = false;
  cancelled.lockErrorCode = "57014";
  await assert.rejects(
    ensurePostgresConnectorSummarySourceRevisionPrimitive(TEST_SCOPE, cancelled.asStorageClient()),
    { code: "57014" }
  );
  assert.equal(cancelled.statements.filter((sql) => sql.startsWith("LOCK TABLE")).length, 1);
});

test("a needed record-live-counts change sets lock_timeout before LOCK TABLE records", async () => {
  const client = new FakeBootClient();
  client.catalogCurrent = false;
  await installPostgresRecordLiveCounts(TEST_SCOPE, client.asLiveCountsClient());
  assertLockTimeoutBefore(client, "LOCK TABLE records");
});

test("stale bloat-control reloptions set lock_timeout before ALTER TABLE records", async () => {
  const client = new FakeBootClient();
  client.catalogCurrent = false;
  await enforcePostgresBloatControlAutovacuumPolicy(client.asStorageClient());
  assertLockTimeoutBefore(client, "ALTER TABLE records");
});
