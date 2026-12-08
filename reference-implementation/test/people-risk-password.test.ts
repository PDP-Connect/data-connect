// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install, place P5: each person's sign-in password is
 * their own. This runs on its own server because the passwords have to live in
 * the app's own store (an environment-set password cannot be changed from the
 * app). See `people-risks.test.ts` and
 * `helpers/people/known-red.ts`.
 */

import assert from "node:assert/strict";
import { after, before } from "node:test";

import { actAs, personActor } from "./helpers/people/actors.ts";
import {
	peopleTest,
	registerCompletenessCheck,
} from "./helpers/people/known-red.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world.close();
});

async function signIn(
	signInName: string,
	password: string,
): Promise<number> {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	return response.status;
}

// P5. Each person has their own password and signs in as themselves, so a
// password change by B leaves A's password, and A's session, alone.
peopleTest(
	"P5-changing-my-password-does-not-change-another-persons",
	async () => {
		assert.equal(
			await signIn(SIGN_IN_NAMES.A, OWNER_PASSWORD),
			302,
			"set-up: A's password signs A in",
		);
		const NEW_B_PASSWORD = "person-b-chose-this-password";
		const change = await actAs(world, personActor(world, "B")).as(
			"/owner/password/change",
			{
				body: { currentPassword: B_PASSWORD, newPassword: NEW_B_PASSWORD },
				method: "POST",
			},
		);
		assert.equal(
			change.status,
			204,
			"set-up: B's session can change B's password",
		);
		assert.equal(
			await signIn(SIGN_IN_NAMES.A, OWNER_PASSWORD),
			302,
			"A's own password stopped working after B changed theirs",
		);
		assert.equal(
			await signIn(SIGN_IN_NAMES.B, NEW_B_PASSWORD),
			302,
			"B's new password signs B in",
		);
		assert.equal(
			await signIn(SIGN_IN_NAMES.B, B_PASSWORD),
			401,
			"B's old password still signs B in",
		);
		assert.equal(
			await signIn(SIGN_IN_NAMES.B, OWNER_PASSWORD),
			401,
			"A's password signs in as B",
		);
		const aSessions = await actAs(world, personActor(world, "A")).as(
			"/owner/sessions",
		);
		assert.equal(aSessions.status, 200, "A's session survived B's change");
	},
);

registerCompletenessCheck("people-risk-password.test.ts");
