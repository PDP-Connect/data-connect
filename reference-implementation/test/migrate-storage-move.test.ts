// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Moving a SQLite database that the server's own code created to a PostgreSQL database that the server's own code
 * created: nothing is lost or changed, a stop in the middle leaves nothing behind, and the target works as a server's
 * database afterwards. All data is invented.
 */

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { TABLE_TREATMENTS } from "../scripts/migrate-storage/table-treatment.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CLI = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
const ROWS = 200;
const BIG = 9_007_199_254_740_993n; // 2^53 + 1: a JavaScript number cannot hold it.
const LARGEST = 9_223_372_036_854_775_807n;
const AT = "2026-05-01T00:00:00.000Z";
const LONG_AGO = "0001-01-01T00:00:00.000Z";
const TEXTS = ["", "plain", "🧑‍🚀 zero\u200bwidth\u200d\ufeff", "line\nbreak\ttab 'quote' \"double\" \\ $1 {}", LONG_AGO, "null", "[]"];
const JSONS = [
  "[]",
  "{}",
  "null",
  '"text"',
  '{"a":1,"a":2,"b":{"c":[],"c":[1]}}',
  '{"n":9007199254740993,"d":0.12345678901234567890,"e":1e30}',
  '["🧑‍🚀\u200b",null,true,[],{"":""}]',
];

/** The 33 tables, in the order in which their rows can be written. */
const MOVED = [
  "connector_definition_origins", "connector_installs", "connector_activations", "connector_install_catalog_state",
  "connector_auto_update_state", "connector_instance_groups", "connector_instance_tombstones",
  "collection_run_sequences", "connector_coverage_horizons", "connector_detail_gaps", "connector_observation_runs",
  "connector_requested_deletions", "stream_evidence_run_registry", "manifest_write_violations", "manual_import_sets",
  "owner_show_on_today_preferences", "acquisition_batches", "record_acquisition_provenance",
  "record_derived_repair_pending", "record_rejection_quota", "record_rejections", "connector_definition_removals",
  "manual_upload_artifacts", "connector_activation_source_identity_evidence", "connector_attention_records",
  "connector_checkpoint_withholds", "browser_surfaces", "browser_surface_leases", "browser_surface_replacement_receipts",
  "browser_surface_replacement_selection_override_batches", "browser_surface_replacement_selection_overrides",
  "browser_surface_replacement_selection_override_audit_outbox", "rs_opaque_cursors",
] as const;

const cycle = <T>(values: readonly T[], i: number): T => values[i % values.length] as T;

/** Columns whose value the schema decides: keys, references and CHECK lists. Every other column gets the hard values. */
function decided(table: string, column: string, i: number): unknown {
  const each: Record<string, unknown> = {
    connection_id: table === "manual_import_sets" ? (i % 3 === 0 ? null : `inst_${i}`) : `inst_${i}`,
    connector_id: `connector_${i}`,
    connector_instance_id: `inst_${i}`,
  };
  const only: Record<string, unknown> = {
    "acquisition_batches.acquisition_method": cycle(["provider_api", "owner_artifact", "browser_polyfill"], i),
    "acquisition_batches.artifact_sha256": i < 3 ? "same artifact" : i % 2 ? null : `artifact_${i}`,
    "acquisition_batches.batch_id": `batch_${i}`,
    // The first batches were replaced by later ones, so a row names a row that is copied after it.
    "acquisition_batches.superseded_by_batch_id": i < 2 ? `batch_${i + 1}` : i === 5 ? `batch_${ROWS - 1}` : null,
    "acquisition_batches.status": cycle(["validated", "committed", "duplicate", "failed"], i),
    "browser_surface_leases.priority_class": cycle(["interactive", "background"], i),
    "browser_surface_leases.run_id": `run_${i}`,
    "browser_surface_leases.status": cycle(
      ["waiting_for_browser_surface", "starting_surface", "leased", "released", "expired", "deferred", "cancelled", "surface_failed"], i
    ),
    "browser_surface_leases.surface_id": i % 5 === 0 ? null : `surface_${i}`,
    "browser_surface_leases.wait_reason": cycle([null, "capacity_full", "lease_wait_timeout"], i),
    "browser_surface_replacement_receipts.cause": cycle(["capacity_pressure", "idle_ttl", "external_or_host_loss"], i),
    "browser_surface_replacement_receipts.idempotency_key": `idempotency_${i}`,
    "browser_surface_replacement_receipts.next_generation_hash": `generation_${i}`,
    "browser_surface_replacement_receipts.phase": cycle(["started", "completed", "terminal"], i),
    "browser_surface_replacement_receipts.replacement_id": `replacement_${i}`,
    "browser_surface_replacement_receipts.terminal_outcome": i % 3 === 2 ? cycle(["failed", "abandoned"], i) : null,
    "browser_surface_replacement_selection_override_audit_outbox.operation": cycle(["apply", "revoke"], i),
    "browser_surface_replacement_selection_override_audit_outbox.replacement_batch_id": `batch_${i}`,
    "browser_surfaces.backend": "neko",
    "browser_surfaces.health": cycle(["starting", "ready", "unhealthy", "stopping"], i),
    "browser_surfaces.retained": cycle([null, 0, 1], i),
    "browser_surfaces.surface_id": `surface_${i}`,
    "browser_surfaces.surface_mode": cycle([null, "static", "dynamic"], i),
    "connector_activations.state": cycle(["active", "repair_required"], i),
    "connector_attention_records.lifecycle": cycle(
      ["open", "acknowledged", "in_progress", "resolved", "expired", "cancelled", "superseded"], i
    ),
    "connector_attention_records.sensitivity": cycle(["none", "non_secret", "secret"], i),
    "connector_checkpoint_withholds.consecutive_runs": i + 1,
    "connector_coverage_horizons.basis": cycle(["provider_stated", "provider_confirmed"], i),
    "connector_coverage_horizons.reason": cycle(["provider_retention_policy", "consent_window"], i),
    "connector_definition_origins.origin": cycle(["shipped", "added_on_server"], i),
    "connector_definition_removals.actor_person_id": null,
    "connector_detail_gaps.status": cycle(["pending", "in_progress", "recovered", "terminal"], i),
    "connector_install_catalog_state.id": 1,
    "connector_observation_runs.record_version": 1,
    "connector_requested_deletions.state": cycle(["waiting", "held", "approved", "kept"], i),
    "manual_import_sets.requested_connection_id": i % 3 === 0 ? `inst_${i}` : null,
    "manual_import_sets.run_id": i % 4 === 0 ? null : `run_${i}`,
    "manual_import_sets.set_hash": `hash_${i} ${cycle(TEXTS, i)}`,
    "manual_upload_artifacts.acquisition_batch_id": i % 3 === 0 ? null : `batch_${i}`,
    "manual_upload_artifacts.status": cycle(["uploaded", "validating", "staged", "duplicate", "failed"], i),
    "owner_show_on_today_preferences.show_on_today": i % 2,
    "record_acquisition_provenance.batch_id": `batch_${i}`,
    "record_rejection_quota.owner_subject_id": `owner_${i}`,
    "record_rejections.owner_subject_id": `owner_${i}`,
    "record_rejections.payload":
      i === 0 ? Buffer.alloc(1024 * 1024, 0xa5) : i === 1 ? Buffer.alloc(0) : Buffer.from([0, 255, i % 256, 39, 92]),
    "record_rejections.replay_key": `replay_${i}`,
    "record_rejections.status": cycle(["pending", "stale_after_acceptance"], i),
    "rs_opaque_cursors.kind": cycle(["changes_since", "page", "changes_since", "changes_page"], i),
  };
  const exact = `${table}.${column}`;
  if (Object.hasOwn(only, exact)) return only[exact];
  return Object.hasOwn(each, column) ? each[column] : undefined;
}

interface SourceColumn { name: string; notnull: number; pk: number; type: string }

/** Values for one row, by the columns that the server's own schema has. `int4` names the columns PostgreSQL keeps in 32 bits. */
function row(table: string, columns: readonly SourceColumn[], json: ReadonlySet<string>, int4: ReadonlySet<string>, i: number) {
  return columns.map((column) => {
    const value = decided(table, column.name, i);
    if (value !== undefined) return value;
    if (column.pk) return column.type === "INTEGER" ? BigInt(i) + BIG : `${column.name}_${i} ${cycle(TEXTS, i)}`;
    if (!column.notnull && i % 5 === 0) return null;
    if (column.type === "INTEGER") {
      return int4.has(`${table}.${column.name}`) ? cycle([0, 1, 2_147_483_647], i) : cycle([0n, 1n, BIG, LARGEST], i);
    }
    return json.has(`${table}.${column.name}`) ? cycle(JSONS, i) : cycle(TEXTS, i);
  });
}

async function targetTypes(databaseUrl: string): Promise<{ int4: Set<string>; json: Set<string> }> {
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  await closePostgresStorage();
  const { rows } = await query(databaseUrl, "SELECT table_name || '.' || column_name AS name, data_type FROM information_schema.columns WHERE table_schema = 'public'");
  const named = (type: string) => new Set(rows.filter((r) => r.data_type === type).map((r) => String(r.name)));
  return { int4: named("integer"), json: named("jsonb") };
}

async function query(databaseUrl: string, sql: string): Promise<{ rows: Record<string, unknown>[] }> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await client.query<Record<string, unknown>>(sql);
  } finally {
    await client.end();
  }
}

function fill(path: string, types: { int4: Set<string>; json: Set<string> }): Map<string, number> {
  initDb(path);
  const db = getDb();
  const counts = new Map<string, number>();
  db.transaction(() => {
    for (let i = 0; i < ROWS; i += 1) {
      db.prepare("INSERT INTO connectors(connector_id, manifest) VALUES (?, ?)").run(`connector_${i}`, JSON.stringify({ streams: [] }));
      db.prepare(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
           source_binding_key, source_binding_json, created_at, updated_at)
         VALUES (?, 'owner', ?, ?, 'active', 'manual', ?, '{}', ?, ?)`
      ).run(`inst_${i}`, `connector_${i}`, cycle(TEXTS, i), `key_${i}`, AT, AT);
    }
    db.pragma("defer_foreign_keys = ON");
    for (const table of MOVED) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as SourceColumn[];
      const insert = db.prepare(`INSERT INTO ${table}(${columns.map((c) => c.name).join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
      // The schema allows one row here: CHECK (id = 1).
      const rows = table === "connector_install_catalog_state" ? 1 : ROWS;
      for (let i = 0; i < rows; i += 1) insert.run(...row(table, columns, types.json, types.int4, i));
      // Page positions stay behind: see `rowIsMoved`.
      counts.set(table, table === "rs_opaque_cursors" ? ROWS / 2 : rows);
    }
    const spine = db.prepare(
      `INSERT INTO spine_events(event_seq, event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         object_type, object_id, status, connector_instance_id, data_json, version)
       VALUES (?, ?, 'run.completed', ?, ?, 's', 't', 'runtime', 'a', 'run', ?, 'ok', 'inst_1', '{}', '1')`
    );
    for (let i = 0; i < 3; i += 1) spine.run(i + 1, `event_${i}`, AT, AT, `run_${i}`);
    for (let i = 1; i <= 3; i += 1) {
      db.prepare("INSERT INTO run_history(id, connector_id, connector_instance_id, source_json, status, started_at) VALUES (?, 'connector_1', 'inst_1', '{}', 'succeeded', ?)").run(i, AT);
      db.prepare(
        "INSERT INTO records(id, connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES (?, 'connector_1', 'inst_1', 's', ?, ?, ?)"
      ).run(i, `key_${i}`, cycle(JSONS, 4), AT);
    }
    // The newest record was number 9 and is deleted since: a reader's saved position can be past it.
    db.prepare("INSERT INTO records(id, connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES (9, 'connector_1', 'inst_1', 's', 'gone', '{}', ?)").run(AT);
    db.prepare("DELETE FROM records WHERE id = 9").run();
    // The columns a later version added with ALTER TABLE, which the CREATE TABLE text does not name. Last, because SQLite's own triggers
    // count the rows above as changes of their source.
    db.prepare("UPDATE connector_instances SET run_sequence_issued = 41, storage_epoch = 7, source_revision = 12").run();
    // A new database holds a few rows of tables without a rule. This is about the tables that have one.
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
      if (TABLE_TREATMENTS[name] === "NOT YET") db.prepare(`DELETE FROM ${name}`).run();
    }
  })();
  closeDb();
  return counts;
}

function start(path: string, databaseUrl: string, ...flags: string[]): { child: ChildProcess; done: Promise<{ code: number | null; output: string }>; output: () => string } {
  const child = spawn(process.execPath, ["--import", "tsx", CLI, "execute", "--from", path, "--to", databaseUrl, "--json", ...flags]);
  let output = "";
  child.stdout.on("data", (data: Buffer) => { output += data; });
  child.stderr.on("data", (data: Buffer) => { output += data; });
  const done = new Promise<{ code: number | null; output: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, output }));
  });
  return { child, done, output: () => output };
}

const events = (output: string, kind: string): Record<string, unknown>[] =>
  output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>).filter((e) => e.kind === kind);

async function withSource(label: string, fn: (path: string, databaseUrl: string, counts: Map<string, number>) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-whole-"));
  const path = join(dir, "pdpp.sqlite");
  try {
    await withTemporaryPostgresDatabase(
      { connectionString: configuredPostgresTestUrl ?? "", databaseName: `pdpp_test_move_whole_${process.pid}_${label}`, templateName: null },
      async (databaseUrl) => fn(path, databaseUrl, fill(path, await targetTypes(databaseUrl)))
    );
  } finally {
    closeDb();
    await closePostgresStorage();
    rmSync(dir, { force: true, recursive: true });
  }
}

const options = { skip: configuredPostgresTestUrl ? false : "requires the dedicated PostgreSQL test runner", timeout: 300_000 };

test("the 33 tables arrive whole and equal, and the target goes on counting", options, async () => {
  await withSource("whole", async (path, databaseUrl, counts) => {
    const { code, output } = await start(path, databaseUrl).done;
    assert.equal(code, 0, output.slice(-3000));
    const compared = new Map(events(output, "compare-end").map((e) => [e.table, e]));
    for (const table of MOVED) {
      const rows = counts.get(table);
      assert.deepEqual(compared.get(table), { equal: true, kind: "compare-end", sourceRows: rows, table, targetRows: rows });
    }

    // Read back with other eyes than the command's own comparison.
    const one = async (sql: string) => (await query(databaseUrl, sql)).rows[0];
    assert.deepEqual(
      await one("SELECT run_sequence_issued::text AS a, storage_epoch::text AS b, source_revision::text AS c FROM connector_instances WHERE connector_instance_id = 'inst_1'"),
      { a: "41", b: "7", c: "12" },
      "columns added by ALTER TABLE arrive, and the target's triggers did not count the copy as a change"
    );
    assert.deepEqual(await one("SELECT warnings_json::text AS v FROM acquisition_batches WHERE batch_id = 'batch_0'"), { v: "[]" });
    assert.deepEqual(await one("SELECT source_json::text AS v FROM connector_detail_gaps WHERE connector_instance_id = 'inst_4'"), { v: '{"a": 2, "b": {"c": [1]}}' });
    assert.deepEqual(await one("SELECT source_json ->> 'n' AS n, source_json ->> 'd' AS d FROM connector_detail_gaps WHERE connector_instance_id = 'inst_5'"), {
      d: "0.12345678901234567890", n: String(BIG),
    });
    assert.deepEqual(await one("SELECT length(payload) AS n, md5(payload) AS h FROM record_rejections WHERE replay_key = 'replay_0'"), {
      h: (await import("node:crypto")).createHash("md5").update(Buffer.alloc(1024 * 1024, 0xa5)).digest("hex"), n: 1024 * 1024,
    });
    assert.deepEqual(await one("SELECT max(run_sequence)::text AS v, count(*) FILTER (WHERE run_sequence = 9007199254740993)::int AS n FROM collection_run_sequences"), {
      n: ROWS / 4, v: String(LARGEST),
    });
    assert.deepEqual(await one("SELECT count(*)::int AS n FROM pg_trigger WHERE tgenabled <> 'O'"), { n: 0 }, "triggers are back");
    assert.deepEqual(await one("SELECT count(*)::int AS n FROM pg_constraint WHERE condeferred"), { n: 0 }, "constraints are back");

    // The server's start on the target repeats the upgrades that the moved rows were not known to have had.
    const receipts = async () => Object.fromEntries((await query(databaseUrl, "SELECT migration_id, status FROM storage_migration_ledger")).rows.map((r) => [r.migration_id, r.status]));
    assert.deepEqual(await receipts(), {
      grant_required_fields_v1: "complete", local_device_connector_canonicalization_v1: "pending",
      record_sort_values_in_utc_v1: "pending", renamed_connector_ids_v3: "pending",
      retired_collection_source_ids_v1: "pending", run_history_device_run_provenance_v1: "pending",
    });
    // The target's own trigger counted the records that were moved.
    assert.deepEqual(await one("SELECT live_count::int AS n FROM record_live_counts WHERE connector_instance_id = 'inst_1'"), { n: 3 });
    // The test lane's guard admits no database that holds records.
    await query(databaseUrl, "DELETE FROM records");
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await closePostgresStorage();
    const after = await receipts();
    // The sort values are the running server's work, after it answers.
    assert.equal(after.record_sort_values_in_utc_v1, "pending");
    delete after.record_sort_values_in_utc_v1;
    assert.deepEqual([...new Set(Object.values(after))], ["complete"]);

    // One new row in each moved table that has a counter: a counter left at 1 would collide.
    const event = await one(
      `INSERT INTO spine_events(event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id, object_type, object_id, status, data_json, version)
       VALUES ('new', 'x', '${AT}', '${AT}', 's', 't', 'runtime', 'a', 'run', 'r', 'ok', '{}', '1') RETURNING event_seq::int AS n`
    );
    assert.deepEqual(event, { n: 4 });
    assert.deepEqual(
      await one(`INSERT INTO run_history(connector_id, connector_instance_id, source_json, status, started_at) VALUES ('connector_1', 'inst_1', '{}', 'succeeded', '${AT}') RETURNING id::int AS n`),
      { n: 4 }
    );
    assert.deepEqual(
      await one(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at)
                 VALUES ('connector_1', 'inst_1', 's', 'new', 'new', '{}', '${AT}') RETURNING id::int AS n`),
      { n: 10 }, "a number the source gave out is not given out again"
    );
  });
});

test("a move that is killed in the middle leaves an empty target, and the same command then succeeds", options, async () => {
  await withSource("killed", async (path, databaseUrl, counts) => {
    const run = start(path, databaseUrl, "--batch-size", "1");
    while (!run.output().includes('"kind":"copy-end","rowCount":200,"table":"acquisition_batches"')) {
      assert.equal(run.child.exitCode, null, run.output().slice(-3000));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    run.child.kill("SIGKILL");
    assert.equal((await run.done).code, null, "killed before it finished");
    for (const table of ["connectors", ...MOVED]) {
      assert.deepEqual((await query(databaseUrl, `SELECT count(*)::int AS n FROM ${table}`)).rows, [{ n: 0 }], table);
    }
    // The killed process left SQLite's side file, which looks like a server at work: refused, with the way out.
    const refused = await start(path, databaseUrl).done;
    assert.equal(refused.code, 1);
    assert.match(refused.output, /SQLite locked .* start the server on the SQLite file once, stop it again/);
    initDb(path);
    closeDb();
    const again = await start(path, databaseUrl).done;
    assert.equal(again.code, 0, again.output.slice(-3000));
    for (const table of MOVED) {
      assert.deepEqual((await query(databaseUrl, `SELECT count(*)::int AS n FROM ${table}`)).rows, [{ n: counts.get(table) }], table);
    }
    initDb(path);
    closeDb();
    await query(databaseUrl, "DELETE FROM records"); // The test lane's own guard would answer first.
    const third = await start(path, databaseUrl).done;
    assert.equal(third.code, 1, "a second move into the same target is refused");
    assert.match(third.output, /not empty/);
  });
});

test("a value that differs in the target ends the move with the table's name and undoes it", options, async () => {
  await withSource("differs", async (path, databaseUrl) => {
    // A row that changes on arrival stands in for any fault between the two databases.
    await query(databaseUrl, `CREATE FUNCTION spoil() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.replay_key = 'replay_7' THEN NEW.payload_sha256 := NEW.payload_sha256 || 'x'; END IF; RETURN NEW; END $$`);
    await query(databaseUrl, "CREATE TRIGGER spoil BEFORE INSERT ON record_rejections FOR EACH ROW EXECUTE FUNCTION spoil()");
    await query(databaseUrl, "ALTER TABLE record_rejections ENABLE ALWAYS TRIGGER spoil");
    const { code, output } = await start(path, databaseUrl).done;
    assert.equal(code, 1);
    assert.match(output, /record_rejections: the two databases differ \(200 rows in SQLite, 200 in PostgreSQL, 1 only in SQLite, 1 only in PostgreSQL\)/);
    assert.match(output, /The move was undone/);
    assert.deepEqual((await query(databaseUrl, "SELECT count(*)::int AS n FROM record_rejections")).rows, [{ n: 0 }]);
  });
});

test("a refused non-empty target gains no tables", options, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-refused-"));
  try {
    const path = join(dir, "source.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE connectors(connector_id TEXT, manifest TEXT)");
    db.close();
    await withTemporaryPostgresDatabase(
      { connectionString: configuredPostgresTestUrl ?? "", databaseName: `pdpp_test_refused_${process.pid}`, templateName: null },
      async (url) => {
        await query(url, "CREATE TABLE connectors(connector_id TEXT PRIMARY KEY, manifest JSONB NOT NULL)");
        await query(url, "INSERT INTO connectors VALUES ('already-here', '{}')");
        const tables = () => query(url, "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename");
        const before = (await tables()).rows;
        const result = await start(path, url).done;
        assert.equal(result.code, 1);
        assert.match(result.output, /not empty/);
        assert.deepEqual((await tables()).rows, before);
      }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing row is checked alongside a different newly moved row", options, async () => {
  await withSource("existing", async (path, url) => {
    await query(url, "INSERT INTO connectors(connector_id, manifest) VALUES ('already-here', '{}')");
    await query(url, `CREATE FUNCTION change_existing() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE connectors SET manifest = '{"changed":true}' WHERE connector_id = 'already-here'; RETURN NEW; END $$`);
    await query(url, "CREATE TRIGGER change_existing AFTER INSERT ON connectors FOR EACH STATEMENT EXECUTE FUNCTION change_existing()");
    await query(url, "ALTER TABLE connectors ENABLE ALWAYS TRIGGER change_existing");
    const refused = await start(path, url, "--allow-non-empty").done;
    assert.equal(refused.code, 1, refused.output.slice(-1200));
    assert.match(refused.output, /connectors.*existing row/);
    assert.deepEqual((await query(url, "SELECT manifest FROM connectors")).rows, [{ manifest: {} }]);
    await query(url, "DROP TRIGGER change_existing ON connectors");
    // Clear the read-only move’s SQLite side files before retrying, as the server would.
    initDb(path);
    closeDb();
    const result = await start(path, url, "--allow-non-empty").done;
    assert.equal(result.code, 0, result.output.slice(-1200));
    assert.deepEqual((await query(url, "SELECT count(*)::int AS n FROM connectors")).rows, [{ n: ROWS + 1 }]);
    assert.deepEqual((await query(url, "SELECT manifest FROM connectors WHERE connector_id = 'already-here'")).rows, [{ manifest: {} }]);
  });
});

test("extracting binary text binds it to the right connection and preserves large numbers", options, async () => {
  await withSource("binary", async (path, url) => {
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE records SET record_json = ? WHERE id = 1").run('{"bytes":"a\\u0000","n":9007199254740993}');
    } finally {
      db.close();
    }
    const result = await start(path, url, "--jsonb-nul-policy", "migrate-to-blobs", "--ledger", `${path}.jsonl`).done;
    assert.equal(result.code, 0, result.output.slice(-1200));
    assert.deepEqual((await query(url, "SELECT record_json->>'n' AS n FROM records WHERE id = 1")).rows, [{ n: String(BIG) }]);
    assert.deepEqual((await query(url, "SELECT connector_instance_id, json_path, record_key FROM blob_bindings")).rows,
      [{ connector_instance_id: "inst_1", json_path: "/bytes", record_key: "key_1" }]);
  });
});
