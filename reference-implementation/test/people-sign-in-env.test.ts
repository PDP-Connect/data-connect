// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The install's password comes from the environment (`PDPP_OWNER_PASSWORD`),
 * as it does on a hosted install. That password stays the first admin's, and
 * is still changed outside the app. A second person has a password of their
 * own, kept in the app. Throttling is per sign-in name as well as per address.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { hashRecoveryCode } from "../server/owner-recovery-code.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

async function login(signInName: string, password: string) {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return response.status;
}

async function postJson(
	path: string,
	body: Record<string, unknown>,
	cookie?: string,
) {
	const response = await fetch(`${world.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			...(cookie ? { Cookie: cookie } : {}),
		},
		method: "POST",
		redirect: "manual",
	});
	const text = await response.text();
	return { body: text ? JSON.parse(text) : null, status: response.status };
}

test("the environment password stays the first admin's, with a sign-in name once several people share the install", async () => {
	assert.equal(await login(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302);
	assert.equal(await login(SIGN_IN_NAMES.B, B_PASSWORD), 302);
	assert.equal(await login(SIGN_IN_NAMES.B, OWNER_PASSWORD), 401);
	assert.equal(await login(SIGN_IN_NAMES.A, B_PASSWORD), 401);
});

test("the Forgot password page is the same whether or not anyone has a recovery code", async () => {
	const forgot = async () => (await (await fetch(`${world.asUrl}/owner/recover`, { headers: { Accept: "text/html" } })).text()).replace(/name="_csrf" value="[^"]+"/u, "");
	const people = createPeopleStore();
	const none = await forgot();
	assert.match(none, /name="recoveryCode"/u);
	for (const id of ["A", "B"] as const) {
		await people.setRecoveryCodeHash(world.people[id].subject, hashRecoveryCode(`code-of-${id}`));
		assert.equal(await forgot(), none);
	}
	// The environment password's owner gets a sign-in with theirs, and no new password.
	const wrongPerson = await postJson("/owner/recover", { recoveryCode: "code-of-A", signInName: SIGN_IN_NAMES.B });
	assert.equal(wrongPerson.status, 401);
	const missing = await postJson("/owner/recover", { recoveryCode: "code-of-B", signInName: SIGN_IN_NAMES.B });
	assert.equal(missing.status, 400, "a password kept in the app still needs a new one");
	const used = await postJson("/owner/recover", { newPassword: "ignored, it is not kept in the app", recoveryCode: "code-of-A", signInName: SIGN_IN_NAMES.A });
	assert.deepEqual(used, { body: { object: "owner_recovery_sign_in" }, status: 200 });
	assert.equal(await login(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302);
});

test("a password set in the environment has no recovery code to make in the app, and a wrong one changes nothing", async () => {
	const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const made = await postJson(
		"/owner/recovery-code",
		{ currentPassword: OWNER_PASSWORD },
		cookie,
	);
	assert.equal(made.status, 409);
	const recovered = await postJson("/owner/recover", {
		newPassword: "an attempt to replace the env password",
		recoveryCode: "AAAA-AAAA-AAAA-AAAA-AAAA",
		signInName: SIGN_IN_NAMES.A,
	});
	assert.equal(recovered.status, 401);
	assert.equal(await login(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302);
});

test("a person whose password lives in the app can still make and use a recovery code", async () => {
	const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const made = await postJson(
		"/owner/recovery-code",
		{ currentPassword: B_PASSWORD },
		cookie,
	);
	assert.equal(made.status, 200);
	const recovered = await postJson("/owner/recover", {
		newPassword: "b recovered in an env install",
		recoveryCode: made.body.recoveryCode,
		signInName: SIGN_IN_NAMES.B,
	});
	assert.equal(recovered.status, 200);
	assert.equal(
		await login(SIGN_IN_NAMES.B, "b recovered in an env install"),
		302,
	);
});

test("guesses at one sign-in name are throttled even though each one is fast and from this machine", async () => {
	// Local callers get a generous per-address allowance; a name has the strict
	// one, so a guesser cannot spread attempts over addresses to dodge it.
	const statuses: number[] = [];
	for (let attempt = 0; attempt < 12; attempt += 1) {
		statuses.push(
			await login("somebody-else", `wrong guess number ${attempt}`),
		);
	}
	assert.ok(statuses.includes(429), `statuses: ${statuses.join(",")}`);
	// Another person is not locked out by guesses at that name.
	assert.equal(await login(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302);
});
