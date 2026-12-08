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
import { markConnectorSummaryEvidenceDirty } from "../server/connector-summary-read-model.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
	invalidateConnectorSummariesCache,
	listConnectorSummaries,
} from "../server/ref-control.ts";

const CONNECTOR_ID = "recount_after_update";
const INSTANCE_ID = "cin_recount_after_update";
const OWNER = "owner_local";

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

async function seedCountedConnection(records: number): Promise<void> {
	await registerConnector(manifest("1.0.0"), {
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
	addRecords(0, records);
	await reconcileConnectorSummaryEvidence(null);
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
	invalidateConnectorSummariesCache();
	const found = (await listConnectorSummaries()).find(
		(entry) => entry.connector_instance_id === INSTANCE_ID,
	);
	assert.ok(found, "the connection must be listed");
	return found;
}


test("an update keeps the last count and serves it as stale until the recount", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		const before = await summary();
		assert.equal(before.total_records, 3);
		assert.equal(before.total_records_state, "known");

		await registerConnector(manifest("2.0.0", "at"), {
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
		await registerConnector(manifest("2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		addRecords(3, 2);
		assert.equal(
			(await summary()).total_records,
			3,
			"records written meanwhile are not counted until the recount",
		);

		await reconcileConnectorSummaryEvidence(null);

		const after = await summary();
		assert.equal(after.total_records, 5, "the number follows the new count");
		assert.equal(after.total_records_state, "known");
	}));

async function connectWithFirstCountFailing(): Promise<void> {
	await registerConnector(manifest("1.0.0"), {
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
		.run(INSTANCE_ID, OWNER, CONNECTOR_ID, "Recount probe", INSTANCE_ID, now, now);
	// The records table is unreadable for the first count, so the count fails before any count succeeded.
	getDb().exec("ALTER TABLE records RENAME TO records_unreadable");
	try {
		await reconcileConnectorSummaryEvidence(null);
	} catch {
		// A failed first count is the state under test; the failure is recorded on the evidence row.
	}
	getDb().exec("ALTER TABLE records_unreadable RENAME TO records");
}

test("a source whose first count failed is never counted, not a stale zero", () =>
	withTempDb(async () => {
		await connectWithFirstCountFailing();
		const stored = getDb()
			.prepare(
				"SELECT computed_at, total_records FROM connector_summary_evidence WHERE connector_instance_id = ?",
			)
			.get<{ computed_at: string | null; total_records: number }>(INSTANCE_ID);
		assert.ok(stored, "the failed first count leaves an evidence row");
		assert.equal(stored.computed_at, null, "no count ever succeeded");
		assert.equal(stored.total_records, 0, "the column default is a zero that was never measured");

		const read = await summary();
		assert.notEqual(
			read.total_records_state,
			"stale",
			"a zero that was never measured is not a count waiting for its recount",
		);
		assert.equal(read.total_records_state, "unobserved");
	}));

test("a measured zero that is then marked for a recount stays a stale zero", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		// Every record is removed and the count is taken again: a zero that was measured.
		getDb().prepare("DELETE FROM records WHERE connector_instance_id = ?").run(INSTANCE_ID);
		await markConnectorSummaryEvidenceDirty({ connectorInstanceId: INSTANCE_ID, reason: "records removed" });
		await reconcileConnectorSummaryEvidence(null);
		const measured = await summary();
		assert.equal(measured.total_records, 0);
		assert.equal(measured.total_records_state, "known_zero");

		await registerConnector(manifest("2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});

		const during = await summary();
		assert.equal(during.total_records, 0);
		assert.equal(during.total_records_state, "stale");
	}));
