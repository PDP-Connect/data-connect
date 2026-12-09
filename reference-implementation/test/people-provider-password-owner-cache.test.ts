// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An owner who signs in only through the sign-in service has no password of any kind: no environment password and no
 * stored one. A member who joined through the service and then sets a first password there must get a password for
 * that member alone. The install owner's own password check must not take it (server/owner-auth.ts: the
 * install-owner password cache is written only when the person whose password changed is the install owner).
 */

import assert from "node:assert/strict";

import { eachBackend } from "./helpers/people/both-backends.ts";
import { cookieOf, SESSION_COOKIE, withProviderWorld } from "./helpers/people/provider-world.ts";

const MAYA_PASSWORD = "a first password for a service person";
/** The admin's sign-in name: the first-invite check in withProviderWorld names the admin "Sam". */
const OWNER_SIGN_IN_NAME = "sam";

async function passwordSignIn(origin: string, signInName: string, password: string): Promise<{ session: string | undefined; status: number }> {
	const response = await fetch(`${origin}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	return { session: cookieOf(response, SESSION_COOKIE), status: response.status };
}

eachBackend("a member's first password through the sign-in service is not the owner's password", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const owner = await world.people.list().then((people) => people.find((person) => person.signInName === OWNER_SIGN_IN_NAME));
		assert.ok(owner, "the owner has a sign-in name");
		assert.equal(owner.hasVerifier, false, "control: the owner has no stored password");
		assert.equal((await passwordSignIn(world.origin, OWNER_SIGN_IN_NAME, MAYA_PASSWORD)).status, 401, "control: nothing signs in as the owner by password");

		const start = await world.post(
			"/owner/provider/password",
			{ newPassword: MAYA_PASSWORD, confirmPassword: MAYA_PASSWORD, signInName: "maya" },
			maya,
		);
		assert.equal(start.status, 303);
		const own = await world.authorize(start, "maya");
		assert.equal((await world.get(own.callback, `${maya}; ${own.browser}`)).status, 200);

		const asMaya = await passwordSignIn(world.origin, "maya", MAYA_PASSWORD);
		assert.equal(asMaya.status, 302, "Maya signs in with her own password");
		assert.ok(asMaya.session, "Maya gets a session");

		const ownerWithMayasPassword = await passwordSignIn(world.origin, OWNER_SIGN_IN_NAME, MAYA_PASSWORD);
		assert.equal(ownerWithMayasPassword.status, 401, "Maya's password does not sign in as the owner");
		assert.equal(ownerWithMayasPassword.session, undefined, "and gives no session");
		const ownerWithWrong = await passwordSignIn(world.origin, OWNER_SIGN_IN_NAME, "not any password");
		assert.equal(ownerWithWrong.status, 401, "a wrong password still does not sign in as the owner");
		assert.equal((await world.people.list()).find((person) => person.signInName === OWNER_SIGN_IN_NAME)?.hasVerifier, false, "the owner still has no password");
	}, { ownerHasNoPassword: true });
});
