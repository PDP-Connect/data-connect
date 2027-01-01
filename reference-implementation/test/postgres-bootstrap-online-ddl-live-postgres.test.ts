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
          name: "pdpp_touch_connector_summary_records",
          stale: staleTrigger("pdpp_touch_connector_summary_records"),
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
      assert.ok(rowBody.rows[0]?.prosrc.includes("TG_OP = 'UPDATE'"), "update branch reinstalled");
      assert.ok(rowBody.rows[0]?.prosrc.includes("FROM old_rows WHERE NOT deleted"), "deleted guard reinstalled");
      const advanceBody = await postgresQuery<{ prosrc: string }>(
        "SELECT prosrc FROM pg_proc WHERE proname = 'pdpp_advance_connector_summary_source_revision' AND pronamespace = to_regnamespace(current_schema())"
      );
      assert.ok(
        advanceBody.rows[0]?.prosrc.includes("WHERE connector_instance_id = target_id"),
        "source-revision WHERE reinstalled"
      );

      // Attribute-only staleness (exact body, changed execution) and an
      // extra overload are repaired for every one of the seven functions:
      // repair under the lock, exactly one pg_proc row after, and a
      // no-DDL boot after that.
      const functionCases: Array<{
        name: string;
        alter: string;
        overload: string;
        boot: (client: PoolClient) => Promise<void>;
        lock: string;
      }> = [
        {
          name: "pdpp_advance_connector_summary_source_revision",
          alter: "ALTER FUNCTION pdpp_advance_connector_summary_source_revision(TEXT) STABLE",
          overload: `CREATE FUNCTION pdpp_advance_connector_summary_source_revision(TEXT, INTEGER DEFAULT 0)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_source_row",
          alter: "ALTER FUNCTION pdpp_touch_connector_summary_source_row() SET search_path = pg_catalog",
          overload: `CREATE FUNCTION pdpp_touch_connector_summary_source_row(INTEGER)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_instance",
          alter: "ALTER FUNCTION pdpp_touch_connector_summary_instance() SECURITY DEFINER",
          overload: `CREATE FUNCTION pdpp_touch_connector_summary_instance(INTEGER)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_touch_connector_summary_manifest",
          alter: "ALTER FUNCTION pdpp_touch_connector_summary_manifest() PARALLEL SAFE COST 1",
          overload: `CREATE FUNCTION pdpp_touch_connector_summary_manifest(INTEGER)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_record_live_count_apply",
          alter: "ALTER FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT) STRICT PARALLEL SAFE COST 1",
          overload: `CREATE FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, INTEGER)
            RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_row",
          alter: "ALTER FUNCTION pdpp_record_live_count_row() SET search_path = pg_catalog",
          overload: `CREATE FUNCTION pdpp_record_live_count_row(INTEGER)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_truncate",
          alter: "ALTER FUNCTION pdpp_record_live_count_truncate() SECURITY DEFINER",
          overload: `CREATE FUNCTION pdpp_record_live_count_truncate(INTEGER)
            RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
      ];
      const pgProcCount = async (name: string) => {
        const remaining = await postgresQuery<{ count: string }>(
          `SELECT count(*)::text AS count FROM pg_proc
            WHERE proname = $1 AND pronamespace = to_regnamespace(current_schema())`,
          [name]
        );
        return remaining.rows[0]?.count;
      };
      for (const functionCase of functionCases) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential catalog mutations.
        await postgresQuery(functionCase.alter);
        assert.ok(
          (await recorded(functionCase.boot)).some((sql) => sql.includes(functionCase.lock)),
          `${functionCase.alter}: repaired under lock`
        );
        assert.equal(await pgProcCount(functionCase.name), "1", `${functionCase.name}: one row after attribute repair`);
        withoutDDL(await recorded(functionCase.boot));

        await postgresQuery(functionCase.overload);
        assert.ok(
          (await recorded(functionCase.boot)).some((sql) => sql.includes(functionCase.lock)),
          `${functionCase.name}: extra overload repaired under lock`
        );
        assert.equal(await pgProcCount(functionCase.name), "1", `${functionCase.name}: extra overload dropped`);
        withoutDDL(await recorded(functionCase.boot));
      }

      // Expected-signature drift CREATE OR REPLACE cannot repair (argument
      // names, a parameter default, return type, argument modes) is dropped
      // and recreated fresh by the repair boot.
      const signatureCases: Array<{
        name: string;
        drift: string;
        boot: (client: PoolClient) => Promise<void>;
        lock: string;
        triggers?: Array<readonly [string, string]>;
      }> = [
        {
          name: "pdpp_advance_connector_summary_source_revision",
          drift: `DROP FUNCTION pdpp_advance_connector_summary_source_revision(TEXT);
            CREATE FUNCTION pdpp_advance_connector_summary_source_revision(other TEXT)
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_advance_connector_summary_source_revision",
          drift: `DROP FUNCTION pdpp_advance_connector_summary_source_revision(TEXT);
            CREATE FUNCTION pdpp_advance_connector_summary_source_revision(target_id TEXT DEFAULT '')
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_advance_connector_summary_source_revision",
          drift: `DROP FUNCTION pdpp_advance_connector_summary_source_revision(TEXT);
            CREATE FUNCTION pdpp_advance_connector_summary_source_revision(target_id TEXT)
              RETURNS TEXT LANGUAGE plpgsql AS $function$ BEGIN RETURN ''; END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_advance_connector_summary_source_revision",
          drift: `DROP FUNCTION pdpp_advance_connector_summary_source_revision(TEXT);
            CREATE FUNCTION pdpp_advance_connector_summary_source_revision(INOUT target_id TEXT)
              LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
        },
        {
          name: "pdpp_record_live_count_apply",
          drift: `DROP FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT);
            CREATE FUNCTION pdpp_record_live_count_apply(a TEXT, b TEXT, c BIGINT)
              RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_apply",
          drift: `DROP FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT);
            CREATE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT DEFAULT 0)
              RETURNS VOID LANGUAGE sql AS $function$ SELECT NULL::void $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          name: "pdpp_record_live_count_apply",
          drift: `DROP FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT);
            CREATE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT)
              RETURNS BIGINT LANGUAGE sql AS $function$ SELECT 1::bigint $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
        },
        {
          // A trigger function with a drifted return type: its install-owned
          // trigger is dropped first and recreated by the same boot.
          name: "pdpp_touch_connector_summary_instance",
          drift: `DROP TRIGGER pdpp_source_revision_connector_instances_update ON connector_instances;
            DROP FUNCTION pdpp_touch_connector_summary_instance();
            CREATE FUNCTION pdpp_touch_connector_summary_instance()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
          triggers: [["connector_instances", "pdpp_source_revision_connector_instances_update"]],
        },
        {
          name: "pdpp_record_live_count_row",
          drift: `DROP TRIGGER pdpp_record_live_counts_insert ON records;
            DROP TRIGGER pdpp_record_live_counts_update ON records;
            DROP TRIGGER pdpp_record_live_counts_delete ON records;
            DROP FUNCTION pdpp_record_live_count_row();
            CREATE FUNCTION pdpp_record_live_count_row()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
          triggers: [
            ["records", "pdpp_record_live_counts_insert"],
            ["records", "pdpp_record_live_counts_update"],
            ["records", "pdpp_record_live_counts_delete"],
          ],
        },
        {
          name: "pdpp_record_live_count_truncate",
          drift: `DROP TRIGGER pdpp_record_live_counts_truncate ON records;
            DROP FUNCTION pdpp_record_live_count_truncate();
            CREATE FUNCTION pdpp_record_live_count_truncate()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: liveCounts as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE records",
          triggers: [["records", "pdpp_record_live_counts_truncate"]],
        },
        {
          name: "pdpp_touch_connector_summary_records",
          drift: `DROP TRIGGER pdpp_source_revision_records_insert ON records;
            DROP TRIGGER pdpp_source_revision_records_update ON records;
            DROP TRIGGER pdpp_source_revision_records_delete ON records;
            DROP TRIGGER pdpp_source_revision_records_truncate ON records;
            DROP FUNCTION pdpp_touch_connector_summary_records();
            CREATE FUNCTION pdpp_touch_connector_summary_records()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
          triggers: [
            ["records", "pdpp_source_revision_records_insert"],
            ["records", "pdpp_source_revision_records_update"],
            ["records", "pdpp_source_revision_records_delete"],
            ["records", "pdpp_source_revision_records_truncate"],
          ],
        },
        {
          name: "pdpp_touch_connector_summary_source_row",
          drift: `DROP TRIGGER pdpp_source_revision_version_counter ON version_counter;
            DROP TRIGGER pdpp_source_revision_connector_schedules ON connector_schedules;
            DROP TRIGGER pdpp_source_revision_controller_active_runs ON controller_active_runs;
            DROP TRIGGER pdpp_source_revision_retained_size_connection ON retained_size_connection;
            DROP TRIGGER pdpp_source_revision_retained_size_stream ON retained_size_stream;
            DROP TRIGGER pdpp_source_revision_manifest_write_violations ON manifest_write_violations;
            DROP TRIGGER pdpp_source_revision_spine_events ON spine_events;
            DROP FUNCTION pdpp_touch_connector_summary_source_row();
            CREATE FUNCTION pdpp_touch_connector_summary_source_row()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
          triggers: [
            ["version_counter", "pdpp_source_revision_version_counter"],
            ["connector_schedules", "pdpp_source_revision_connector_schedules"],
            ["controller_active_runs", "pdpp_source_revision_controller_active_runs"],
            ["retained_size_connection", "pdpp_source_revision_retained_size_connection"],
            ["retained_size_stream", "pdpp_source_revision_retained_size_stream"],
            ["manifest_write_violations", "pdpp_source_revision_manifest_write_violations"],
            ["spine_events", "pdpp_source_revision_spine_events"],
          ],
        },
        {
          name: "pdpp_touch_connector_summary_manifest",
          drift: `DROP TRIGGER pdpp_source_revision_connectors_update ON connectors;
            DROP TRIGGER pdpp_source_revision_connectors_insert ON connectors;
            DROP TRIGGER pdpp_source_revision_connectors_delete ON connectors;
            DROP FUNCTION pdpp_touch_connector_summary_manifest();
            CREATE FUNCTION pdpp_touch_connector_summary_manifest()
              RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`,
          boot: sourceRevision as (client: PoolClient) => Promise<void>,
          lock: "LOCK TABLE",
          triggers: [
            ["connectors", "pdpp_source_revision_connectors_update"],
            ["connectors", "pdpp_source_revision_connectors_insert"],
            ["connectors", "pdpp_source_revision_connectors_delete"],
          ],
        },
      ];
      for (const signatureCase of signatureCases) {
        // biome-ignore lint/performance/noAwaitInLoops: sequential catalog mutations.
        await postgresQuery(signatureCase.drift);
        assert.ok(
          (await recorded(signatureCase.boot)).some((sql) => sql.includes(signatureCase.lock)),
          `${signatureCase.name}: signature drift repaired under lock`
        );
        assert.equal(await pgProcCount(signatureCase.name), "1", `${signatureCase.name}: one row after signature repair`);
        for (const [table, trigger] of signatureCase.triggers ?? []) {
          // biome-ignore lint/performance/noAwaitInLoops: sequential catalog reads.
          const found = await postgresQuery<{ count: string }>(
            `SELECT count(*)::text AS count FROM pg_trigger t
               JOIN pg_class c ON c.oid = t.tgrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = current_schema() AND c.relname = $1 AND t.tgname = $2
                AND NOT t.tgisinternal AND t.tgenabled = 'O'`,
            [table, trigger]
          );
          assert.equal(found.rows[0]?.count, "1", `${trigger} on ${table} recreated and enabled`);
        }
        withoutDDL(await recorded(signatureCase.boot));
      }

      // Same-name aggregate/procedure overloads are dropped with the
      // matching DROP kind, not DROP FUNCTION.
      await postgresQuery(
        "CREATE AGGREGATE pdpp_record_live_count_apply(BIGINT) (SFUNC = int8pl, STYPE = BIGINT)"
      );
      assert.ok((await recorded(liveCounts)).some((sql) => sql.includes("LOCK TABLE records")));
      assert.equal(await pgProcCount("pdpp_record_live_count_apply"), "1", "aggregate overload dropped");
      withoutDDL(await recorded(liveCounts));
      await postgresQuery(
        `CREATE PROCEDURE pdpp_advance_connector_summary_source_revision(INTEGER)
           LANGUAGE plpgsql AS $function$ BEGIN END; $function$`
      );
      assert.ok((await recorded(sourceRevision)).some((sql) => sql.includes("LOCK TABLE")));
      assert.equal(
        await pgProcCount("pdpp_advance_connector_summary_source_revision"),
        "1",
        "procedure overload dropped"
      );
      withoutDDL(await recorded(sourceRevision));

      // An extra overload with a dependent object is not silently cascaded:
      // the boot fails naming the dependent, and repairs once it is gone.
      await postgresQuery(
        `CREATE FUNCTION pdpp_record_live_count_apply(TEXT)
           RETURNS INTEGER LANGUAGE sql AS $function$ SELECT 1 $function$;
         CREATE VIEW pdpp_test_dependent_view AS SELECT pdpp_record_live_count_apply('x') AS applied`
      );
      await assert.rejects(recorded(liveCounts), /pdpp_test_dependent_view/);
      await postgresQuery("DROP VIEW pdpp_test_dependent_view");
      assert.ok((await recorded(liveCounts)).some((sql) => sql.includes("LOCK TABLE records")));
      assert.equal(await pgProcCount("pdpp_record_live_count_apply"), "1", "dependent overload dropped after view removal");
      withoutDDL(await recorded(liveCounts));

      // Aggregates whose DROP identity is not oidvectortypes: a zero-argument
      // (*) aggregate and an ordered-set aggregate are dropped by their
      // pg_get_function_identity_arguments identity, not name()/name(text, bigint).
      // The zero-argument aggregate has the real trigger function's signature, so it replaces that function
      // (and, by CASCADE, its triggers); the repair must drop the aggregate and restore both.
      await postgresQuery(
        `DROP FUNCTION pdpp_record_live_count_row() CASCADE;
         CREATE AGGREGATE pdpp_record_live_count_row(*) (SFUNC = int8inc, STYPE = BIGINT, INITCOND = '0')`
      );
      assert.ok((await recorded(liveCounts)).some((sql) => sql.includes("LOCK TABLE records")));
      assert.equal(await pgProcCount("pdpp_record_live_count_row"), "1", "zero-argument aggregate dropped");
      withoutDDL(await recorded(liveCounts));
      await postgresQuery(
        "CREATE AGGREGATE pdpp_advance_connector_summary_source_revision(TEXT ORDER BY BIGINT) (SFUNC = int8pl, STYPE = BIGINT, INITCOND = '0')"
      );
      assert.ok((await recorded(sourceRevision)).some((sql) => sql.includes("LOCK TABLE")));
      assert.equal(
        await pgProcCount("pdpp_advance_connector_summary_source_revision"),
        "1",
        "ordered-set aggregate dropped"
      );
      withoutDDL(await recorded(sourceRevision));

      // A same-named trigger on another table is not this install's own
      // trigger: startup stops naming it and leaves it in place, for both
      // installs, instead of dropping it or erroring on the wrong relation.
      const otherTriggerCount = async (table: string, trigger: string) => {
        const found = await postgresQuery<{ count: string }>(
          `SELECT count(*)::text AS count FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
            WHERE c.relname = $1 AND t.tgname = $2 AND NOT t.tgisinternal`,
          [table, trigger]
        );
        return found.rows[0]?.count;
      };
      await postgresQuery(
        `CREATE TABLE pdpp_test_other (id INTEGER);
         CREATE FUNCTION pdpp_record_live_count_apply() RETURNS TRIGGER LANGUAGE plpgsql
           AS $function$ BEGIN RETURN NULL; END; $function$;
         CREATE TRIGGER pdpp_record_live_counts_insert AFTER INSERT ON pdpp_test_other
           FOR EACH ROW EXECUTE FUNCTION pdpp_record_live_count_apply()`
      );
      await assert.rejects(recorded(liveCounts), /pdpp_test_other/);
      assert.equal(
        await otherTriggerCount("pdpp_test_other", "pdpp_record_live_counts_insert"),
        "1",
        "same-named trigger on another table left in place (live counts)"
      );
      await postgresQuery(
        `DROP TRIGGER pdpp_record_live_counts_insert ON pdpp_test_other;
         DROP TABLE pdpp_test_other`
      );
      // The leftover zero-argument overload is no longer blocked, so the next boot drops it.
      assert.ok((await recorded(liveCounts)).some((sql) => sql.includes("LOCK TABLE records")));
      assert.equal(await pgProcCount("pdpp_record_live_count_apply"), "1");
      withoutDDL(await recorded(liveCounts));
      await postgresQuery(
        `CREATE TABLE pdpp_test_other (id INTEGER);
         CREATE FUNCTION pdpp_advance_connector_summary_source_revision() RETURNS TRIGGER LANGUAGE plpgsql
           AS $function$ BEGIN RETURN NULL; END; $function$;
         CREATE TRIGGER pdpp_source_revision_records_insert AFTER INSERT ON pdpp_test_other
           FOR EACH ROW EXECUTE FUNCTION pdpp_advance_connector_summary_source_revision()`
      );
      await assert.rejects(recorded(sourceRevision), /pdpp_test_other/);
      assert.equal(
        await otherTriggerCount("pdpp_test_other", "pdpp_source_revision_records_insert"),
        "1",
        "same-named trigger on another table left in place (source revision)"
      );
      await postgresQuery(
        `DROP TRIGGER pdpp_source_revision_records_insert ON pdpp_test_other;
         DROP TABLE pdpp_test_other`
      );
      assert.ok((await recorded(sourceRevision)).some((sql) => sql.includes("LOCK TABLE")));
      assert.equal(await pgProcCount("pdpp_advance_connector_summary_source_revision"), "1");
      withoutDDL(await recorded(sourceRevision));

      // Evidence computed while the advance function was broken must not stay
      // current after the repair boot: the reinstall advances every
      // instance's source_revision in the same locked transaction, and a
      // steady-state boot after it advances nothing.
      await postgresQuery(
        `INSERT INTO connectors (connector_id, manifest, created_at)
           VALUES ('pdpp-test-connector', '{}', '2026-01-01T00:00:00Z');
         INSERT INTO connector_instances
           (connector_instance_id, owner_subject_id, connector_id, display_name,
            source_kind, source_binding_key, created_at, updated_at)
           VALUES ('pdpp-test-instance', 'owner', 'pdpp-test-connector', 'Test',
                   'manual', 'pdpp-test', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO connector_summary_evidence (connector_instance_id, connector_id, source_revision)
           VALUES ('pdpp-test-instance', 'pdpp-test-connector', 0)`
      );
      const revisions = async () => {
        const found = await postgresQuery<{ instance_revision: string; evidence_revision: string }>(
          `SELECT i.source_revision::text AS instance_revision,
                  e.source_revision::text AS evidence_revision
             FROM connector_instances i
             JOIN connector_summary_evidence e
               ON e.connector_instance_id = i.connector_instance_id
            WHERE i.connector_instance_id = 'pdpp-test-instance'`
        );
        return found.rows[0];
      };
      await postgresQuery(
        `CREATE OR REPLACE FUNCTION pdpp_advance_connector_summary_source_revision(target_id TEXT)
           RETURNS VOID LANGUAGE plpgsql AS $function$ BEGIN END; $function$`
      );
      await postgresQuery(
        "UPDATE connector_instances SET display_name = 'Renamed' WHERE connector_instance_id = 'pdpp-test-instance'"
      );
      assert.deepEqual(
        await revisions(),
        { instance_revision: "0", evidence_revision: "0" },
        "write under the broken advance function left evidence matching the revision"
      );
      assert.ok((await recorded(sourceRevision)).some((sql) => sql.includes("LOCK TABLE")));
      assert.deepEqual(
        await revisions(),
        { instance_revision: "1", evidence_revision: "0" },
        "repair boot advanced the instance so the stale evidence is no longer current"
      );
      withoutDDL(await recorded(sourceRevision));
      assert.deepEqual(
        await revisions(),
        { instance_revision: "1", evidence_revision: "0" },
        "steady-state boot advanced nothing"
      );
      await postgresQuery(
        `DELETE FROM connector_summary_evidence WHERE connector_instance_id = 'pdpp-test-instance';
         DELETE FROM connector_instances WHERE connector_instance_id = 'pdpp-test-instance';
         DELETE FROM connectors WHERE connector_id = 'pdpp-test-connector'`
      );

      await postgresQuery("ALTER TABLE records SET (autovacuum_analyze_threshold = 123)");
      const repairs = (await recorded(enforcePostgresBloatControlAutovacuumPolicy)).filter((sql) => sql.startsWith("ALTER TABLE"));
      assert.equal(repairs.length, 1);
      assert.ok(repairs[0]?.startsWith("ALTER TABLE records SET"));
      withoutDDL(await recorded(enforcePostgresBloatControlAutovacuumPolicy));
    });
  });
}
