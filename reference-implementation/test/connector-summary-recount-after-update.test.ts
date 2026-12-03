// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a source's counts do while they are recounted after a connector update.
 *
 * A manifest publication marks the connection's summary evidence for a recount
 * (`persistManifestAndAdvanceGenerations`). The sweep recounts it a few ticks
 * later. Until then the server must keep serving the last count (never blank it)
 * and say that a recount is pending, so the source page can show one line under
 * the number. The pending fact is the evidence row's manifest generation being
 * behind the connection's, so it ends when the repair writes the row, and a
 * pending recount that outlives the threshold is reported once as a fault.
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
import { runConnectorMaintenanceSweep } from "../server/connector-maintenance-sweep.ts";
import {
	createRecountOverdueReporter,
	RECOUNT_OVERDUE_AFTER_MS,
	readOverdueRecounts,
} from "../server/connector-recount-overdue.ts";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { runBoundedSummaryEvidenceSweep } from "../server/connector-summary-read-model.ts";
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

test("an update keeps the last count and marks the recount as pending", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		const before = await summary();
		assert.equal(before.total_records, 3);
		assert.equal(before.total_records_state, "known");
		assert.equal(
			before.recount_pending_since,
			null,
			"no recount is pending before an update",
		);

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
		assert.deepEqual(
			during.stream_records?.map((entry) => [
				entry.stream,
				entry.record_count,
				entry.count_state,
			]),
			[["messages", 3, "known"]],
		);
		assert.equal(
			typeof during.recount_pending_since,
			"string",
			"the recount is marked",
		);
		const stored = getDb()
			.prepare(
				"SELECT recount_marked_at FROM connector_summary_evidence WHERE connector_instance_id = ?",
			)
			.get<{ recount_marked_at: string }>(INSTANCE_ID);
		assert.equal(
			during.recount_pending_since,
			stored?.recount_marked_at,
			"the page reads the time the mark recorded",
		);
	}));

test("the recount clears the mark and the number changes when it changed", () =>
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
		assert.equal(
			after.recount_pending_since,
			null,
			"the mark goes away when the new count arrives",
		);
		assert.equal(after.total_records, 5, "the number follows the new count");
		assert.equal(after.total_records_state, "known");
	}));

test("a source that was never counted has no pending recount and no count", () =>
	withTempDb(async () => {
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
		await registerConnector(manifest("2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});

		const entry = await summary();
		assert.equal(entry.recount_pending_since, null);
		assert.equal(entry.total_records_state, "unobserved");
	}));

test("a manifest publication that changes nothing marks nothing", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await registerConnector(manifest("1.0.0"), {
			backfillRetrievalIndexes: false,
		});
		assert.equal((await summary()).recount_pending_since, null);
	}));

test("a recount still pending past the threshold is reported once as a fault", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await registerConnector(manifest("2.0.0", "at"), {
			backfillRetrievalIndexes: false,
		});
		const marked = String((await summary()).recount_pending_since);
		const markedMs = Date.parse(marked);

		assert.deepEqual(
			await readOverdueRecounts(markedMs + RECOUNT_OVERDUE_AFTER_MS - 1_000),
			[],
			"not overdue yet",
		);
		const overdue = await readOverdueRecounts(
			markedMs + RECOUNT_OVERDUE_AFTER_MS + 1_000,
		);
		assert.deepEqual(
			overdue.map((entry) => [
				entry.connectorId,
				entry.connectorInstanceId,
				entry.markedAt,
			]),
			[[CONNECTOR_ID, INSTANCE_ID, marked]],
		);

		const reported: string[] = [];
		const reporter = createRecountOverdueReporter({
			report: (entry) => reported.push(entry.connectorInstanceId),
		});
		await reporter.run(markedMs + RECOUNT_OVERDUE_AFTER_MS - 1_000);
		assert.deepEqual(reported, [], "nothing is logged before the threshold");
		await reporter.run(markedMs + RECOUNT_OVERDUE_AFTER_MS + 1_000);
		await reporter.run(markedMs + RECOUNT_OVERDUE_AFTER_MS + 61_000);
		assert.deepEqual(
			reported,
			[INSTANCE_ID],
			"a recount that stays pending is logged once, not every tick",
		);

		await reconcileConnectorSummaryEvidence(null);
		assert.deepEqual(
			await readOverdueRecounts(markedMs + RECOUNT_OVERDUE_AFTER_MS + 120_000),
			[],
			"a finished recount is not a fault",
		);
	}));

test("the maintenance sweep runs the overdue check each tick and reports its failure as a phase error", () =>
	withTempDb(async () => {
		const ticks: number[] = [];
		const phaseErrors: string[] = [];
		const nowIso = () => "2026-12-03T10:00:00.000Z";
		await runConnectorMaintenanceSweep({
			nowIso,
			onPhaseError: (phase) => void phaseErrors.push(String(phase)),
			recountOverdue: { run: async (nowMs) => void ticks.push(nowMs) },
			runEvidenceSweep: async () => ({}),
		});
		assert.deepEqual(ticks, [Date.parse(nowIso())]);
		assert.equal(phaseErrors.length, 0);

		await runConnectorMaintenanceSweep({
			nowIso,
			onPhaseError: (phase) => void phaseErrors.push(String(phase)),
			recountOverdue: {
				run: async () => {
					throw new Error("read failed");
				},
			},
			runEvidenceSweep: async () => ({}),
		});
		assert.deepEqual(phaseErrors, ["recount_overdue"]);
	}));

test("an update that changes no field the derived repairs read still ends its recount: the evidence sweep clears it, not the repairs", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		// A version bump with identical streams: the install queues no column repair or index backfill for it
		// (those queues are separate), but the publication still marks the counts for a recount.
		await registerConnector(
			{ ...manifest("1.0.0"), version: "1.0.1" },
			{ backfillRetrievalIndexes: false, queueDerivedRepair: true },
		);
		const during = await summary();
		assert.equal(
			typeof during.recount_pending_since,
			"string",
			"the counts are marked",
		);
		assert.equal(during.total_records, 3, "the last count stays");

		// Only the maintenance sweep's evidence round runs: no record-column repair round, no index reconcile.
		addRecords(3, 1);
		await runBoundedSummaryEvidenceSweep({
			maxDurationMs: 60_000,
			pageSize: 25,
		});

		const after = await summary();
		assert.equal(
			after.recount_pending_since,
			null,
			"the sweep's recount ends it, so the line cannot wait for the fault",
		);
		assert.equal(after.total_records, 4);

		// The 30-minute check, run well past the threshold, finds nothing and logs nothing.
		const logged: string[] = [];
		const reporter = createRecountOverdueReporter({
			report: (entry) => logged.push(entry.connectorInstanceId),
		});
		await reporter.run(Date.now() + 2 * RECOUNT_OVERDUE_AFTER_MS);
		assert.deepEqual(
			logged,
			[],
			"no overdue error is logged once the sweep has recounted",
		);
	}));
