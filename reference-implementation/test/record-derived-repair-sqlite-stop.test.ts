// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A SQLite column repair stopped in the middle of its backfill. The install service stops a repair at its
 * wall-clock bound by aborting a signal, then starts the next connector's repair. The stopped repair must write
 * nothing after the abort, and its in-flight key must stay held until the work it left running has stopped.
 */

import { systemScope } from "../server/person-scope.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { connectorInstanceWriteCoordinatorStatsForTests } from "../server/connector-instance-write-coordinator.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import {
	__setSqliteRecordSortBackfillPhaseHookForTest,
	ingestRecord,
} from "../server/records.ts";
import { markRecordDerivedRepairPendingSqlite } from "../server/stores/record-derived-repair-store.ts";

const CONNECTOR_ID = "repair_sqlite_stop_probe";
const INSTANCE_ID = "cin_repair_sqlite_stop_probe";
const GOOD_TIME = "2026-02-01T00:00:00.000Z";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

async function withDriftedRecord(fn: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-repair-sqlite-stop-"));
	initDb(join(dir, "pdpp.sqlite"));
	try {
		await registerConnector(
			{
				capabilities: { public_listing: { tier: "supported" } },
				connector_id: CONNECTOR_ID,
				display_name: "Repair SQLite stop probe",
				protocol_version: "0.1.0",
				streams: [
					{
						consent_time_field: "received_at",
						coverage_strategy: "full_inventory",
						cursor_field: "received_at",
						name: "messages",
						primary_key: ["id"],
						schema: {
							properties: {
								id: { type: "string" },
								received_at: { format: "date-time", type: "string" },
							},
							required: ["id"],
							type: "object",
						},
					},
				],
				version: "1.0.0",
			},
			{ backfillRetrievalIndexes: false },
		);
		const now = new Date().toISOString();
		getDb()
			.prepare(
				`INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
         ) VALUES (?, 'owner_local', ?, 'Repair SQLite stop probe', 'active', 'account', ?, '{}', ?, ?, NULL)`,
			)
			.run(INSTANCE_ID, CONNECTOR_ID, INSTANCE_ID, now, now);
		await ingestRecord(
			{ connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID },
			{
				data: { id: "m1", received_at: GOOD_TIME },
				emitted_at: now,
				key: "m1",
				stream: "messages",
			},
		);
		// The stored semantic time has drifted from the payload: the backfill has one write to make.
		getDb()
			.prepare(
				"UPDATE records SET semantic_time = 'drifted' WHERE connector_instance_id = ?",
			)
			.run(INSTANCE_ID);
		markRecordDerivedRepairPendingSqlite(
			{
				connectorId: CONNECTOR_ID,
				connectorInstanceId: INSTANCE_ID,
				stream: "messages",
			},
			now,
		);
		await fn();
	} finally {
		__setSqliteRecordSortBackfillPhaseHookForTest(null);
		closeDb();
		rmSync(dir, { force: true, recursive: true });
	}
}

function semanticTime(): string | undefined {
	return getDb()
		.prepare(
			"SELECT semantic_time FROM records WHERE connector_instance_id = ?",
		)
		.get<{ semantic_time: string }>(INSTANCE_ID)?.semantic_time;
}

async function untilIdle(): Promise<void> {
	const by = Date.now() + 10_000;
	while (connectorInstanceWriteCoordinatorStatsForTests().activeWriters > 0) {
		assert.ok(Date.now() < by, "the abandoned backfill never finished");
		await new Promise((settle) => setTimeout(settle, 10));
	}
}

// The backfill is paused after it holds its instance's write turn and before its first write. The abort lands
// there. Whatever it does once released, it must not write.
function pauseBackfill() {
	const entered = deferred();
	const release = deferred();
	__setSqliteRecordSortBackfillPhaseHookForTest(async (point: string) => {
		if (point === "inside-instance-fence") {
			entered.resolve();
			await release.promise;
		}
	});
	return { entered, release };
}

test("a SQLite repair stopped in the middle of its backfill writes nothing after the stop", () =>
	withDriftedRecord(async () => {
		const { entered, release } = pauseBackfill();
		const controller = new AbortController();
		const round = runRecordDerivedRepairRound(systemScope("test record-derived repair"), {
			connectorId: CONNECTOR_ID,
			signal: controller.signal,
			stopGraceMs: 20,
		});
		await entered.promise;
		controller.abort(new Error("repair stopped at its bound"));
		const result = await round;
		assert.equal(result.completed, 0);
		release.resolve();
		await untilIdle();
		assert.equal(
			semanticTime(),
			"drifted",
			"the abandoned backfill wrote after the stop",
		);
	}));

test("the stopped repair's round waits for the backfill to stop, and its key stays held while the backfill still runs", () =>
	withDriftedRecord(async () => {
		const { entered, release } = pauseBackfill();
		const controller = new AbortController();
		let roundSettled = false;
		const round = runRecordDerivedRepairRound(systemScope("test record-derived repair"), {
			connectorId: CONNECTOR_ID,
			signal: controller.signal,
			stopGraceMs: 5000,
		}).finally(() => {
			roundSettled = true;
		});
		await entered.promise;
		controller.abort(new Error("repair stopped at its bound"));
		await new Promise((settle) => setTimeout(settle, 40));
		assert.equal(
			roundSettled,
			false,
			"the next repair must not start while the backfill is still running",
		);
		release.resolve();
		await round;
		assert.equal(semanticTime(), "drifted");
	}));

test("a round that gives up on a backfill still running keeps its key held until the backfill settles", () =>
	withDriftedRecord(async () => {
		const { entered, release } = pauseBackfill();
		const controller = new AbortController();
		const round = runRecordDerivedRepairRound(systemScope("test record-derived repair"), {
			connectorId: CONNECTOR_ID,
			signal: controller.signal,
			stopGraceMs: 20,
		});
		await entered.promise;
		controller.abort(new Error("repair stopped at its bound"));
		await round;

		const later = {
			connectorId: CONNECTOR_ID,
			nowIso: "2999-01-01T00:00:00.000Z",
		};
		const whileRunning = await runRecordDerivedRepairRound(systemScope("test record-derived repair"), later);
		assert.equal(
			whileRunning.attempted,
			0,
			"the group is still in flight: no second repair starts on it",
		);
		assert.equal(whileRunning.incomplete, true);

		release.resolve();
		await untilIdle();
		__setSqliteRecordSortBackfillPhaseHookForTest(null);
		const afterwards = await runRecordDerivedRepairRound(systemScope("test record-derived repair"), later);
		assert.equal(
			afterwards.completed,
			1,
			"once the backfill has stopped the sweep's retry runs",
		);
		assert.equal(semanticTime(), GOOD_TIME);
	}));

// The install service starts the next connector's repair when this function returns, so it must not return while the
// stopped repair's write still holds the storage, even after the round has given up on it at its stop grace.
test("the post-install repair does not return while a stopped repair's write is still held, so the next connector's repair cannot start beside it", () =>
	withDriftedRecord(async () => {
		const { entered, release } = pauseBackfill();
		const controller = new AbortController();
		let returned = false;
		const repair = installedConnectorManifestRegistration
			.repairManifestDerivedState({ connector_id: CONNECTOR_ID }, controller.signal, { stopGraceMs: 20 })
			.then(
				() => {
					returned = true;
				},
				() => {
					returned = true;
				},
			);
		await entered.promise;
		controller.abort(new Error("repair stopped at its bound"));
		// Past the 20 ms stop grace: the round has given up on the blocked write.
		await new Promise((settle) => setTimeout(settle, 45));
		assert.equal(
			returned,
			false,
			"the repair returned at the grace while its write was still held: the next connector's repair would start beside it",
		);
		release.resolve();
		await repair;
		assert.equal(returned, true);
		await untilIdle();
		assert.equal(semanticTime(), "drifted", "the stopped repair wrote after the stop");
	}));
