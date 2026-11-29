// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install, place P5: the sign-in password is one
 * install-wide verifier. This runs on its own server because the password has
 * to live in the app's own store (an environment-set password cannot be
 * changed from the app). See `people-risks.test.ts` and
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
	OWNER_PASSWORD,
	type PeopleWorld,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world.close();
});

async function signIn(password: string): Promise<number> {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	return response.status;
}

// P5. One verifier serves everyone and sign-in mints one configured subject,
// so a password change by B replaces the password A signs in with.
peopleTest(
	"P5-changing-my-password-does-not-change-another-persons",
	async () => {
		assert.equal(
			await signIn(OWNER_PASSWORD),
			302,
			"set-up: the shared password signs in",
		);
		const change = await actAs(world, personActor(world, "B")).as(
			"/owner/password/change",
			{
				body: {
					currentPassword: OWNER_PASSWORD,
					newPassword: "person-b-chose-this-password",
				},
				method: "POST",
			},
		);
		assert.equal(
			change.status,
			204,
			"set-up: B's session can change the password",
		);
		assert.equal(
			await signIn(OWNER_PASSWORD),
			302,
			"A's own password stopped working after B changed theirs (one install-wide verifier)",
		);
	},
);

registerCompletenessCheck("people-risk-password.test.ts");
