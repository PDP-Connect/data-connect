// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people, one install: person B's scope sees none of person A's sessions,
 * subscriptions or record rejections, and cannot change them. Runs on both
 * backends.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getDb } from "../server/db.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import type { OwnerSessionRecord } from "../server/owner-session.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
	getDefaultClientEventSubscriptionStore,
	getSubscriptionSummary,
} from "../server/stores/client-event-subscription-store.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { createRecordRejectionStore } from "../server/stores/record-rejection-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const A = personScopeFromCheckedSubject("person_a", "owner_session");
const B = personScopeFromCheckedSubject("person_b", "owner_session");
const T0 = 1_800_000_000;
const DAY = 24 * 60 * 60;

async function twoPeople(): Promise<void> {
	const people = createPeopleStore();
	await people.adoptInstallOwner("person_a");
	await people.createPerson({
		isAdmin: false,
		name: "B",
		signInName: "bea",
		subjectId: "person_b",
		verifier: await createOwnerPasswordVerifier("bea has her own password"),
	});
}

function session(subject: string, idHash: string): OwnerSessionRecord {
	return {
		deviceKey: `device-${idHash}`,
		exp: T0 + 30 * DAY,
		iat: T0,
		idHash,
		ipAddress: null,
		label: "Laptop",
		// Older than the 30 second use throttle, so a touch that reached this row would show.
		lastSeenAt: T0 - 100,
		publicId: `public-${idHash}`,
		revokedAt: null,
		sub: subject,
		userAgent: null,
	};
}

eachBackend("a person's sessions are invisible and untouchable to another person", async () => {
	await twoPeople();
	const store = getOwnerSessionStore();
	assert.equal(await store.createSession(session("person_a", "a-1")), true);
	assert.equal(await store.createSession(session("person_a", "a-2")), true);
	assert.equal(await store.createSession(session("person_b", "b-1")), true);

	assert.deepEqual(
		(await store.listSessions(B, T0 + 5)).map((s) => s.idHash),
		["b-1"],
	);
	assert.deepEqual(
		(await store.listSessions(A, T0 + 5)).map((s) => s.idHash).sort(),
		["a-1", "a-2"],
	);

	await store.revokeSession(B, "a-1", T0 + 10);
	await store.touchSession(B, "a-1", T0 + 20, { absoluteMaxSeconds: 90 * DAY, idleSeconds: 30 * DAY });
	assert.equal(await store.revokeByPublicId(B, "public-a-1", T0 + 10), false);
	await store.revokeOtherSessions(B, "b-1", T0 + 10);
	await store.revokeAllSessions(B, T0 + 10);

	const after = await store.listSessions(A, T0 + 30);
	assert.deepEqual(after.map((s) => s.idHash).sort(), ["a-1", "a-2"], "A still has both sessions");
	for (const record of after) {
		assert.equal(record.revokedAt, null, `${record.idHash} was not revoked by B`);
		assert.equal(record.lastSeenAt, T0 - 100, `${record.idHash} was not touched by B`);
	}
	assert.deepEqual(await store.listSessions(B, T0 + 30), [], "B's own sessions went with revokeAll");
	// The touch is not a no-op: A's own touch of A's own session lands.
	await store.touchSession(A, "a-2", T0 + 50, { absoluteMaxSeconds: 90 * DAY, idleSeconds: 30 * DAY });
	assert.equal((await store.listSessions(A, T0 + 60)).find((s) => s.idHash === "a-2")?.lastSeenAt, T0 + 50);
	assert.equal(await store.revokeByPublicId(A, "public-a-1", T0 + 40), true);
});

async function insertOwnerBearer(tokenId: string, subject: string): Promise<string> {
	const params = [tokenId, subject, "2099-01-01T00:00:00.000Z"];
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			"INSERT INTO tokens(token_id, subject_id, token_kind, expires_at, revoked) VALUES ($1, $2, 'owner', $3, FALSE)",
			params,
		);
	} else {
		getDb()
			.prepare("INSERT INTO tokens(token_id, subject_id, token_kind, expires_at, revoked) VALUES (?, ?, 'owner', ?, 0)")
			.run(...params);
	}
	return `tok_${createHash("sha256").update(tokenId).digest("base64url")}`;
}

eachBackend("a person's owner tokens are invisible and untouchable to another person", async () => {
	await twoPeople();
	const store = getOwnerSessionStore();
	const aId = await insertOwnerBearer("token-a", "person_a");
	const bId = await insertOwnerBearer("token-b", "person_b");

	assert.deepEqual((await store.listOwnerBearers(A, T0)).map((b) => b.id), [aId], "A sees only A's token");
	assert.deepEqual((await store.listOwnerBearers(B, T0)).map((b) => b.id), [bId], "B sees only B's token");

	assert.equal(await store.revokeOwnerBearer(B, aId, T0), false, "B cannot revoke A's token");
	assert.deepEqual((await store.listOwnerBearers(A, T0)).map((b) => b.id), [aId], "A's token is still live");

	assert.equal(await store.revokeOwnerBearer(B, bId, T0), true, "B revokes B's own token");
	assert.deepEqual(await store.listOwnerBearers(B, T0), []);
	assert.equal(await store.revokeOwnerBearer(A, aId, T0), true, "A revokes A's own token");
});

function subscription(id: string, subject: string) {
	return {
		authority_kind: "trusted_owner_agent" as const,
		callback_url: "https://client.example/hook",
		client_id: `client_${subject}`,
		created_at: "2026-12-01T00:00:00.000Z",
		disabled_at: null,
		disabled_reason: null,
		grant_id: null,
		scope_json: "{}",
		secret_hash: `hash-${id}`,
		secret_text: `secret-${id}`,
		status: "active" as const,
		subject_id: subject,
		subscription_id: id,
		updated_at: "2026-12-01T00:00:00.000Z",
		verification_challenge: null,
	};
}

eachBackend("a person's event subscriptions are invisible and untouchable to another person", async () => {
	const store = getDefaultClientEventSubscriptionStore();
	await store.insertSubscription(subscription("sub_a", "person_a"));
	await store.insertSubscription(subscription("sub_b", "person_b"));

	assert.equal(await getSubscriptionSummary(B, "sub_a"), null, "B cannot read A's subscription");
	assert.equal((await getSubscriptionSummary(A, "sub_a"))?.subscription_id, "sub_a");
	assert.equal((await getSubscriptionSummary(B, "sub_b"))?.subscription_id, "sub_b");

	await store.updateSecret(B, "sub_a", "stolen-hash", "stolen-secret", "2026-12-02T00:00:00.000Z");
	await store.updateStatus(B, "sub_a", "disabled", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "by B");
	await store.deleteSubscription(B, "sub_a");

	const row = await store.getSubscriptionById("sub_a");
	assert.ok(row, "B's delete did not remove A's subscription");
	assert.equal(row.secret_hash, "hash-sub_a");
	assert.equal(row.secret_text, "secret-sub_a");
	assert.equal(row.status, "active");
	assert.equal(row.disabled_reason, null);

	await store.updateStatus(A, "sub_a", "disabled", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "by A");
	assert.equal((await store.getSubscriptionById("sub_a"))?.status, "disabled", "A can still change their own");
	await store.deleteSubscription(A, "sub_a");
	assert.equal(await store.getSubscriptionById("sub_a"), null, "A can delete their own");
});

async function seedConnection(connectorInstanceId: string, owner: string, runId: string): Promise<void> {
	const stamp = new Date().toISOString();
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			"INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, '{}'::jsonb, $2) ON CONFLICT(connector_id) DO NOTHING",
			["test_connector", stamp],
		);
		await postgresQuery(
			`INSERT INTO connector_instances(
        connector_instance_id, owner_subject_id, connector_id, display_name, status,
        source_kind, source_binding_key, source_binding_json, created_at, updated_at
      ) VALUES($1, $2, 'test_connector', 'Test', 'active', 'account', $1, '{}'::jsonb, $3, $3)`,
			[connectorInstanceId, owner, stamp],
		);
		await postgresQuery(
			`INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
       VALUES($1, 'test_connector', $2, 'trace_1', 'scenario_1', $3)`,
			[connectorInstanceId, runId, stamp],
		);
		await postgresQuery(
			`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, started_at)
       VALUES($1, $2, 'test_connector', '{}'::jsonb, 'running', $3)`,
			[runId, connectorInstanceId, stamp],
		);
		return;
	}
	const db = getDb();
	db.prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES(?, ?, ?)").run(
		"test_connector",
		"{}",
		stamp,
	);
	db.prepare(
		`INSERT INTO connector_instances(
      connector_instance_id, owner_subject_id, connector_id, display_name, status,
      source_kind, source_binding_key, source_binding_json, created_at, updated_at
    ) VALUES(?, ?, 'test_connector', 'Test', 'active', 'account', ?, '{}', ?, ?)`,
	).run(connectorInstanceId, owner, connectorInstanceId, stamp, stamp);
	db.prepare(
		`INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
     VALUES(?, 'test_connector', ?, 'trace_1', 'scenario_1', ?)`,
	).run(connectorInstanceId, runId, stamp);
	db.prepare(
		`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, started_at)
     VALUES(?, ?, 'test_connector', '{}', 'running', ?)`,
	).run(runId, connectorInstanceId, stamp);
}

eachBackend("a person's record rejections are invisible and untouchable to another person", async () => {
	await seedConnection("cin_a", "person_a", "run_a");
	await seedConnection("cin_b", "person_b", "run_b");
	const store = createRecordRejectionStore();
	const rejection = {
		connectorId: "test_connector",
		connectorInstanceId: "cin_a",
		inputIndex: 0,
		rawLine: '{"id":null}',
		reasonCode: "invalid_record_identity",
		runId: "run_a",
		stream: "items",
	};
	const receipt = await store.insertOrReplay({ ...rejection, scope: A });

	assert.equal(await store.getDetail({ connectorInstanceId: "cin_a", receiptId: receipt.receiptId, scope: B }), null);
	assert.equal(
		(await store.getDetail({ connectorInstanceId: "cin_a", receiptId: receipt.receiptId, scope: A }))?.receiptId,
		receipt.receiptId,
	);
	assert.deepEqual((await store.list({ connectorInstanceId: "cin_a", limit: 10, scope: B })).items, []);
	assert.equal((await store.list({ connectorInstanceId: "cin_a", limit: 10, scope: A })).items.length, 1);

	await assert.rejects(
		store.insertOrReplay({ ...rejection, inputIndex: 1, scope: B }),
		{ code: "connection_not_writable" },
	);
	assert.equal(
		await store.markAcceptedStale({
			connectorId: "test_connector",
			connectorInstanceId: "cin_a",
			rawLine: rejection.rawLine,
			runId: "run_a",
			scope: B,
			stream: "items",
		}),
		0,
		"B marks none of A's receipts",
	);
	assert.equal(await store.deleteForConnection({ connectorInstanceId: "cin_a", scope: B }), 0, "B deletes none");

	const still = await store.getDetail({ connectorInstanceId: "cin_a", receiptId: receipt.receiptId, scope: A });
	assert.ok(still, "A's receipt is still there");
	assert.equal(await store.deleteForConnection({ connectorInstanceId: "cin_a", scope: A }), 1, "A deletes their own");
});
