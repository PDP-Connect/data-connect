// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Through the real server: every signed-in person holds an owner bearer, and `POST /grants/:grantId/revoke`
 * accepts it. A member's bearer ends that member's grants only; the admin's may end anyone's. The refusal is
 * the same for another person's grant and for one that does not exist.
 *
 * Person A is the admin of the world and person B a member. The tests share one world and run in order; each
 * ends only the grant it names. The backend follows PDPP_TEST_POSTGRES_URL (SQLite when unset); run the file both ways.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { forPostgres, sqlAll } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world?.close();
});

async function revoke(grantId: string, bearer: string): Promise<{ body: unknown; status: number }> {
	const response = await fetch(`${world.asUrl}/grants/${encodeURIComponent(grantId)}/revoke`, {
		headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
		method: "POST",
	});
	const text = await response.text();
	return { body: text ? JSON.parse(text) : null, status: response.status };
}

async function sqlWrite(sql: string, params: unknown[]): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(forPostgres(sql), params);
	else getDb().prepare(sql).run(...params);
}

async function statusOf(grantId: string): Promise<string | undefined> {
	return (await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;
}

async function appCanRead(person: "A" | "B"): Promise<boolean> {
	const { app, connectionId } = world.people[person];
	const response = await fetch(
		`${world.rsUrl}/v1/streams/messages/records?connection_id=${encodeURIComponent(connectionId)}&limit=1`,
		{ headers: { Authorization: `Bearer ${app.accessToken}` } },
	);
	await response.arrayBuffer();
	return response.status === 200;
}

test("a member's owner bearer cannot end the admin's app access", async () => {
	const { A, B } = world.people;
	assert.equal(await appCanRead("A"), true, "control: the app reads before the attempt");
	const refused = await revoke(A.app.grantId, B.ownerToken);
	assert.equal(refused.status, 403, JSON.stringify(refused.body));
	assert.equal(await statusOf(A.app.grantId), "active");
	assert.equal(await appCanRead("A"), true, "the app still reads");
	const absent = await revoke("grant_that_does_not_exist", B.ownerToken);
	assert.equal(absent.status, 403);
	const shape = (body: unknown) => {
		const { code, message, type } = (body as { error: Record<string, unknown> }).error;
		return { code, message, type };
	};
	assert.deepEqual(shape(absent.body), shape(refused.body), "a grant that does not exist answers the same");
});

test("the admin's owner bearer ends a member's app access", async () => {
	const { A, B } = world.people;
	const extra = "grant_of_b_for_the_admin_to_end";
	await sqlWrite(
		"INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, 'extra-app', '{}', 'continuous', '2026-01-01')",
		[extra, B.subject],
	);
	const ended = await revoke(extra, A.ownerToken);
	assert.equal(ended.status, 200, JSON.stringify(ended.body));
	assert.equal(await statusOf(extra), "revoked");
	assert.equal(await statusOf(B.app.grantId), "active", "no other grant of B changed");
	assert.equal(await statusOf(A.app.grantId), "active");
});

test("a member's owner bearer ends the member's own app access", async () => {
	const { A, B } = world.people;
	const ended = await revoke(B.app.grantId, B.ownerToken);
	assert.equal(ended.status, 200, JSON.stringify(ended.body));
	assert.equal(await statusOf(B.app.grantId), "revoked");
	assert.equal(await appCanRead("B"), false);
	assert.equal(await statusOf(A.app.grantId), "active");
});
