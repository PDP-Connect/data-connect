// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a source's counts do while they are recounted after a connector update.
 *
 * A manifest publication marks the connection's summary evidence for a recount
 * (`persistManifestAndAdvanceGenerations`). The sweep recounts it a few ticks
 * later. Until then the server keeps serving the last count and words it as
 * `stale`, so every page can say it is being recounted. The state ends when the
 * repair writes the row.
 *
 * Real SQLite, the real publication entry point (`registerConnector`) and the
 * real repair (`reconcileConnectorSummaryEvidence`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { deleteRecord, ingestRecord } from "../server/records.ts";
import { systemScope } from "../server/person-scope.ts";
import { getConnectorSummaryForRoute, invalidateConnectorSummariesCache } from "../server/ref-control.ts";
import { recountRenderCounts } from "./fixtures/recount-render-counts.ts";
import { readRecountSummary, recountManifest, recordEmptyFullInventorySync } from "./helpers/recount-summary.ts";

const CONNECTOR_ID = "recount_after_update";
const INSTANCE_ID = "cin_recount_after_update";
const OWNER = "owner_local";

async function withTempDb(fn: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-recount-after-update-"));
	invalidateConnectorSummariesCache();
	initDb(join(dir, "pdpp.sqlite"));
	try {
		await fn();
	} finally {
		invalidateConnectorSummariesCache();
		closeDb();
		rmSync(dir, { force: true, recursive: true });
	}
}

async function seedConnection(): Promise<void> {
	await registerConnector(recountManifest(CONNECTOR_ID, "1.0.0"), {
		backfillRetrievalIndexes: false,
	});
	const now = new Date().toISOString();
	getDb()
		.prepare(
			`INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, ?, 'active', 'account', ?, '{}', ?, ?, NULL)`,
		)
		.run(
			INSTANCE_ID,
			OWNER,
			CONNECTOR_ID,
			"Recount probe",
			INSTANCE_ID,
			now,
			now,
		);
}

async function seedCountedConnection(records: number): Promise<void> {
	await seedConnection();
	addRecords(0, records);
	await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
}

function addRecords(from: number, count: number): void {
	const insert = getDb().prepare(
		`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted)
     VALUES (?, ?, 'messages', ?, ?, ?, 1, 0)`,
	);
	for (let index = from; index < from + count; index++) {
		const key = `m-${String(index).padStart(4, "0")}`;
		insert.run(
			CONNECTOR_ID,
			INSTANCE_ID,
			key,
			JSON.stringify({ id: key }),
			new Date().toISOString(),
		);
	}
}

async function summary() {
	return readRecountSummary(INSTANCE_ID);
}

async function failRecount(): Promise<void> {
	getDb().exec("ALTER TABLE records RENAME TO records_unreadable");
	try {
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).failed, 1);
	} finally {
		getDb().exec("ALTER TABLE records_unreadable RENAME TO records");
	}
}

test("an update keeps the last count and serves it as stale until the recount", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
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
		assert.equal(
			during.total_records_state,
			"stale",
			"the kept count is marked as waiting for its recount",
		);
		assert.deepEqual(
			during.stream_records?.map((entry) => [
				entry.stream,
				entry.record_count,
				entry.count_state,
			]),
			[["messages", 3, "stale"]],
		);
	}));

test("the recount ends the stale state and the number changes when it changed", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		addRecords(3, 2);
		assert.equal(
			(await summary()).total_records,
			3,
			"records written meanwhile are not counted until the recount",
		);

		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);

		const after = await summary();
		assert.equal(after.total_records, 5, "the number follows the new count");
		assert.equal(after.total_records_state, "known");
	}));

test("a source whose first count failed is never counted, not a stale zero", () =>
	withTempDb(async () => {
		await seedConnection();
		// The records table is unreadable for the first count.
		await failRecount();
		const stored = getDb()
			.prepare("SELECT record_snapshot_state FROM connector_summary_evidence WHERE connector_instance_id = ?")
			.get<{ record_snapshot_state: string }>(INSTANCE_ID);
		assert.equal(stored?.record_snapshot_state, "failed");
		assert.equal((await summary()).total_records_state, "unobserved");
	}));

test("an update keeps a successfully scanned but unobserved count unobserved", () =>
	withTempDb(async () => {
		await seedConnection();
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).repaired, 1);
		assert.equal((await summary()).total_records_state, "unobserved");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		const { total_records, total_records_state } = await summary();
		assert.deepEqual({ total_records, total_records_state }, recountRenderCounts.unobserved);
	}));

test("a measured zero that is then marked for a recount stays a stale zero", () =>
	withTempDb(async () => {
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

		const during = await summary();
		assert.equal(during.total_records, 0);
		assert.equal(during.total_records_state, "stale");
	}));

test("a manifest-proven zero stays visible on both profiles during a recount", () =>
	withTempDb(async () => {
		await seedConnection();
		assert.equal((await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null)).repaired, 1);
		await recordEmptyFullInventorySync(INSTANCE_ID, CONNECTOR_ID);
		const measured = await getConnectorSummaryForRoute(INSTANCE_ID);
		assert.equal(measured?.total_records, 0);
		assert.equal(measured?.total_records_state, "known_zero");

		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });
		const { total_records, total_records_state } = await summary();
		assert.deepEqual({ total_records, total_records_state }, recountRenderCounts.measuredZero);
	}));

test("a failed recount keeps the last measured count on both profiles", () =>
	withTempDb(async () => {
		await seedConnection();
		addRecords(0, 3);
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });

		await failRecount();
		const failed = await summary();
		assert.equal(failed.total_records, 3);
		assert.equal(failed.total_records_state, "stale");
	}));

test("a failed recount adds no count to a never-measured source on either profile", () =>
	withTempDb(async () => {
		await seedConnection();
		await reconcileConnectorSummaryEvidence(systemScope("reconcile connector summary evidence in recount test"), null);
		await registerConnector(recountManifest(CONNECTOR_ID, "2.0.0", "at"), { backfillRetrievalIndexes: false });

		await failRecount();
		const failed = await summary();
		assert.equal(failed.total_records, 0);
		assert.equal(failed.total_records_state, "unobserved");
	}));
