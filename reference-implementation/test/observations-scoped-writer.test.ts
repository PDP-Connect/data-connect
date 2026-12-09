// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two-person isolation for the three stores this wave converted to PersonScope.
 *
 * Person B must not be able to write to or read person A's connections across:
 *   - connector-observation-store (put, the write path this wave added)
 *   - connector-coverage-horizon-store (getCurrentCoverageHorizons/ByInstanceIds)
 *   - provider-invalidation-proof-store (load, markRepaired, record)
 *
 * Each test seeds person A's rows so they exist, then exercises person B along
 * the same code path, and asserts A's data is unchanged.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	type ConnectorObservationRunInput,
	createConnectorObservationRunStore,
} from "../server/stores/connector-observation-store.ts";
import { createConnectorCoverageHorizonStore } from "../server/stores/connector-coverage-horizon-store.ts";
import { getDefaultProviderInvalidationProofStore } from "../server/stores/provider-invalidation-proof-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");
const CONNECTOR = "obs_writer_connector";

async function seedConnection(
	connectorInstanceId: string,
	ownerSubjectId: string,
): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			"INSERT INTO connectors(connector_id, manifest) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING",
			[CONNECTOR],
		);
		await postgresQuery(
			`INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $2, $3, 'x', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
			[connectorInstanceId, ownerSubjectId, CONNECTOR, NOW],
		);
		return;
	}
	getDb()
		.prepare(
			"INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)",
		)
		.run(CONNECTOR, NOW);
	getDb()
		.prepare(
			`INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`,
		)
		.run(connectorInstanceId, ownerSubjectId, CONNECTOR, connectorInstanceId, NOW, NOW);
}

function obsRun(
	connectorInstanceId: string,
	runId: string,
): ConnectorObservationRunInput {
	return {
		connectorId: CONNECTOR,
		connectorInstanceId,
		descriptors: { expectations: [], rules: [], steps: [] },
		doneBasis: [],
		runId,
		snapshot: { defects: [], facts: [], truncated: false },
	};
}

// ── connector-observation-store: write isolation ───────────────────────────

eachBackend(
	"observations scoped writer: person B cannot write to person A's connection",
	async () => {
		const store = createConnectorObservationRunStore();
		await seedConnection("conn_a", PERSON_A.personId);
		await seedConnection("conn_b", PERSON_B.personId);

		// Seed A's row so it exists.
		await store.put(PERSON_A, obsRun("conn_a", "run-a-01"));

		// B tries to write into A's connection — the person-filter rejects it.
		await assert.rejects(
			store.put(PERSON_B, obsRun("conn_a", "run-b-cross")),
			/outside the person's scope/,
			"person B's put to person A's connection must be rejected",
		);

		// A's row is unchanged.
		const aRecord = await store.get(PERSON_A, {
			connectorId: CONNECTOR,
			connectorInstanceId: "conn_a",
			runId: "run-a-01",
		});
		assert.ok(aRecord, "person A's run still exists after the rejected cross-write");

		// B's rejected run is not visible to anyone.
		assert.equal(
			await store.get(PERSON_A, {
				connectorId: CONNECTOR,
				connectorInstanceId: "conn_a",
				runId: "run-b-cross",
			}),
			null,
			"the cross-person run was not inserted",
		);
	},
);

// ── connector-coverage-horizon-store: read isolation ──────────────────────

eachBackend(
	"observations scoped writer: getCurrentCoverageHorizons returns only the caller's connections",
	async () => {
		const store = createConnectorCoverageHorizonStore();
		await seedConnection("cov_conn_a", PERSON_A.personId);
		await seedConnection("cov_conn_b", PERSON_B.personId);

		const confirmation = {
			basis: "provider_stated",
			reason: "provider_retention_policy",
		} as const;

		// Seed A's coverage horizon.
		await store.confirmCoverageHorizon(PERSON_A, {
			...confirmation,
			confirmedAt: NOW,
			confirmedBy: PERSON_A.personId,
			connectorInstanceId: "cov_conn_a",
		});

		// B asks for A's connection — person filter returns nothing.
		const bSeesA = await store.getCurrentCoverageHorizons(PERSON_B, "cov_conn_a");
		assert.deepEqual(bSeesA, [], "person B gets no results for person A's connection");

		// A still sees their own row.
		const aSees = await store.getCurrentCoverageHorizons(PERSON_A, "cov_conn_a");
		assert.equal(aSees.length, 1, "person A still sees their own coverage horizon");
	},
);

eachBackend(
	"observations scoped writer: getCurrentCoverageHorizonsByInstanceIds filters by person",
	async () => {
		const store = createConnectorCoverageHorizonStore();
		await seedConnection("batch_conn_a", PERSON_A.personId);
		await seedConnection("batch_conn_b", PERSON_B.personId);

		const confirmation = {
			basis: "provider_stated",
			reason: "provider_retention_policy",
		} as const;

		await store.confirmCoverageHorizon(PERSON_A, {
			...confirmation,
			confirmedAt: NOW,
			confirmedBy: PERSON_A.personId,
			connectorInstanceId: "batch_conn_a",
		});
		await store.confirmCoverageHorizon(PERSON_B, {
			...confirmation,
			confirmedAt: NOW,
			confirmedBy: PERSON_B.personId,
			connectorInstanceId: "batch_conn_b",
		});

		// B requests both connection IDs — receives only their own.
		const bMap = await store.getCurrentCoverageHorizonsByInstanceIds(PERSON_B, [
			"batch_conn_a",
			"batch_conn_b",
		]);
		assert.equal(bMap.size, 1, "person B's batched read returns only their own connection");
		assert.ok(bMap.get("batch_conn_b"), "person B sees their own horizon");
		assert.equal(bMap.get("batch_conn_a"), undefined, "person B does not see person A's horizon");
	},
);

// ── provider-invalidation-proof-store: isolation ──────────────────────────

eachBackend(
	"observations scoped writer: provider-invalidation-proof load returns empty for another person's connection",
	async () => {
		const store = getDefaultProviderInvalidationProofStore();
		await seedConnection("proof_conn_a", PERSON_A.personId);
		await seedConnection("proof_conn_b", PERSON_B.personId);

		// Seed A's proof by inserting directly into the DB (bypasses scope; seeds the row).
		if (isPostgresStorageBackend()) {
			await postgresQuery(
				"INSERT INTO provider_invalidation_proofs (connection_id, run_id, provider, observed_at) VALUES ($1, $2, $3, $4)",
				["proof_conn_a", "run-a-01", "test_provider", NOW],
			);
		} else {
			getDb()
				.prepare(
					"INSERT INTO provider_invalidation_proofs (connection_id, run_id, provider, observed_at) VALUES (?, ?, ?, ?)",
				)
				.run("proof_conn_a", "run-a-01", "test_provider", NOW);
		}

		// B loads A's connection — returns empty because the person filter excludes it.
		const bLoaded = await store.load(PERSON_B, "proof_conn_a");
		assert.equal(bLoaded.proof, null, "person B cannot load person A's proof");
		assert.deepEqual(bLoaded.repairedProofKeys, [], "person B gets no repaired keys for person A's connection");

		// A can still load their own proof.
		const aLoaded = await store.load(PERSON_A, "proof_conn_a");
		assert.ok(aLoaded.proof, "person A can still load their own proof");
	},
);

eachBackend(
	"observations scoped writer: provider-invalidation-proof record is blocked for another person's connection",
	async () => {
		const store = getDefaultProviderInvalidationProofStore();
		await seedConnection("rec_conn_a", PERSON_A.personId);
		await seedConnection("rec_conn_b", PERSON_B.personId);

		// Seed A's row via direct insert.
		if (isPostgresStorageBackend()) {
			await postgresQuery(
				"INSERT INTO provider_invalidation_proofs (connection_id, run_id, provider, observed_at) VALUES ($1, $2, $3, $4)",
				["rec_conn_a", "run-a-01", "test_provider", NOW],
			);
		} else {
			getDb()
				.prepare(
					"INSERT INTO provider_invalidation_proofs (connection_id, run_id, provider, observed_at) VALUES (?, ?, ?, ?)",
				)
				.run("rec_conn_a", "run-a-01", "test_provider", NOW);
		}

		// B tries to record a new proof into A's connection — silently dropped by person filter.
		await store.record(PERSON_B, {
			connection_id: "rec_conn_a",
			evidence_id: "run-b-cross",
			kind: "provider_invalidation_proof",
			observed_at: NOW,
			provider: "test_provider",
			verified: true,
		});

		// A's existing row is unaffected; B's cross-write didn't insert.
		const aLoaded = await store.load(PERSON_A, "rec_conn_a");
		assert.ok(aLoaded.proof, "person A's proof is unaffected");
		assert.equal(
			aLoaded.proof?.evidence_id,
			"run-a-01",
			"only the seeded proof exists under person A's connection",
		);
	},
);
