// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two-person tests that bind routes the access manifest only claimed
 * (`claimed_not_tested`). Each test acts as one person and checks that
 * nothing of the other person changed, with a control that the action did
 * happen for the person who took it. Routes are written out as literals so
 * `people-access-manifest.test.ts` can bind them.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { B_PASSWORD, type PeopleWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world?.close();
});

const json = { Accept: "application/json", "Content-Type": "application/json" };

test("a member leaving removes only that member: the admin and another member stay signed in, and the only admin is refused", async () => {
	const { A, B } = world.people;
	const people = createPeopleStore();
	await people.createPerson({
		isAdmin: false, name: "Leaver", signInName: "leaver", subjectId: "owner_leaver",
		verifier: await createOwnerPasswordVerifier(B_PASSWORD),
	});
	const leaverCookie = await signInAs(world.asUrl, "leaver", B_PASSWORD);
	const signedIn = async (cookie: string) => {
		const reply = await fetch(`${world.asUrl}/owner/session`, { headers: { Accept: "application/json", Cookie: cookie } });
		await reply.arrayBuffer();
		return reply.status;
	};
	assert.equal(await signedIn(leaverCookie), 204, "control: the member is signed in");
	const left = await fetch(`${world.asUrl}/owner/people/leave`, { method: "POST", body: "{}", headers: { ...json, Cookie: leaverCookie }, redirect: "manual" });
	await left.arrayBuffer();
	assert.equal(left.status, 204, "control: the member's own leave is accepted");
	assert.equal(await signedIn(leaverCookie), 401, "the member who left is signed out");
	assert.equal(await signedIn(A.sessionCookie), 204, "the admin stays signed in");
	assert.equal(await signedIn(B.sessionCookie), 204, "another member stays signed in");
	assert.ok(await people.findBySubject(A.subject), "the admin is still a person");
	assert.ok(await people.findBySubject(B.subject), "the other member is still a person");
	assert.notEqual((await people.findBySubject("owner_leaver"))?.removedAt ?? null, null, "the member who left is removed");
	assert.equal((await people.findBySubject(A.subject))?.removedAt ?? null, null, "the admin is not removed");
	assert.equal((await people.findBySubject(B.subject))?.removedAt ?? null, null, "the other member is not removed");
	// The only admin cannot leave, whatever the member did.
	const refused = await fetch(`${world.asUrl}/owner/people/leave`, { method: "POST", body: "{}", headers: { ...json, Cookie: A.sessionCookie }, redirect: "manual" });
	await refused.arrayBuffer();
	assert.equal(refused.status, 409, "the only admin is refused");
	assert.equal(await signedIn(A.sessionCookie), 204, "and is still signed in");
});
