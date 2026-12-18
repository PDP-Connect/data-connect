// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Live-Postgres counterpart to postgres-bootstrap-online-ddl.test.ts: the
 * fake client cannot prove that real pg_get_triggerdef renderings are
 * recognised as unchanged, that a disabled trigger is re-enabled, or that
 * the newest-runs index is valid on spine_events after a bootstrap.
 * Skips locally without a database; CI provides one through
 * configuredPostgresTestUrl, like the other *-postgres.test.ts files.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";

import {
  closePostgresStorage,
  enforcePostgresBloatControlAutovacuumPolicy,
  ensurePostgresConnectorSummarySourceRevisionPrimitive,
  ensurePostgresSemanticProofTriggers,
  ensurePostgresSpineEventsRunNewestIndex,
  getPostgresPool,
  initPostgresStorage,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { systemScope } from "../server/person-scope.ts";
import { installPostgresRecordLiveCounts } from "../server/record-live-counts.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const TEST_SCOPE = systemScope("bootstrap online DDL test");
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const TRIGGER_NAMES = [
  "semantic_proof_after_delete",
  "semantic_proof_after_insert",
  "semantic_proof_after_truncate",
  "semantic_proof_after_update",
];

async function triggerStates(): Promise<Array<{ tgname: string; tgenabled: string }>> {
  const result = await postgresQuery<{ tgname: string; tgenabled: string }>(
    `SELECT tgname, tgenabled FROM pg_trigger
      WHERE tgrelid = 'semantic_search_blob'::regclass AND NOT tgisinternal AND tgname = ANY($1)
      ORDER BY tgname`,
    [TRIGGER_NAMES]
  );
  return result.rows;
}

/** Run a bootstrap helper on a real client while recording its statements. */
async function recorded(
  run: (client: PoolClient) => Promise<void>
): Promise<string[]> {
  const client = await getPostgresPool().connect();
  const statements: string[] = [];
  try {
    const recording = {
      query: (sql: string, params?: unknown[]) => {
        statements.push(sql.trim().replace(/\s+/g, " "));
        return client.query(sql, params as never);
      },
    };
    // The boot helpers only issue queries; record each one on the real client.
    await run(recording as unknown as PoolClient);
  } finally {
    client.release();
  }
  return statements;
}

if (POSTGRES_URL) {
  test("bootstrap leaves four enabled triggers and a valid newest-runs index; second run issues no trigger DDL; a disabled trigger is re-enabled", async (t) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    t.after(async () => {
      await closePostgresStorage();
    });

    assert.deepEqual(
      (await triggerStates()).map((row) => [row.tgname, row.tgenabled]),
      TRIGGER_NAMES.map((name) => [name, "O"])
    );
    const index = await postgresQuery<{ valid: boolean; on_spine_events: boolean }>(
      `SELECT ix.indisvalid AS valid, (ix.indrelid = 'spine_events'::regclass) AS on_spine_events
         FROM pg_class idx
         JOIN pg_namespace ns ON ns.oid = idx.relnamespace
         JOIN pg_index ix ON ix.indexrelid = idx.oid
        WHERE ns.nspname = current_schema()
          AND idx.relname = 'idx_pg_spine_events_instance_run_newest'`
    );
    assert.deepEqual(index.rows, [{ valid: true, on_spine_events: true }]);

    // Real pg_get_triggerdef renderings must be recognised as unchanged.
    const second = await recorded((client) => ensurePostgresSemanticProofTriggers(TEST_SCOPE, client));
    assert.ok(
      !second.some((s) => /^(CREATE|DROP) TRIGGER/.test(s)),
      `second bootstrap issued trigger DDL: ${second.join(" | ")}`
    );
    const secondIndex = await recorded((client) => ensurePostgresSpineEventsRunNewestIndex(client));
    assert.ok(!secondIndex.some((s) => /^(CREATE|DROP) INDEX/.test(s)));

    // The predecessor exactly as #1800 created it is recognised by its real pg_get_indexdef and dropped.
    await postgresQuery(
      `CREATE INDEX idx_pg_spine_events_instance_run_recent
         ON spine_events(connector_instance_id, occurred_at DESC, event_seq DESC)
         WHERE run_id IS NOT NULL AND connector_instance_id IS NOT NULL`
    );
    const third = await recorded((client) => ensurePostgresSpineEventsRunNewestIndex(client));
    assert.deepEqual(
      third.filter((s) => /^(CREATE|DROP) INDEX/.test(s)),
      ["DROP INDEX CONCURRENTLY IF EXISTS idx_pg_spine_events_instance_run_recent"]
    );

    await postgresQuery(
      "ALTER TABLE semantic_search_blob DISABLE TRIGGER semantic_proof_after_insert"
    );
    await recorded((client) => ensurePostgresSemanticProofTriggers(TEST_SCOPE, client));
    assert.deepEqual(
      (await triggerStates()).map((row) => row.tgenabled),
      ["O", "O", "O", "O"],
      "disabled trigger is re-enabled by the next bootstrap"
    );
    await postgresQuery("ALTER TABLE semantic_search_blob ENABLE REPLICA TRIGGER semantic_proof_after_delete");
    await recorded((client) => ensurePostgresSemanticProofTriggers(TEST_SCOPE, client));
    assert.deepEqual(
      (await triggerStates()).map((row) => row.tgenabled),
      ["O", "O", "O", "O"],
      "a replica-only trigger is re-created to fire in ordinary sessions"
    );
  });
  test("a real current catalog skips the three steady-state DDL sites and each stale object is repaired", async () => {
    await withTemporaryPostgresDatabase({
      connectionString: POSTGRES_URL,
      databaseName: "boot_steady_catalog",
      closeConnections: closePostgresStorage,
    }, async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const sourceRevision = (client: Parameters<typeof ensurePostgresConnectorSummarySourceRevisionPrimitive>[1]) =>
        ensurePostgresConnectorSummarySourceRevisionPrimitive(TEST_SCOPE, client);
      const liveCounts = (client: Parameters<typeof installPostgresRecordLiveCounts>[1]) =>
        installPostgresRecordLiveCounts(TEST_SCOPE, client);
      const withoutDDL = (statements: string[]) => {
        assert.ok(!statements.some((sql) => /\b(?:LOCK TABLE|ALTER TABLE|CREATE OR REPLACE FUNCTION|CREATE TRIGGER|DROP TRIGGER|DROP FUNCTION|ALTER FUNCTION)\b/.test(sql)),
          `expected no catalog repair, got ${statements.join(" | ")}`);
      };
      withoutDDL(await recorded(sourceRevision));
      withoutDDL(await recorded(liveCounts));
      withoutDDL(await recorded(enforcePostgresBloatControlAutovacuumPolicy));

      await postgresQuery(`DROP TRIGGER pdpp_source_revision_connectors_update ON connectors;
        CREATE TRIGGER pdpp_source_revision_connectors_update AFTER UPDATE OF connector_id ON connectors
        FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_manifest()`);
      assert.ok((await recorded(sourceRevision)).some((sql) => sql.includes("LOCK TABLE")));
      withoutDDL(await recorded(sourceRevision));

      // Stale-body repair for every exact-prosrc boot-check function: the
      // next boot must reinstall it under lock, and the boot after that
      // must issue no DDL. Bodies that keep old fragments but drop a guard
      // (row, advance) are not current either.
      const staleTrigger = (name: string) =>
        `CREATE OR REPLACE FUNCTION ${name}() RETURNS TRIGGER LANGUAGE plpgsql
           AS $function$ BEGIN RETURN NULL; END; $function$`;
      const staleCases: Array<{
        name: string;
        stale: string;
        boot: (client: PoolClient) => Promise<void>;
        lock: string;
      }> = [
        {
          name: "pdpp_record_live_count_apply",
          stale: `CREATE OR REPLACE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT)
            RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_row",
          stale: `CREATE OR REPLACE FUNCTION pdpp_record_live_count_row()
            RETURNS TRIGGER LANGUAGE plpgsql AS $function$
            BEGIN
              PERFORM pdpp_record_live_count_apply(OLD.connector_instance_id, OLD.stream, -1);
              PERFORM pdpp_record_live_count_apply(NEW.connector_instance_id, NEW.stream, 1);
              RETURN NULL;
            END;
            $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_truncate",
          stale: staleTrigger("pdpp_record_live_count_truncate"),
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_advance_connector_summary_source_revision",
          stale: `CREATE OR REPLACE FUNCTION pdpp_advance_connector_summary_source_revision(target_id TEXT)
            RETURNS VOID LANGUAGE plpgsql AS $function$
            BEGIN
              UPDATE connector_instances SET source_revision = CASE
                WHEN source_revision IS NULL THEN 0
                ELSE source_revision + 1
              END;
            END;
            $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_source_row",
          stale: staleTrigger("pdpp_touch_connector_summary_source_row"),
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_instance",
          stale: staleTrigger("pdpp_touch_connector_summary_instance"),
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_manifest",
          stale: staleTrigger("pdpp_touch_connector_summary_manifest"),
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
      ];
      for (const staleCase of staleCases) {
        // biome-ignore lint/performance/noAwaitInLoops: each repair must finish before the next stale install.
        await postgresQuery(staleCase.stale);
        assert.ok(
          (await recorded(staleCase.boot)).some((sql) => sql.includes(staleCase.lock)),
          `${staleCase.name}: stale body repaired under lock`
        );
        withoutDDL(await recorded(staleCase.boot));
      }
      const rowBody = await postgresQuery<{ prosrc: string }>(
        "SELECT prosrc FROM pg_proc WHERE proname = 'pdpp_record_live_count_row' AND pronamespace = to_regnamespace(current_schema())"
      );
      assert.ok(rowBody.rows[0]?.prosrc.includes("TG_OP = 'UPDATE'"), "row guard reinstalled");
      assert.ok(rowBody.rows[0]?.prosrc.includes("NOT OLD.deleted"), "deleted guard reinstalled");
      const advanceBody = await postgresQuery<{ prosrc: string }>(
        "SELECT prosrc FROM pg_proc WHERE proname = 'pdpp_advance_connector_summary_source_revision' AND pronamespace = to_regnamespace(current_schema())"
      );
      assert.ok(
        advanceBody.rows[0]?.prosrc.includes("WHERE connector_instance_id = target_id"),
        "source-revision WHERE reinstalled"
      );

      // Attribute-only staleness (exact body, changed execution) is repaired.
      const attributeCases: Array<{
        alter: string;
        boot: (client: PoolClient) => Promise<void>;
        lock: string;
      }> = [
        {
          alter: "ALTER FUNCTION pdpp_touch_connector_summary_source_row() SET search_path = pg_catalog",
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          alter: "ALTER FUNCTION pdpp_touch_connector_summary_manifest() SECURITY DEFINER",
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          alter: "ALTER FUNCTION pdpp_advance_connector_summary_source_revision(TEXT) STABLE",
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          alter: "ALTER FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT) STRICT",
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
      ];
      for (const attributeCase of attributeCases) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential catalog mutations.
        await postgresQuery(attributeCase.alter);
        assert.ok(
          (await recorded(attributeCase.boot)).some((sql) => sql.includes(attributeCase.lock)),
          `${attributeCase.alter}: repaired under lock`
        );
        withoutDDL(await recorded(attributeCase.boot));
      }

      // An extra overload of an expected name is dropped by the repair boot,
      // not merely re-detected: exactly one pg_proc row remains per name.
      const overloadCases: Array<{
        name: string;
        create: string;
        boot: (client: PoolClient) => Promise<void>;
        lock: string;
      }> = [
        {
          name: "pdpp_record_live_count_apply",
          create: `CREATE FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, INTEGER)
            RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_advance_connector_summary_source_revision",
          create: `CREATE FUNCTION pdpp_advance_connector_summary_source_revision(TEXT, INTEGER DEFAULT 0)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
      ];
      for (const overloadCase of overloadCases) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential catalog mutations.
        await postgresQuery(overloadCase.create);
        assert.ok(
          (await recorded(overloadCase.boot)).some((sql) => sql.includes(overloadCase.lock)),
          `${overloadCase.name}: extra overload repaired under lock`
        );
        const remaining = await postgresQuery<{ count: string }>(
          `SELECT count(*)::text AS count FROM pg_proc
            WHERE proname = $1 AND pronamespace = to_regnamespace(current_schema())`,
          [overloadCase.name]
        );
        assert.equal(remaining.rows[0]?.count, "1", `${overloadCase.name}: extra overload dropped`);
        withoutDDL(await recorded(overloadCase.boot));
      }

      await postgresQuery("ALTER TABLE records SET (autovacuum_analyze_threshold = 123)");
      const repairs = (await recorded(enforcePostgresBloatControlAutovacuumPolicy)).filter((sql) => sql.startsWith("ALTER TABLE"));
      assert.equal(repairs.length, 1);
      assert.ok(repairs[0]?.startsWith("ALTER TABLE records SET"));
      withoutDDL(await recorded(enforcePostgresBloatControlAutovacuumPolicy));
    });
  });
}
