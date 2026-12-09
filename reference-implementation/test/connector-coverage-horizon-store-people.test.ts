// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createConnectorCoverageHorizonStore } from "../server/stores/connector-coverage-horizon-store.ts";
import {
	createPostgresConnectorInstanceStore,
	createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const LATER = "2026-12-08T12:05:00.000Z";
const CONNECTOR = "shared_coverage_connector";
const CONNECTION_A = "coverage_connection_a";
const CONNECTION_B = "coverage_connection_b";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");

if (process.env.PDPP_TEST_PROFILE === "postgres") {
	assert.ok(
		configuredPostgresTestUrl,
		"the PostgreSQL profile requires a PostgreSQL test database",
	);
}

async function seedConnections(): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			"INSERT INTO connectors(connector_id, manifest) VALUES ($1, '{}'::jsonb)",
			[CONNECTOR],
		);
	} else {
		getDb()
			.prepare(
				"INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)",
			)
			.run(CONNECTOR, NOW);
	}
	const store = isPostgresStorageBackend()
		? createPostgresConnectorInstanceStore()
		: createSqliteConnectorInstanceStore();
	for (const [connectionId, scope] of [
		[CONNECTION_A, PERSON_A],
		[CONNECTION_B, PERSON_B],
	] as const) {
		// biome-ignore lint/performance/noAwaitInLoops: both connections share one fixture database.
		await store.upsert({
			connectorId: CONNECTOR,
			connectorInstanceId: connectionId,
			createdAt: NOW,
			displayName: connectionId,
			ownerSubjectId: scope.personId,
			sourceBinding: { kind: "account" },
			sourceBindingKey: connectionId,
			sourceKind: "account",
			status: "active",
			updatedAt: NOW,
		});
	}
}

async function readHorizonRows(): Promise<readonly unknown[]> {
	const sql = "SELECT * FROM connector_coverage_horizons ORDER BY horizon_id";
	return isPostgresStorageBackend()
		? (await postgresQuery(sql)).rows
		: getDb().prepare(sql).all();
}

eachBackend(
	"coverage horizon confirmation cannot insert or supersede another person's rows",
	async () => {
		await seedConnections();
		const store = createConnectorCoverageHorizonStore();
		const confirmation = {
			basis: "provider_stated",
			reason: "provider_retention_policy",
		} as const;
		await store.confirmCoverageHorizon(PERSON_A, {
			...confirmation,
			confirmedAt: NOW,
			confirmedBy: PERSON_A.personId,
			connectorInstanceId: CONNECTION_A,
		});
		await store.confirmCoverageHorizon(PERSON_B, {
			...confirmation,
			confirmedAt: NOW,
			confirmedBy: PERSON_B.personId,
			connectorInstanceId: CONNECTION_B,
		});
		const before = await readHorizonRows();
		assert.equal(before.length, 2);

		await assert.rejects(
			store.confirmCoverageHorizon(PERSON_B, {
				...confirmation,
				confirmedAt: LATER,
				confirmedBy: PERSON_B.personId,
				connectorInstanceId: CONNECTION_A,
			}),
			/outside the person's scope/,
		);
		assert.deepEqual(await readHorizonRows(), before);

		const replacement = await store.confirmCoverageHorizon(PERSON_A, {
			...confirmation,
			confirmedAt: LATER,
			confirmedBy: PERSON_A.personId,
			connectorInstanceId: CONNECTION_A,
		});
		assert.equal((await readHorizonRows()).length, 3);
		assert.deepEqual(await store.getCurrentCoverageHorizons(CONNECTION_A), [replacement]);
	},
);
