// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connection control routes of `/_ref` on an install with two people. Person A
 * holds a valid session and aims it at person B's connection. Each route must
 * answer A about B's connection exactly as it answers A about an id nobody
 * has, and B's connection and every other row B owns must be the same
 * afterwards. The run starts from the real routes; B's extra connections (a
 * revoked one, an unfinished browser enrollment) are written through the same
 * connection store the routes read.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { actAs, type ActorResponse, personActor } from "./helpers/people/actors.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { containsTarget, sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld | undefined;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world?.close();
});

function peopleWorld(): PeopleWorld {
	assert.ok(world, "the two-person world started");
	return world;
}

/** B's connection of a given kind, written through the store the routes read. */
async function seedBConnection(id: string, kind: "revoked" | "enrollment") {
	const { B } = peopleWorld().people;
	const now = new Date().toISOString();
	const revoked = kind === "revoked";
	await createRequestConnectorInstanceStore().upsert({
		connectorId: B.connectorId,
		connectorInstanceId: id,
		createdAt: now,
		displayName: `b ${kind}`,
		ownerSubjectId: B.subject,
		...(revoked ? { revokedAt: now } : {}),
		sourceBinding: revoked
			? { kind: "test_account", label: `${id}@example.invalid` }
			: {
					connector_id: B.connectorId,
					enrollment_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					kind: "browser_enrollment_shell",
				},
		sourceBindingKey: revoked ? `${id}@example.invalid` : `browser_shell_${id}`,
		sourceKind: "account",
		status: revoked ? "revoked" : "draft",
		updatedAt: now,
	});
}

/** The owner of a connection and its status, read from the store. */
async function connectionState(id: string) {
	const row = await createRequestConnectorInstanceStore().get(id);
	return row ? { owner: row.ownerSubjectId, status: row.status } : null;
}

/** A, with a valid session, posts to B's connection and to an id nobody has. */
async function aActsOn(path: (id: string) => string, targetId: string, body?: Record<string, unknown>) {
	const current = peopleWorld();
	const a = actAs(current, personActor(current, "A"));
	const init = { body: body ?? {}, method: "POST" };
	const db = openPersonalDb(current.backend);
	const schema = await readSchema(db);
	const rowsOfB = await hashPersonRows(db, schema, current.people.B.subject);
	const unknownId = unknownTarget(targetId);
	const theirs: ActorResponse = await a.as(path(targetId), init);
	const nobody: ActorResponse = await a.as(path(unknownId), init);
	assert.ok(theirs.status >= 400 && theirs.status < 500, `refused: ${theirs.status} ${theirs.text}`);
	assert.ok(
		sameRefusal(theirs, nobody, [targetId], [unknownId]),
		`B's connection answers like an unknown one:\n${theirs.text}\n${nobody.text}`,
	);
	for (const reply of [theirs, nobody]) {
		assert.equal(containsTarget(reply.text, current.people.B.subject), false, "no B subject in the answer");
	}
	assert.deepEqual(
		changedTables(rowsOfB, await hashPersonRows(db, schema, current.people.B.subject)),
		[],
		"none of B's rows changed",
	);
	return { current, theirs };
}

test("AS POST /_ref/connections/:connectorInstanceId/run", async (t) => {
	const { current } = await aActsOn((id) => `/_ref/connections/${id}/run`, peopleWorld().people.B.connectionId);
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connections/:connectorInstanceId/reset-state", async (t) => {
	const { current } = await aActsOn((id) => `/_ref/connections/${id}/reset-state`, peopleWorld().people.B.connectionId);
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connections/:connectorInstanceId/reactivate", async (t) => {
	const id = "cin_people_b_revoked_react";
	await seedBConnection(id, "revoked");
	const { current } = await aActsOn((target) => `/_ref/connections/${target}/reactivate`, id);
	assert.deepEqual(await connectionState(id), { owner: current.people.B.subject, status: "revoked" });
	// Control: the fixture is valid, so only the person decided the refusal.
	const own = await actAs(current, personActor(current, "B")).as(`/_ref/connections/${id}/reactivate`, {
		body: {},
		method: "POST",
	});
	assert.equal(own.status, 200, own.text);
	assert.equal((await connectionState(id))?.status, "active");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connections/:connectorInstanceId/browser-profile/purge", async (t) => {
	const id = "cin_people_b_revoked_purge";
	await seedBConnection(id, "revoked");
	const { current } = await aActsOn((target) => `/_ref/connections/${target}/browser-profile/purge`, id);
	// Control: the fixture is valid, so only the person decided the refusal.
	const own = await actAs(current, personActor(current, "B")).as(`/_ref/connections/${id}/browser-profile/purge`, {
		body: {},
		method: "POST",
	});
	assert.equal(own.status, 200, own.text);
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connections/:connectorInstanceId/abandon-enrollment", async (t) => {
	const id = "cin_people_b_shell_abandon";
	await seedBConnection(id, "enrollment");
	const { current } = await aActsOn((target) => `/_ref/connections/${target}/abandon-enrollment`, id);
	assert.deepEqual(await connectionState(id), { owner: current.people.B.subject, status: "draft" });
	// Control: the fixture is valid, so only the person decided the refusal.
	const own = await actAs(current, personActor(current, "B")).as(`/_ref/connections/${id}/abandon-enrollment`, {
		body: {},
		method: "POST",
	});
	assert.equal(own.status, 200, own.text);
	assert.equal((await connectionState(id))?.status, "revoked");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});
