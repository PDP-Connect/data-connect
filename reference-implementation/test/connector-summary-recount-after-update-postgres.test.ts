// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The recount-after-update mark on PostgreSQL: the publication marks the row,
 * the summary keeps the last count and reports the recount as pending, the
 * overdue check finds it past the threshold, and the repair clears it.
 * The SQLite twin is `connector-summary-recount-after-update.test.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import {
	RECOUNT_OVERDUE_AFTER_MS,
	readOverdueRecounts,
} from "../server/connector-recount-overdue.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	invalidateConnectorSummariesCache,
	listConnectorSummaries,
} from "../server/ref-control.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";
const CONNECTOR_ID = "recount_after_update_pg";
const INSTANCE_ID = "cin_recount_after_update_pg";

function manifest(
	version: string,
	cursorField?: string,
): Record<string, unknown> {
	return {
		capabilities: { public_listing: { tier: "supported" } },
		connector_id: CONNECTOR_ID,
		display_name: "Recount probe",
		protocol_version: "0.1.0",
		streams: [
			{
				coverage_strategy: "full_inventory",
				name: "messages",
				primary_key: ["id"],
				...(cursorField ? { cursor_field: cursorField } : {}),
				schema: {
					properties: {
						at: { format: "date-time", type: "string" },
						id: { type: "string" },
					},
					required: ["id"],
					type: "object",
				},
			},
		],
		version,
	};
}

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
	invalidateConnectorSummariesCache();
	const found = (await listConnectorSummaries()).find(
		(entry) => entry.connector_instance_id === INSTANCE_ID,
	);
	assert.ok(found, "the connection must be listed");
	return found;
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

test("PostgreSQL: an update keeps the last count, marks the recount, and the repair clears it", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await registerConnector(manifest("1.0.0"), {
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
		await addRecords(0, 3);
		await reconcileConnectorSummaryEvidence(null);
		const before = await summary();
		assert.equal(before.total_records, 3);
		assert.equal(before.recount_pending_since, null);

		await registerConnector(manifest("2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		const during = await summary();
		assert.equal(
			during.total_records,
			3,
			"the last count stays until the new one is ready",
		);
		assert.equal(during.total_records_state, "known");
		assert.equal(typeof during.recount_pending_since, "string");

		const markedMs = Date.parse(String(during.recount_pending_since));
		assert.deepEqual(
			await readOverdueRecounts(markedMs + RECOUNT_OVERDUE_AFTER_MS - 1_000),
			[],
		);
		assert.deepEqual(
			(
				await readOverdueRecounts(markedMs + RECOUNT_OVERDUE_AFTER_MS + 1_000)
			).map((entry) => entry.connectorInstanceId),
			[INSTANCE_ID],
		);

		await addRecords(3, 2);
		await reconcileConnectorSummaryEvidence(null);
		const after = await summary();
		assert.equal(
			after.recount_pending_since,
			null,
			"the mark goes away when the new count arrives",
		);
		assert.equal(after.total_records, 5);
		assert.deepEqual(
			await readOverdueRecounts(markedMs + RECOUNT_OVERDUE_AFTER_MS + 120_000),
			[],
		);
	});
});
