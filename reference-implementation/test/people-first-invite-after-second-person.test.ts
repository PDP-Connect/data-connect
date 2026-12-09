// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Once inviting is allowed it stays allowed, and a second person can only join after that, so the before-invite
 * check never runs on a server that has had a second person. Risk: removing the second person, or something with
 * no owner turning up later, sends the admin back to a check they cannot pass (the case-2 dead end). Oracle: the
 * check answers "allowed" with no ownership verdict and takes nothing, before and after the second person is removed.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => world?.close());

function post(path: string, body: object) {
	return fetch(new URL(path, world.asUrl), {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: world.people.A.sessionCookie },
		method: "POST",
	});
}

test("on a server that has had a second person the check never runs again, even after that person is removed", async () => {
	const people = createPeopleStore();
	assert.ok(await people.readInvitingAllowedAt(), "set-up: inviting is allowed and two people are here");
	const now = "2026-01-01T00:00:00Z";
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_late_loose', NULL, '${now}', '${now}')`);
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_late_stranger', 'a_subject_nobody_knows', '${now}', '${now}')`);
	const b = await people.findBySubject(world.people.B.subject);
	assert.ok(b);
	const signInName = (await people.findBySubject(world.people.A.subject))?.signInName;
	assert.ok(signInName, "set-up: the admin's sign-in name was fixed when the check passed");

	for (const when of ["with the second person here", "after the second person was removed"]) {
		const response = await post("/owner/people/first-invite", { signInName });
		assert.equal(response.status, 200, when);
		const body = (await response.json()) as { claimed: number; invitingAllowed: boolean; ownership: unknown };
		assert.equal(body.invitingAllowed, true, `${when}: inviting stays allowed`);
		assert.equal(body.ownership, null, `${when}: no check ran, so no panel can show`);
		assert.equal(body.claimed, 0, `${when}: nothing is taken`);
		if (when === "with the second person here") {
			const removed = await post(`/owner/people/${b.personId}/access`, { action: "remove" });
			assert.equal(removed.status, 204);
		}
	}
	assert.ok(await people.readInvitingAllowedAt(), "the mark is still there");
});
