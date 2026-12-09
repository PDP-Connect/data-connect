// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `getRunRecordOutcomes` sums one run of one connection, on both stores.
 *
 * A run is the pair (run id, connection), never the bare run id: two
 * connections can share a run id, and one connection's rejected and
 * unaccounted records must not show up on the other's run page. An event that
 * names no connection cannot be proven this run's, so a batch event like that
 * makes the rejected total unknown and an evidence event like that is left out.
 *
 * The same scenarios run on SQLite always, and on PostgreSQL when
 * PDPP_TEST_POSTGRES_URL names a dedicated test database.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
	emitSpineEvent,
	getLatestRunEvent,
	getRunRecordOutcomes,
	getRunStartedEvent,
	getRunTerminalEvent,
	getRunTerminalStatus,
	listRunLifecycleConnectionIds,
} from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
const RUN = `run_scoping_${Date.now().toString(36)}`;
const MINE = "cin_scoping_mine";
const OTHER = "cin_scoping_other";
const INSTALL_OWNER = personScopeFromOwnerToken({});
/** The signed-in person the run reads are made for; every run read is for one person. */
const OWNER = INSTALL_OWNER.personId;
const PERSON_A = personScopeFromOwnerToken({ tokenInfo: { subject_id: "person_scoping_a" } });
const PERSON_B = personScopeFromOwnerToken({ tokenInfo: { subject_id: "person_scoping_b" } });
const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/run-scoping-test";

interface Backend {
	readonly clearConnectionColumn: (runId: string) => Promise<void>;
	readonly close: () => Promise<void>;
	/** Registers a connection as owned by a person, the way a connection row names its owner. */
	readonly registerConnection: (connectionId: string, ownerSubjectId: string) => Promise<void>;
	readonly name: string;
	readonly open: () => Promise<void>;
}

const BACKENDS: readonly Backend[] = [
	{
		clearConnectionColumn: (runId) => {
			getDb()
				.prepare(
					"UPDATE spine_events SET connector_instance_id = NULL WHERE run_id = ?",
				)
				.run(runId);
			return Promise.resolve();
		},
		close: () => {
			closeDb();
			return Promise.resolve();
		},
		name: "sqlite",
		registerConnection: (connectionId, ownerSubjectId) => {
			const now = new Date().toISOString();
			const db = getDb();
			db.prepare(
				"INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)",
			).run(CONNECTOR_ID, now);
			db.prepare(
				`INSERT INTO connector_instances(
					connector_instance_id, owner_subject_id, connector_id, display_name, status,
					source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
				) VALUES (?, ?, ?, 'Scoping probe', 'active', 'account', ?, '{}', ?, ?, NULL)`,
			).run(connectionId, ownerSubjectId, CONNECTOR_ID, connectionId, now, now);
			return Promise.resolve();
		},
		open: () => {
			closeDb();
			initDb(makeTemporaryDbPath("pdpp-run-scoping-"));
			return Promise.resolve();
		},
	},
	{
		clearConnectionColumn: async (runId) => {
			await postgresQuery(
				"UPDATE spine_events SET connector_instance_id = NULL WHERE run_id = $1",
				[runId],
			);
		},
		close: async () => {
			await postgresQuery("DELETE FROM spine_events WHERE run_id LIKE $1", [
				`${RUN}%`,
			]).catch(() => undefined);
			await postgresQuery(
				"DELETE FROM connector_instances WHERE connector_instance_id LIKE 'cin_scoping_%'",
			).catch(() => undefined);
			await postgresQuery("DELETE FROM connectors WHERE connector_id = $1", [
				CONNECTOR_ID,
			]).catch(() => undefined);
			await closePostgresStorage();
		},
		name: "postgres",
		registerConnection: async (connectionId, ownerSubjectId) => {
			const now = new Date().toISOString();
			await postgresQuery(
				"INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, '{}'::jsonb, $2) ON CONFLICT DO NOTHING",
				[CONNECTOR_ID, now],
			);
			await postgresQuery(
				`INSERT INTO connector_instances(
					connector_instance_id, owner_subject_id, connector_id, display_name, status,
					source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
				) VALUES ($1, $2, $3, 'Scoping probe', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
				[connectionId, ownerSubjectId, CONNECTOR_ID, now],
			);
		},
		open: async () => {
			assert.ok(
				POSTGRES_URL,
				"PDPP_TEST_POSTGRES_URL is configured when this backend runs",
			);
			await initPostgresStorage({
				backend: "postgres",
				databaseUrl: POSTGRES_URL,
			});
			await postgresQuery("DELETE FROM spine_events WHERE run_id LIKE $1", [
				`${RUN}%`,
			]);
			await postgresQuery(
				"DELETE FROM connector_instances WHERE connector_instance_id LIKE 'cin_scoping_%'",
			);
		},
	},
];

async function batch(
	runId: string,
	connectionId: string | null,
	rejected?: number,
	stream = "orders",
): Promise<void> {
	await emitSpineEvent({
		actor_id: "connector_scoping",
		actor_type: "runtime",
		data: {
			batch_size: 5,
			...(connectionId ? { connector_instance_id: connectionId } : {}),
			...(rejected === undefined
				? {}
				: { records_permanently_rejected: rejected }),
		},
		event_type: "run.batch_ingested",
		object_id: runId,
		object_type: "run",
		run_id: runId,
		status: "succeeded",
		stream_id: stream,
		trace_id: "trace_scoping",
	});
}

async function evidence(
	runId: string,
	connectionId: string | null,
	stream: string,
	unaccounted: number,
): Promise<void> {
	await emitSpineEvent({
		actor_id: "connector_scoping",
		actor_type: "runtime",
		data: {
			...(connectionId ? { connector_instance_id: connectionId } : {}),
			outcomes: { emitted: 0, gapped: 0, unaccounted, unchanged: 0 },
		},
		event_type: "run.stream_evidence_declared",
		object_id: runId,
		object_type: "run",
		run_id: runId,
		status: "succeeded",
		stream_id: stream,
		trace_id: "trace_scoping",
	});
}

async function lifecycle(
	runId: string,
	eventType: "run.completed" | "run.failed" | "run.started",
	connectionId: string | null,
	traceId: string,
	minute: number,
): Promise<void> {
	await emitSpineEvent({
		actor_id: "connector_scoping",
		actor_type: "runtime",
		data: {
			...(connectionId ? { connector_instance_id: connectionId } : {}),
			...(eventType === "run.started" ? { boot_epoch: "boot_scoping", seq: 1 } : {}),
		},
		event_type: eventType,
		object_id: runId,
		object_type: "run",
		occurred_at: `2026-06-10T19:${String(minute).padStart(2, "0")}:00.000Z`,
		run_id: runId,
		status: eventType === "run.started" ? "started" : eventType === "run.completed" ? "succeeded" : "failed",
		trace_id: traceId,
	});
}

for (const backend of BACKENDS) {
	const skip =
		backend.name === "postgres" && !POSTGRES_URL
			? "PDPP_TEST_POSTGRES_URL is required for PostgreSQL"
			: false;
	const withBackend = (name: string, run: () => Promise<void>) =>
		test(`${backend.name}: ${name}`, { skip }, async () => {
			await backend.open();
			await createPeopleStore().adoptInstallOwner(OWNER);
			try {
				await run();
			} finally {
				await backend.close();
			}
		});

	withBackend(
		"two connections sharing a run id never combine their outcomes",
		async () => {
			await batch(RUN, MINE, 2);
			await batch(RUN, MINE, 1);
			await evidence(RUN, MINE, "orders", 4);
			await batch(RUN, OTHER, 50);
			await evidence(RUN, OTHER, "orders", 7);
			await evidence(RUN, OTHER, "photos", 9);

			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: 3,
					unaccounted_by_stream: { orders: 4 },
				},
			);
			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: OTHER, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: 50,
					unaccounted_by_stream: { orders: 7, photos: 9 },
				},
			);
		},
	);

	withBackend(
		"a connection with no events on the run reports zero, not another connection's total",
		async () => {
			await batch(RUN, OTHER, 50);
			await evidence(RUN, OTHER, "orders", 7);

			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: 0,
					unaccounted_by_stream: {},
				},
			);
		},
	);

	withBackend(
		"a batch event naming no connection makes the rejected total unknown; unattributed evidence is left out",
		async () => {
			await batch(RUN, MINE, 2);
			await batch(RUN, null, 40);
			await evidence(RUN, MINE, "orders", 3);
			await evidence(RUN, null, "photos", 8);

			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: null,
					unaccounted_by_stream: { orders: 3 },
				},
			);
		},
	);

	withBackend(
		"a batch event without a count still makes the rejected total unknown",
		async () => {
			await batch(RUN, MINE, 2);
			await batch(RUN, MINE);

			assert.equal(
				(await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER))
					.rejected_in_batches,
				null,
			);
		},
	);

	withBackend(
		"an older event that names its connection only in its data still counts",
		async () => {
			await batch(RUN, MINE, 2);
			await evidence(RUN, MINE, "orders", 3);
			await backend.clearConnectionColumn(RUN);

			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: 2,
					unaccounted_by_stream: { orders: 3 },
				},
			);
			assert.deepEqual(
				await getRunRecordOutcomes({ connectionId: OTHER, runId: RUN }, INSTALL_OWNER),
				{
					rejected_in_batches: 0,
					unaccounted_by_stream: {},
				},
			);
		},
	);

	withBackend("a count that is not a nonnegative integer is not a count", async () => {
		await batch(RUN, MINE, 2);
		await batch(RUN, MINE, 1.5);
		await evidence(RUN, MINE, "orders", 4);
		await evidence(RUN, MINE, "orders", 2.5);
		await evidence(RUN, MINE, "photos", -3);

		assert.deepEqual(await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER), {
			rejected_in_batches: null,
			unaccounted_by_stream: { orders: 4 },
		});
	});

	withBackend("a negative rejected count is not a count", async () => {
		await batch(RUN, MINE, 2);
		await batch(RUN, MINE, -1);

		assert.equal((await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, INSTALL_OWNER)).rejected_in_batches, null);
	});

	withBackend("lifecycle reads for a run id are scoped to one connection", async () => {
		await lifecycle(RUN, "run.started", MINE, "trace_mine", 1);
		await lifecycle(RUN, "run.completed", MINE, "trace_mine", 2);
		await lifecycle(RUN, "run.started", OTHER, "trace_other", 3);
		await lifecycle(RUN, "run.failed", OTHER, "trace_other", 4);

		assert.deepEqual([...(await listRunLifecycleConnectionIds(RUN, INSTALL_OWNER))].sort(), [MINE, OTHER]);
		assert.equal((await getRunStartedEvent(RUN, INSTALL_OWNER, MINE))?.trace_id, "trace_mine");
		assert.equal((await getRunStartedEvent(RUN, INSTALL_OWNER, OTHER))?.trace_id, "trace_other");
		assert.equal((await getRunTerminalEvent(RUN, INSTALL_OWNER, MINE))?.status, "completed");
		assert.equal((await getRunTerminalEvent(RUN, INSTALL_OWNER, OTHER))?.status, "failed");
		assert.equal(await getRunTerminalEvent(RUN, INSTALL_OWNER, "cin_scoping_nobody"), null);
	});

	withBackend("a run id whose lifecycle events name no connection has no connection to resolve", async () => {
		await lifecycle(RUN, "run.completed", null, "trace_none", 2);

		assert.deepEqual(await listRunLifecycleConnectionIds(RUN, INSTALL_OWNER), []);
		assert.equal((await getRunTerminalEvent(RUN, INSTALL_OWNER))?.status, "completed");
	});

	withBackend("an older terminal event with no connection is read only through a unique trace link to the start", async () => {
		await lifecycle(RUN, "run.started", MINE, "trace_linked", 1);
		await lifecycle(RUN, "run.completed", null, "trace_linked", 2);

		assert.equal((await getRunTerminalEvent(RUN, INSTALL_OWNER, MINE))?.status, "completed");
		assert.equal(await getRunTerminalEvent(RUN, INSTALL_OWNER, "cin_scoping_nobody"), null);
	});

	withBackend("an older terminal event with no connection and no trace link is not claimed", async () => {
		await lifecycle(RUN, "run.started", MINE, "trace_start", 1);
		await lifecycle(RUN, "run.completed", null, "trace_elsewhere", 2);

		assert.equal(await getRunTerminalEvent(RUN, INSTALL_OWNER, MINE), null);
		assert.equal((await getRunTerminalEvent(RUN, INSTALL_OWNER))?.status, "completed", "a read with no connection still sees it");
	});

	withBackend("a trace shared by two starts of one run id links to neither", async () => {
		await lifecycle(RUN, "run.started", MINE, "trace_shared", 1);
		await lifecycle(RUN, "run.started", OTHER, "trace_shared", 2);
		await lifecycle(RUN, "run.completed", null, "trace_shared", 3);

		assert.equal(await getRunTerminalEvent(RUN, INSTALL_OWNER, MINE), null);
		assert.equal(await getRunTerminalEvent(RUN, INSTALL_OWNER, OTHER), null);
	});

	withBackend("the latest event of a connection is chosen before any limit, whatever another connection wrote after it", async () => {
		await batch(RUN, MINE, 1);
		await evidence(RUN, MINE, "orders", 2);
		for (let i = 0; i < 40; i += 1) {
			await batch(RUN, OTHER, 1);
		}

		assert.equal((await getLatestRunEvent(RUN, MINE, INSTALL_OWNER))?.event_type, "run.stream_evidence_declared");
		assert.equal((await getLatestRunEvent(RUN, null, INSTALL_OWNER))?.event_type, "run.batch_ingested", "an unscoped read sees the newest event");
		assert.equal(await getLatestRunEvent(RUN, "cin_scoping_nobody", INSTALL_OWNER), null);
	});

	withBackend("run readers return only the signed-in person's events and outcomes", async () => {
		const people = createPeopleStore();
		await people.createPerson({ subjectId: PERSON_A.personId, name: "Person A", isAdmin: false, signInName: null, verifier: null });
		await people.createPerson({ subjectId: PERSON_B.personId, name: "Person B", isAdmin: false, signInName: null, verifier: null });
		await backend.registerConnection(MINE, PERSON_A.personId);
		await backend.registerConnection(OTHER, PERSON_B.personId);
		await batch(RUN, MINE, 3);
		await evidence(RUN, MINE, "orders", 2);
		await lifecycle(RUN, "run.started", MINE, "trace_mine", 1);
		await lifecycle(RUN, "run.completed", MINE, "trace_mine", 2);

		assert.equal((await getRunStartedEvent(RUN, PERSON_A, MINE))?.trace_id, "trace_mine");
		assert.equal((await getRunTerminalEvent(RUN, PERSON_A, MINE))?.status, "completed");
		assert.equal(await getRunTerminalStatus(RUN, PERSON_A), "completed");
		assert.deepEqual(await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, PERSON_A), {
			rejected_in_batches: 3,
			unaccounted_by_stream: { orders: 2 },
		});
		assert.equal(await getRunStartedEvent(RUN, PERSON_B, MINE), null);
		assert.equal(await getRunTerminalEvent(RUN, PERSON_B, MINE), null);
		assert.equal(await getRunTerminalStatus(RUN, PERSON_B), null);
		assert.deepEqual(await getRunRecordOutcomes({ connectionId: MINE, runId: RUN }, PERSON_B), {
			rejected_in_batches: 0,
			unaccounted_by_stream: {},
		});

		assert.deepEqual(await listRunLifecycleConnectionIds(RUN, PERSON_A), [MINE]);
		assert.equal((await getLatestRunEvent(RUN, MINE, PERSON_A))?.event_type, "run.completed");

		assert.deepEqual(await listRunLifecycleConnectionIds(RUN, PERSON_B), [], "B sees none of A's connections");
		assert.equal(await getLatestRunEvent(RUN, MINE, PERSON_B), null, "B cannot read A's run by naming A's connection");
		assert.equal(await getLatestRunEvent(RUN, null, PERSON_B), null, "B cannot read A's run by run id alone");

		await lifecycle(RUN, "run.started", OTHER, "trace_other", 3);
		await lifecycle(RUN, "run.failed", OTHER, "trace_other", 4);

		assert.deepEqual(await listRunLifecycleConnectionIds(RUN, PERSON_A), [MINE], "A still sees only A's connection");
		assert.deepEqual(await listRunLifecycleConnectionIds(RUN, PERSON_B), [OTHER], "B sees only B's connection");
		assert.equal((await getLatestRunEvent(RUN, null, PERSON_A))?.event_type, "run.completed");
		assert.equal((await getLatestRunEvent(RUN, null, PERSON_B))?.event_type, "run.failed");
	});
}
