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
import { publishConnectorActivation } from "../server/connector-install/activation-authority.ts";
import type { ConnectorInstallRecord } from "../server/connector-install/index.ts";
import {
	createRecountOverdueReporter,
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

function installRecord(connectorManifest: Record<string, unknown>): ConnectorInstallRecord {
	const hex = (digit: string) => `sha256:${digit.repeat(64)}`;
	return {
		activatedAt: "2026-12-03T10:00:00.000Z",
		bindings: {},
		configDigest: hex("0"),
		connectorId: CONNECTOR_ID,
		digest: hex("1"),
		entrypointPath: "/app/entrypoint.js",
		entrypointSha256: hex("2"),
		manifest: connectorManifest,
		manifestPath: "/app/manifest.json",
		manifestSha256: hex("3"),
		provenancePath: "/app/provenance.json",
		provenanceSha256: hex("4"),
		registry: "ghcr.io",
		repository: `ghcr.io/example/connectors/${CONNECTOR_ID}`,
		root: `/var/lib/pdpp/${CONNECTOR_ID}`,
		tier: null,
		version: "2.0.0",
	};
}

// Parity with SQLite: an installer activation stamps the recount time, so a count computed long ago is not overdue at once.
test("PostgreSQL: an installer activation stamps the recount time and a count computed hours ago is not overdue at once", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await registerConnector(manifest("1.0.0"), { backfillRetrievalIndexes: false });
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
		await postgresQuery("UPDATE connector_summary_evidence SET computed_at = $2 WHERE connector_instance_id = $1", [
			INSTANCE_ID,
			"2026-01-01T00:00:00.000Z",
		]);
		const before = Date.now();
		await publishConnectorActivation(installRecord(manifest("2.0.0", "at")));
		const mark = (
			await postgresQuery<{ marked: string | null }>(
				"SELECT recount_marked_at AS marked FROM connector_summary_evidence WHERE connector_instance_id = $1",
				[INSTANCE_ID],
			)
		).rows[0]?.marked;
		assert.ok(mark, "the activation stamps recount_marked_at");
		assert.ok(Date.parse(mark) >= before - 1_000, `the stamp is this activation's time (${mark})`);
		assert.deepEqual(await readOverdueRecounts(Date.now() + 60_000), [], "not overdue at once");
		assert.equal((await readOverdueRecounts(Date.now() + 60_000, RECOUNT_OVERDUE_AFTER_MS, 1)).length, 0);
	});
});

async function seedCounted(): Promise<void> {
	await registerConnector(manifest("1.0.0"), { backfillRetrievalIndexes: false });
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
}

const markOf = async () =>
	(
		await postgresQuery<{ marked: string | null }>(
			"SELECT recount_marked_at AS marked FROM connector_summary_evidence WHERE connector_instance_id = $1",
			[INSTANCE_ID],
		)
	).rows[0]?.marked;

test("PostgreSQL: a republish and a second activation keep the first mark while the recount is pending, and a new one starts after it lands", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await seedCounted();
		const OLD = "2026-01-01T00:00:00.000Z";
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		await postgresQuery("UPDATE connector_summary_evidence SET recount_marked_at = $2 WHERE connector_instance_id = $1", [
			INSTANCE_ID,
			OLD,
		]);
		await registerConnector(manifest("3.0.0"), { backfillRetrievalIndexes: false });
		assert.equal(await markOf(), OLD, "a republish keeps the earliest mark");
		assert.equal((await summary()).recount_pending_since, OLD);
		assert.deepEqual(
			(await readOverdueRecounts(Date.parse(OLD) + RECOUNT_OVERDUE_AFTER_MS + 1_000)).map(
				(entry) => entry.connectorInstanceId,
			),
			[INSTANCE_ID],
			"the overdue clock is not reset",
		);
		await publishConnectorActivation(installRecord(manifest("4.0.0", "at")));
		assert.equal(await markOf(), OLD, "an activation keeps it too");

		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("5.0.0"), { backfillRetrievalIndexes: false });
		assert.ok(Date.parse(String(await markOf())) > Date.parse(OLD), "after the recount landed, a new mark");
	});
});

test("PostgreSQL: a pending recount with no mark and no computed time, and a connection with no evidence row, still go overdue", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await seedCounted();
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		await postgresQuery(
			"UPDATE connector_summary_evidence SET recount_marked_at = NULL, computed_at = NULL WHERE connector_instance_id = $1",
			[INSTANCE_ID],
		);
		const basis = (
			await postgresQuery<{ updated_at: string }>(
				"SELECT updated_at FROM connector_instances WHERE connector_instance_id = $1",
				[INSTANCE_ID],
			)
		).rows[0]?.updated_at;
		assert.ok(basis);
		assert.equal((await summary()).recount_pending_since, basis, "the line shows, aged from the connection's own time");
		assert.deepEqual(
			(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000)).map((entry) => [
				entry.connectorInstanceId,
				entry.markedAt,
			]),
			[[INSTANCE_ID, basis]],
		);

		await postgresQuery("DELETE FROM connector_summary_evidence WHERE connector_instance_id = $1", [INSTANCE_ID]);
		assert.deepEqual(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS - 1_000), [], "not yet");
		assert.deepEqual(
			(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000)).map((entry) => entry.connectorInstanceId),
			[INSTANCE_ID],
			"no row at all is a fault after the threshold",
		);
		await reconcileConnectorSummaryEvidence(null);
		assert.deepEqual(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000), []);
	});
});

test("PostgreSQL: the overdue read continues after a given row, and the reporter walks a population larger than a page", {
	skip: POSTGRES_SKIP,
}, async () => {
	await withPostgres(async () => {
		await seedCounted();
		const ids = [INSTANCE_ID, "cin_cap_pg_b", "cin_cap_pg_c"];
		const now = new Date().toISOString();
		for (const extra of ids.slice(1)) {
			await postgresQuery(
				`INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
         ) VALUES ($1, 'owner_local', $2, $1, 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
				[extra, CONNECTOR_ID, now],
			);
		}
		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		for (const [index, id] of ids.entries()) {
			await postgresQuery("UPDATE connector_summary_evidence SET recount_marked_at = $2 WHERE connector_instance_id = $1", [
				id,
				`2026-12-03T09:00:0${index}.000Z`,
			]);
		}
		const at = Date.parse("2026-12-03T12:00:00.000Z");
		const first = await readOverdueRecounts(at, RECOUNT_OVERDUE_AFTER_MS, 2);
		assert.deepEqual(first.map((entry) => entry.connectorInstanceId), ids.slice(0, 2));
		const rest = await readOverdueRecounts(at, RECOUNT_OVERDUE_AFTER_MS, 2, first[1]);
		assert.deepEqual(rest.map((entry) => entry.connectorInstanceId), ids.slice(2));

		const reported: string[] = [];
		const reporter = createRecountOverdueReporter({ limit: 2, report: (entry) => void reported.push(entry.connectorInstanceId) });
		for (let tick = 0; tick < 5; tick++) {
			await reporter.run(at + tick * 60_000);
		}
		assert.deepEqual(reported, ids, "every row is reported once");
	});
});
