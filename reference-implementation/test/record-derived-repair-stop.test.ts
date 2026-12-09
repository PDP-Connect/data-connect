// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped record-column repair round. The install service stops a repair at its wall-clock bound by aborting a
 * signal. These tests pin what the round does with it: starts no new group, writes nothing after the stop, records
 * the stop on the durable repair row (so it is visible and retried), and leaves the row for a later round.
 */

import { systemScope } from "../server/person-scope.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
	__setRecordDerivedRepairHookForTest,
	listPendingRecordDerivedRepairs,
	runRecordDerivedRepairRound,
} from "../server/record-derived-repair.ts";
import { markRecordDerivedRepairPendingSqlite } from "../server/stores/record-derived-repair-store.ts";

const CONNECTOR_ID = "repair_stop_probe";
const INSTANCE_ID = "cin_repair_stop_probe";

async function withSeededRepair(fn: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-repair-stop-"));
	initDb(join(dir, "pdpp.sqlite"));
	try {
		await registerConnector(
			{
				capabilities: { public_listing: { tier: "supported" } },
				connector_id: CONNECTOR_ID,
				display_name: "Repair stop probe",
				protocol_version: "0.1.0",
				streams: [
					{
						coverage_strategy: "full_inventory",
						name: "messages",
						primary_key: ["id"],
						schema: {
							properties: { id: { type: "string" } },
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
         ) VALUES (?, 'owner_local', ?, 'Repair stop probe', 'active', 'account', ?, '{}', ?, ?, NULL)`,
			)
			.run(INSTANCE_ID, CONNECTOR_ID, INSTANCE_ID, now, now);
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
		__setRecordDerivedRepairHookForTest(null);
		closeDb();
		rmSync(dir, { force: true, recursive: true });
	}
}

test("a round stopped while it waits starts no repair, records the stop on the row, and a later round completes it", () =>
	withSeededRepair(async () => {
		let openGate: () => void = () => undefined;
		const gate = {
			promise: new Promise<void>((resolve) => {
				openGate = resolve;
			}),
			resolve: () => openGate(),
		};
		const controller = new AbortController();
		__setRecordDerivedRepairHookForTest(async (point) => {
			if (point === "after-snapshot") await gate.promise;
		});

		const stopped = runRecordDerivedRepairRound(systemScope("test record-derived repair"), {
			connectorId: CONNECTOR_ID,
			signal: controller.signal,
		});
		controller.abort(new Error("repair stopped at its bound"));
		gate.resolve();
		const result = await stopped;

		assert.equal(result.completed, 0, "nothing was repaired after the stop");
		assert.equal(result.failed, 1, "the stop is reported as a failure");
		const [row] = getDb()
			.prepare(
				"SELECT attempts, last_error, next_attempt_at FROM record_derived_repair_pending WHERE connector_instance_id = ?",
			)
			.all<{ attempts: number; last_error: string; next_attempt_at: string }>(
				INSTANCE_ID,
			);
		assert.equal(row?.attempts, 1);
		assert.match(
			String(row?.last_error),
			/repair stopped at its bound/,
			"the stop is visible on the durable row",
		);
		assert.ok(row?.next_attempt_at, "the row is backed off, not dropped");

		// The row is still queued; once its backoff passes, the sweep's round (no signal) finishes it.
		assert.equal(
			(
				await listPendingRecordDerivedRepairs(systemScope("test record-derived repair"), {
					connectorId: CONNECTOR_ID,
					nowIso: "2999-01-01T00:00:00.000Z",
				})
			).length,
			1,
		);
		__setRecordDerivedRepairHookForTest(null);
		const later = await runRecordDerivedRepairRound(systemScope("test record-derived repair"), {
			connectorId: CONNECTOR_ID,
			nowIso: "2999-01-01T00:00:00.000Z",
		});
		assert.equal(later.completed, 1);
		assert.equal(
			(await listPendingRecordDerivedRepairs(systemScope("test record-derived repair"), { connectorId: CONNECTOR_ID }))
				.length,
			0,
		);
	}));
