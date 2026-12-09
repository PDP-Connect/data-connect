// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	createPostgresConnectorInstanceStore,
	createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import {
	getDefaultStreamEvidenceRunRegistryStore,
	streamEvidencePayloadDigest,
	streamEvidenceTerminalEventId,
} from "../server/stores/stream-evidence-run-registry-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const CONNECTOR = "shared_stream_evidence_connector";
const CONNECTION_A = "stream_evidence_connection_a";
const CONNECTION_B = "stream_evidence_connection_b";
const PERSON_A = personScopeFromCheckedSubject("stream_evidence_person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("stream_evidence_person_b", "owner_session");

if (process.env.PDPP_TEST_PROFILE === "postgres") {
	assert.ok(
		configuredPostgresTestUrl,
		"the PostgreSQL profile requires a PostgreSQL test database",
	);
}

function makePayload(tag: string) {
	const normalizedPayloadJson = JSON.stringify({ tag });
	const replayIdentityJson = JSON.stringify({ tag });
	const payloadDigest = streamEvidencePayloadDigest(replayIdentityJson);
	const terminalEventId = streamEvidenceTerminalEventId(`run_${tag}`, "stream_a", payloadDigest);
	return { normalizedPayloadJson, replayIdentityJson, payloadDigest, terminalEventId };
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

eachBackend(
	"stream evidence claim is invisible to a different person",
	async () => {
		await seedConnections();
		const store = getDefaultStreamEvidenceRunRegistryStore();

		const payloadA = makePayload("person_a_run");
		const runId = `run_${payloadA.payloadDigest.slice(0, 8)}`;
		const stream = "stream_a";
		const payload = {
			normalizedPayloadJson: payloadA.normalizedPayloadJson,
			replayIdentityJson: payloadA.replayIdentityJson,
			payloadDigest: payloadA.payloadDigest,
			terminalEventId: streamEvidenceTerminalEventId(runId, stream, payloadA.payloadDigest),
		};

		// Person A claims stream evidence on their connection.
		const { claimed } = await store.claimStreamEvidenceForRunId(PERSON_A, CONNECTION_A, runId, stream, payload);
		assert.equal(claimed, true);

		// Person B cannot see the claim Person A made (connection A is outside person B's scope).
		const claimForB = await store.getStreamEvidenceClaim(PERSON_B, runId, stream, payload);
		assert.equal(claimForB, null);

		// Person A can still read their own claim.
		const claimForA = await store.getStreamEvidenceClaim(PERSON_A, runId, stream, payload);
		assert.ok(claimForA, "person A should see their own claim");
		assert.equal(claimForA.payloadDigest, payload.payloadDigest);
	},
);
