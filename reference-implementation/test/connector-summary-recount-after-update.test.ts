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
import { publishConnectorActivation } from "../server/connector-install/activation-authority.ts";
import type { ConnectorInstallRecord } from "../server/connector-install/index.ts";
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
		// `skipDerivedRepair` keeps the in-process legacy cursor backfill out of it; whether this version-only update queues
		// column repair is #1045's skip, not this PR's, so the test does not assert the queues. It proves the mark ends by
		// the evidence round alone (below).
		await registerConnector(
			{ ...manifest("1.0.0"), version: "1.0.1" },
			{ backfillRetrievalIndexes: false, queueDerivedRepair: true, skipDerivedRepair: true },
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

const OLD_COMPUTED_AT = "2026-01-01T00:00:00.000Z";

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

test("an installer activation on SQLite stamps the recount time, so a count computed hours ago is not overdue at once", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		getDb()
			.prepare("UPDATE connector_summary_evidence SET computed_at = ? WHERE connector_instance_id = ?")
			.run(OLD_COMPUTED_AT, INSTANCE_ID);
		const before = Date.now();
		await publishConnectorActivation(installRecord(manifest("2.0.0", "at")));
		const mark = getDb()
			.prepare("SELECT recount_marked_at AS marked FROM connector_summary_evidence WHERE connector_instance_id = ?")
			.get<{ marked: string | null }>(INSTANCE_ID)?.marked;
		assert.ok(mark, "the activation stamps recount_marked_at in the statement that marks the row stale");
		assert.ok(Date.parse(mark) >= before - 1_000, `the stamp is this activation's time, not an older mark (${mark})`);
		assert.deepEqual(
			await readOverdueRecounts(Date.now() + 60_000),
			[],
			"a just-activated source is not overdue; its age counts from the activation, not from the old count",
		);
	}));

test("a second activation keeps the first mark while the recount is still pending, and a new one starts after it lands", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await publishConnectorActivation(installRecord(manifest("2.0.0", "at")));
		getDb()
			.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
			.run(OLD_COMPUTED_AT, INSTANCE_ID);
		await publishConnectorActivation(installRecord(manifest("3.0.0")));
		const markOf = () =>
			getDb()
				.prepare("SELECT recount_marked_at AS marked FROM connector_summary_evidence WHERE connector_instance_id = ?")
				.get<{ marked: string }>(INSTANCE_ID)?.marked;
		assert.equal(markOf(), OLD_COMPUTED_AT, "a recount still pending keeps its earliest mark, so its age keeps growing");

		await reconcileConnectorSummaryEvidence(null);
		await publishConnectorActivation(installRecord(manifest("4.0.0", "at")));
		assert.ok(
			Date.parse(String(markOf())) > Date.parse(OLD_COMPUTED_AT),
			"once the recount landed, the next update is a new recount with a new mark"
		);
	}));

test("a publication keeps the first mark while the recount is pending, so a connector that republishes still goes overdue", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		getDb()
			.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
			.run(OLD_COMPUTED_AT, INSTANCE_ID);
		await registerConnector(manifest("3.0.0"), { backfillRetrievalIndexes: false });
		assert.equal((await summary()).recount_pending_since, OLD_COMPUTED_AT, "the page shows the first mark");
		assert.deepEqual(
			(await readOverdueRecounts(Date.parse(OLD_COMPUTED_AT) + RECOUNT_OVERDUE_AFTER_MS + 1_000)).map(
				(entry) => entry.connectorInstanceId
			),
			[INSTANCE_ID],
			"a republish every few minutes does not reset the overdue clock"
		);

		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("4.0.0", "at"), { backfillRetrievalIndexes: false });
		assert.notEqual((await summary()).recount_pending_since, OLD_COMPUTED_AT, "a recount after the landed one is marked afresh");
	}));

test("a pending recount whose row has no mark and no computed time still shows and still goes overdue", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		getDb()
			.prepare(
				"UPDATE connector_summary_evidence SET recount_marked_at = NULL, computed_at = NULL WHERE connector_instance_id = ?"
			)
			.run(INSTANCE_ID);
		const basis = getDb()
			.prepare("SELECT updated_at FROM connector_instances WHERE connector_instance_id = ?")
			.get<{ updated_at: string }>(INSTANCE_ID)?.updated_at;
		assert.ok(basis);
		assert.equal((await summary()).recount_pending_since, basis, "the line shows, aged from the connection's own time");
		const overdue = await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000);
		assert.deepEqual(
			overdue.map((entry) => [entry.connectorInstanceId, entry.markedAt]),
			[[INSTANCE_ID, basis]]
		);
	}));

test("a connection with no evidence row at all goes overdue, aged from the connection's own time", () =>
	withTempDb(async () => {
		await seedCountedConnection(3);
		getDb().prepare("DELETE FROM connector_summary_evidence WHERE connector_instance_id = ?").run(INSTANCE_ID);
		const basis = getDb()
			.prepare("SELECT updated_at FROM connector_instances WHERE connector_instance_id = ?")
			.get<{ updated_at: string }>(INSTANCE_ID)?.updated_at;
		assert.ok(basis);
		assert.deepEqual(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS - 1_000), [], "not yet");
		assert.deepEqual(
			(await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000)).map((entry) => [
				entry.connectorInstanceId,
				entry.markedAt,
			]),
			[[INSTANCE_ID, basis]]
		);
		await reconcileConnectorSummaryEvidence(null);
		assert.deepEqual(
			await readOverdueRecounts(Date.parse(basis) + RECOUNT_OVERDUE_AFTER_MS + 1_000),
			[],
			"the sweep wrote the row: no longer a fault"
		);
	}));

function addInstance(instanceId: string): void {
	const now = new Date().toISOString();
	getDb()
		.prepare(
			`INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, ?, 'active', 'account', ?, '{}', ?, ?, NULL)`,
		)
		.run(instanceId, OWNER, CONNECTOR_ID, instanceId, instanceId, now, now);
}

test("the overdue read returns at most the limit, oldest first", () =>
	withTempDb(async () => {
		await seedCountedConnection(1);
		for (const extra of ["cin_recount_extra_a", "cin_recount_extra_b"]) {
			addInstance(extra);
		}
		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		const marks: Array<[string, string]> = [
			[INSTANCE_ID, "2026-12-03T09:00:03.000Z"],
			["cin_recount_extra_a", "2026-12-03T09:00:01.000Z"],
			["cin_recount_extra_b", "2026-12-03T09:00:02.000Z"],
		];
		for (const [id, at] of marks) {
			getDb()
				.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
				.run(at, id);
		}
		const now = Date.parse("2026-12-03T12:00:00.000Z");
		const all = await readOverdueRecounts(now);
		assert.equal(all.length, 3, "all three are overdue");
		const capped = await readOverdueRecounts(now, RECOUNT_OVERDUE_AFTER_MS, 2);
		assert.deepEqual(
			capped.map((entry) => entry.connectorInstanceId),
			["cin_recount_extra_a", "cin_recount_extra_b"],
			"the oldest two, no more",
		);
	}));

test("a synchronous throw from the overdue check does not skip the other sweep phases", () =>
	withTempDb(async () => {
		const phaseErrors: string[] = [];
		await runConnectorMaintenanceSweep({
			nowIso: () => "2026-12-03T10:00:00.000Z",
			onPhaseError: (phase) => void phaseErrors.push(String(phase)),
			recountOverdue: {
				run: () => {
					throw new Error("thrown before any promise");
				},
			},
			runEvidenceSweep: async () => ({}),
		});
		assert.deepEqual(phaseErrors, ["recount_overdue"], "reported as its own phase, and the sweep still completed");
	}));

test("an overdue recount whose report throws is reported again on the next walk, and the failure is handed on", () =>
	withTempDb(async () => {
		const at = Date.parse("2026-12-03T12:00:00.000Z");
		const entry = { connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE_ID, markedAt: "2026-12-03T09:00:00.000Z" };
		let calls = 0;
		const reported: string[] = [];
		const failures: string[] = [];
		const reporter = createRecountOverdueReporter({
			onReportError: (failed) => void failures.push(failed.connectorInstanceId),
			read: async () => [entry],
			report: (overdue) => {
				calls += 1;
				if (calls === 1) {
					throw new Error("log sink failed");
				}
				reported.push(overdue.connectorInstanceId);
			},
		});
		await reporter.run(at);
		assert.deepEqual(failures, [INSTANCE_ID], "the failure is handed to the caller, not thrown through the sweep");
		await reporter.run(at + 60_000);
		await reporter.run(at + 120_000);
		assert.deepEqual(reported, [INSTANCE_ID], "the failed report is retried once, then not repeated");
	}));

test("a sink that always fails for one row cannot stall the rows behind it, on the first page or a later one", () =>
	withTempDb(async () => {
		const ids = ["a", "b", "c", "d", "e"];
		const rows = ids.map((id, index) => ({
			connectorId: CONNECTOR_ID,
			connectorInstanceId: id,
			markedAt: `2026-12-03T09:00:0${index}.000Z`,
		}));
		// A fake read that pages the fixed list the way the real one does: after the given row, at most `limit`.
		const read = async (_now: number, limit: number, after: { connectorInstanceId: string } | null) => {
			const start = after ? ids.indexOf(after.connectorInstanceId) + 1 : 0;
			return rows.slice(start, start + limit);
		};
		for (const failing of ["a", "c"]) {
			const reported: string[] = [];
			const failures: string[] = [];
			const reporter = createRecountOverdueReporter({
				limit: 2,
				onReportError: (entry) => void failures.push(entry.connectorInstanceId),
				read,
				report: (entry) => {
					if (entry.connectorInstanceId === failing) {
						throw new Error("sink refuses this row");
					}
					reported.push(entry.connectorInstanceId);
				},
			});
			for (let tick = 0; tick < 3; tick++) {
				await reporter.run(tick * 60_000);
			}
			assert.deepEqual(
				reported,
				ids.filter((id) => id !== failing),
				`every other row is reported although ${failing} keeps failing`
			);
			assert.deepEqual(failures, [failing], "its failure was handed on once in the first walk");
		}
	}));

test("an early synchronous throw in one sweep phase still lets every later phase start", () =>
	withTempDb(async () => {
		const started: string[] = [];
		const phaseErrors: string[] = [];
		await runConnectorMaintenanceSweep({
			deviceSilenceStage: {
				run: () => {
					started.push("device_silence");
					throw new Error("thrown before any promise");
				},
			} as never,
			nowIso: () => "2026-12-03T10:00:00.000Z",
			onPhaseError: (phase) => void phaseErrors.push(String(phase)),
			recountOverdue: {
				run: async () => {
					started.push("recount_overdue");
				},
			},
			runEvidenceSweep: () => {
				started.push("evidence");
				throw new Error("thrown before any promise");
			},
			runHistoryBackfillStage: {
				run: async () => {
					started.push("run_history_backfill");
					return {} as never;
				},
			} as never,
		});
		assert.deepEqual(
			[...phaseErrors].sort(),
			["device_silence", "evidence"],
			"each synchronous throw is its own phase error"
		);
		for (const phase of ["device_silence", "evidence", "run_history_backfill", "recount_overdue"]) {
			assert.ok(started.includes(phase), `${phase} was started`);
		}
	}));

test("an unchanging population over the cap is reported in full, a page a tick, each once", () =>
	withTempDb(async () => {
		await seedCountedConnection(1);
		const ids = [INSTANCE_ID, "cin_cap_b", "cin_cap_c", "cin_cap_d", "cin_cap_e"];
		for (const extra of ids.slice(1)) {
			addInstance(extra);
		}
		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		ids.forEach((id, index) => {
			getDb()
				.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
				.run(`2026-12-03T09:00:0${index}.000Z`, id);
		});
		const now = Date.parse("2026-12-03T12:00:00.000Z");
		const reported: string[] = [];
		const reporter = createRecountOverdueReporter({
			limit: 2,
			report: (entry) => void reported.push(entry.connectorInstanceId),
		});
		await reporter.run(now);
		assert.deepEqual(reported, ids.slice(0, 2), "the first tick reads the oldest page");
		await reporter.run(now + 60_000);
		await reporter.run(now + 120_000);
		assert.deepEqual(reported, ids, "the next ticks reach the rows beyond the first page: none is hidden behind it");
		for (let tick = 3; tick < 8; tick++) {
			await reporter.run(now + tick * 60_000);
		}
		assert.deepEqual(reported, ids, "a second pass over the same marks logs nothing more");
	}));

test("the overdue read can continue after a given row, in the same order", () =>
	withTempDb(async () => {
		await seedCountedConnection(1);
		addInstance("cin_after_b");
		await reconcileConnectorSummaryEvidence(null);
		await registerConnector(manifest("2.0.0", "at"), { backfillRetrievalIndexes: false });
		getDb()
			.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
			.run("2026-12-03T09:00:00.000Z", INSTANCE_ID);
		getDb()
			.prepare("UPDATE connector_summary_evidence SET recount_marked_at = ? WHERE connector_instance_id = ?")
			.run("2026-12-03T09:00:01.000Z", "cin_after_b");
		const now = Date.parse("2026-12-03T12:00:00.000Z");
		const first = await readOverdueRecounts(now, RECOUNT_OVERDUE_AFTER_MS, 1);
		assert.deepEqual(first.map((entry) => entry.connectorInstanceId), [INSTANCE_ID]);
		const next = await readOverdueRecounts(now, RECOUNT_OVERDUE_AFTER_MS, 1, first[0]);
		assert.deepEqual(next.map((entry) => entry.connectorInstanceId), ["cin_after_b"]);
		assert.deepEqual(await readOverdueRecounts(now, RECOUNT_OVERDUE_AFTER_MS, 1, next[0]), [], "nothing after the last");
	}));

test("a sink and its failure observer that both throw on the first page cannot stall the later pages", () =>
	withTempDb(async () => {
		const ids = ["a", "b", "c", "d", "e"];
		const rows = ids.map((id, index) => ({
			connectorId: CONNECTOR_ID,
			connectorInstanceId: id,
			markedAt: `2026-12-03T09:00:0${index}.000Z`,
		}));
		const read = async (_now: number, limit: number, after: { connectorInstanceId: string } | null) => {
			const start = after ? ids.indexOf(after.connectorInstanceId) + 1 : 0;
			return rows.slice(start, start + limit);
		};
		const reported: string[] = [];
		const reporter = createRecountOverdueReporter({
			limit: 2,
			onReportError: () => {
				throw new Error("the observer fails too (the same logger)");
			},
			read,
			report: (entry) => {
				if (entry.connectorInstanceId === "a") {
					throw new Error("sink refuses this row");
				}
				reported.push(entry.connectorInstanceId);
			},
		});
		for (let tick = 0; tick < 3; tick++) {
			await reporter.run(tick * 60_000);
		}
		assert.deepEqual(reported, ["b", "c", "d", "e"], "every row after the failing one is still reported");
	}));

test("an async sink that rejects does not mark its row reported, and the walk goes on", () =>
	withTempDb(async () => {
		const ids = ["a", "b", "c"];
		const rows = ids.map((id, index) => ({
			connectorId: CONNECTOR_ID,
			connectorInstanceId: id,
			markedAt: `2026-12-03T09:00:0${index}.000Z`,
		}));
		const read = async (_now: number, limit: number, after: { connectorInstanceId: string } | null) => {
			const start = after ? ids.indexOf(after.connectorInstanceId) + 1 : 0;
			return rows.slice(start, start + limit);
		};
		const reported: string[] = [];
		const failed: string[] = [];
		let rejectA = true;
		const reporter = createRecountOverdueReporter({
			limit: 2,
			onReportError: (entry) => {
				failed.push(entry.connectorInstanceId);
			},
			read,
			// An async function is assignable to the `void` slot; that is the case the reporter must handle.
			report: (entry) => {
				if (entry.connectorInstanceId === "a" && rejectA) {
					return Promise.reject(new Error("async sink down")) as unknown as void;
				}
				reported.push(entry.connectorInstanceId);
			},
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (err: unknown) => unhandled.push(err);
		process.on("unhandledRejection", onUnhandled);
		try {
			await reporter.run(0);
			await reporter.run(60_000);
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(failed, ["a"], "the async rejection is handled as a failed report");
			assert.deepEqual(reported, ["b", "c"], "later rows are still reported");
			rejectA = false;
			await reporter.run(120_000);
			assert.deepEqual(reported, ["b", "c", "a"], "the failed row is tried again on the next walk");
			assert.deepEqual(unhandled, [], "no unhandled rejection escapes");
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	}));
