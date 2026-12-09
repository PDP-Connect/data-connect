// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The before-invite check finds data sources that were removed while their records were kept, and on a server that
 * has only ever had one person gives each back as a recovered fragment. It must not read every record on a large
 * account: it finds them from the connection ids records name (DISTINCT_RECORD_SOURCES in server/people-upgrade.ts),
 * an index probe per id. This proves, from each database's own plan, that every read of `records` in that query is
 * an index search and none is a scan of the table. PostgreSQL is asked with sequential scans priced out, so a plan
 * that still scans `records` has no index to use. It also proves which ids are given back: never one that has a row,
 * one whose connector is not installed, or one its owner deleted.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { DISTINCT_RECORD_SOURCES, removedSourcesFrom } from "../server/people-upgrade.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const SOURCES = ["cin_a", "cin_b", "cin_gone"];

test("SQLite: the removed-source probe searches the records index and never scans records", () => {
	initDb(":memory:");
	try {
		const db = getDb();
		db.pragma("foreign_keys = OFF");
		const insert = db.prepare(
			"INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES ('c', ?, 's', ?, '{}', 't')",
		);
		for (const source of SOURCES) for (let i = 0; i < 20; i++) insert.run(source, `${source}_${i}`);
		db.exec("ANALYZE");
		assert.deepEqual(
			(db.prepare(DISTINCT_RECORD_SOURCES).all() as { id: string }[]).map((row) => row.id),
			SOURCES,
			"control: the probe finds every connection id records name",
		);
		const plan = (db.prepare(`EXPLAIN QUERY PLAN ${DISTINCT_RECORD_SOURCES}`).all() as { detail: string }[]).map((row) => row.detail);
		const onRecords = plan.filter((detail) => /\brecords\b/.test(detail));
		assert.ok(onRecords.length > 0, `the plan reads records: ${plan.join(" | ")}`);
		assert.deepEqual(
			onRecords.filter((detail) => !/^SEARCH records USING (COVERING )?INDEX/.test(detail)),
			[],
			`every read of records is an index search: ${plan.join(" | ")}`,
		);
	} finally {
		closeDb();
	}
});

test("PostgreSQL: the removed-source probe uses the records index and never scans records", {
	skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is unset",
}, async () => {
	assert.ok(POSTGRES_URL);
	await withTemporaryPostgresDatabase(
		{ closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: "people_removed_source_probe" },
		async (databaseUrl) => {
			await initPostgresStorage({ backend: "postgres", databaseUrl });
			for (const source of SOURCES) {
				await postgresQuery(
					`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at)
					 SELECT 'c', $1::text, 's', $1::text || '_' || n, $1::text || '_' || n, '{}'::jsonb, 't' FROM generate_series(1, 20) AS n`,
					[source],
				);
			}
			await postgresQuery("ANALYZE records");
			const ids = (await postgresQuery<{ id: string }>(DISTINCT_RECORD_SOURCES)).rows.map((row) => row.id);
			assert.deepEqual(ids, SOURCES, "control: the probe finds every connection id records name");
			// SET LOCAL holds for this transaction only, on the one connection the EXPLAIN runs on.
			const plan = await withPostgresTransaction(async (client) => {
				await client.query("SET LOCAL enable_seqscan = off");
				const answer = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${DISTINCT_RECORD_SOURCES}`);
				return answer.rows.map((row) => row["QUERY PLAN"]);
			});
			assert.ok(plan.some((line) => /Index (Only )?Scan.* on records/.test(line)), `the plan uses a records index: ${plan.join(" | ")}`);
			assert.deepEqual(plan.filter((line) => /Seq Scan on records/.test(line)), [], `no scan of records: ${plan.join(" | ")}`);
		},
	);
});

test("the check gives back only a removed data source: not one with a row, one whose connector is gone, or one its owner deleted", () => {
	initDb(":memory:");
	try {
		const db = getDb();
		db.pragma("foreign_keys = OFF");
		db.prepare("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('installed', '{}', 't')").run();
		db.prepare(
			`INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at)
			 VALUES ('cin_has_row', 'owner_local', 'installed', 'x', 'active', 'account', 'k', '{}', 't', 't')`,
		).run();
		db.prepare(
			`INSERT INTO connector_instance_tombstones (connector_instance_id, owner_subject_id, connector_id, source_kind, source_binding_key, deleted_at)
			 VALUES ('cin_owner_deleted', 'owner_local', 'installed', 'account', 'gone', 't')`,
		).run();
		const insert = db.prepare(
			"INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted) VALUES (?, ?, 's', ?, '{}', 't', ?)",
		);
		insert.run("installed", "cin_has_row", "a", 0);
		insert.run("installed", "cin_removed", "b", 0);
		insert.run("installed", "cin_removed_all_deleted", "c", 1);
		insert.run("not_installed", "cin_connector_gone", "d", 0);
		insert.run("installed", "cin_owner_deleted", "e", 0);
		const read = (sql: string, params: readonly unknown[] = []) => db.prepare(sql).all(...params) as Record<string, unknown>[];
		assert.deepEqual(removedSourcesFrom(read), [
			{ connectorId: "installed", id: "cin_removed" },
			{ connectorId: "installed", id: "cin_removed_all_deleted" },
		]);
	} finally {
		closeDb();
	}
});
