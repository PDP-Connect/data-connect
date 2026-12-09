// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The recount after an update on PostgreSQL: the publication marks the row, the
 * summary keeps the last count and serves it as `stale`, and the repair ends it.
 * The SQLite twin is `connector-summary-recount-after-update.test.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { deleteRecord, ingestRecord } from "../server/records.ts";
import { systemScope } from "../server/person-scope.ts";
import { getConnectorSummaryForRoute, invalidateConnectorSummariesCache } from "../server/ref-control.ts";
import { readRecountSummary, recountManifest, recordEmptyFullInventorySync } from "./helpers/recount-summary.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";
const CONNECTOR_ID = "recount_after_update_pg";
const INSTANCE_ID = "cin_recount_after_update_pg";

async function withPostgres(body: () => Promise<void>): Promise<void> {
	assert.ok(POSTGRES_URL);
	await withTemporaryPostgresDatabase(
		{
			closeConnections: closePostgresStorage,
			connectionString: POSTGRES_URL,
			databaseName: `pdpp_test_recount_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`,
			templateName: null,
		},
		async (databaseUrl) => {
			initDb(":memory:");
			try {
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				await body();
			} finally {
				invalidateConnectorSummariesCache();
				await closePostgresStorage();
				closeDb();
			}
		},
	);
}

async function summary() {
	return readRecountSummary(INSTANCE_ID);
}

async function failRecount(): Promise<void> {
	await postgresQuery("ALTER TABLE records RENAME TO records_unreadable");
	try {
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).failed, 1);
	} finally {
		await postgresQuery("ALTER TABLE records_unreadable RENAME TO records");
	}
}

async function addRecords(from: number, count: number): Promise<void> {
	const now = new Date().toISOString();
	await postgresQuery(
		`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json,
                         emitted_at, semantic_time, version, deleted, primary_key_text)
     SELECT $1, $2, 'messages', format('m-%s', n), jsonb_build_object('id', format('m-%s', n)),
            $3, $3, 1, FALSE, format('m-%s', n)
       FROM generate_series($4::int, $5::int) AS series(n)`,
		[CONNECTOR_ID, INSTANCE_ID, now, from, from + count - 1],
	);
}

async function seedConnection(): Promise<void> {
	await registerConnector(recountManifest(CONNECTOR_ID, "1.0.0"), {
		backfillRetrievalIndexes: false,
	});
	const now = new Date().toISOString();
	await postgresQuery(
		`INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, 'owner_local', $2, 'Recount probe', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
		[INSTANCE_ID, CONNECTOR_ID, now],
	);
}

test("PostgreSQL: an update keeps the last count as stale, and the repair ends it", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await seedConnection();
		await addRecords(0, 3);
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		const before = await summary();
		assert.equal(before.total_records, 3);
		assert.equal(before.total_records_state, "known");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		const during = await summary();
		assert.equal(
			during.total_records,
			3,
			"the last count stays until the new one is ready",
		);
		assert.equal(during.total_records_state, "stale");

		await addRecords(3, 2);
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		const after = await summary();
		assert.equal(after.total_records, 5);
		assert.equal(after.total_records_state, "known");
	});
});

test("PostgreSQL: a source whose first count failed is never counted", {
	skip: POSTGRES_SKIP,
}, () =>
	withPostgres(async () => {
		await seedConnection();
		await failRecount();
		const stored = await postgresQuery(
			"SELECT record_snapshot_state FROM connector_summary_evidence WHERE connector_instance_id = $1",
			[INSTANCE_ID],
		);
		assert.equal(stored.rows[0]?.record_snapshot_state, "failed");
		assert.equal((await summary()).total_records_state, "unobserved");
	}));

test("PostgreSQL: an update keeps a successfully scanned but unobserved count unobserved", {
	skip: POSTGRES_SKIP,
}, () =>
	withPostgres(async () => {
		await seedConnection();
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).repaired, 1);
		assert.equal((await summary()).total_records_state, "unobserved");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		assert.equal((await summary()).total_records_state, "unobserved");
	}));

test("PostgreSQL: a measured zero that is then marked for a recount stays a stale zero", {
	skip: POSTGRES_SKIP,
}, () =>
	withPostgres(async () => {
		await seedConnection();
		const target = { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID };
		await ingestRecord(target, {
			data: { id: "m-1" },
			emitted_at: new Date().toISOString(),
			key: "m-1",
			stream: "messages",
		});
		await deleteRecord(target, "messages", "m-1");
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		const measured = await summary();
		assert.equal(measured.total_records, 0);
		assert.equal(measured.total_records_state, "known_zero");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		const pending = await summary();
		assert.equal(pending.total_records, 0);
		assert.equal(pending.total_records_state, "stale");
	}));

test("PostgreSQL: a manifest-proven zero stays visible on both profiles during a recount", { skip: POSTGRES_SKIP }, () =>
	withPostgres(async () => {
		await seedConnection();
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).repaired, 1);
		await recordEmptyFullInventorySync(INSTANCE_ID, CONNECTOR_ID);
		const measured = await getConnectorSummaryForRoute(INSTANCE_ID);
		assert.equal(measured?.total_records, 0);
		assert.equal(measured?.total_records_state, "known_zero");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });
		const pending = await summary();
		assert.equal(pending.total_records, 0);
		assert.equal(pending.total_records_state, "stale");
	}));

test("PostgreSQL: a failed recount keeps the last measured count on both profiles", { skip: POSTGRES_SKIP }, () =>
	withPostgres(async () => {
		await seedConnection();
		await addRecords(0, 3);
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });

		await failRecount();
		const failed = await summary();
		assert.equal(failed.total_records, 3);
		assert.equal(failed.total_records_state, "stale");
	}));

test("PostgreSQL: a failed recount adds no count to a never-measured source on either profile", { skip: POSTGRES_SKIP }, () =>
	withPostgres(async () => {
		await seedConnection();
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });

		await failRecount();
		const failed = await summary();
		assert.equal(failed.total_records, 0);
		assert.equal(failed.total_records_state, "unobserved");
	}));
