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

import { sqlAll } from "../server/stores/people-store.ts";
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

test("with several people, the Forgot password page does not offer a recovery code only the environment password's owner holds", async () => {
	// The recovery form refuses the first admin, whose password is the environment's, whatever their row holds.
	// A code stored on that row, beside a verifier, is not a way back in, so the page offers none.
	const forgot = async () => await (await fetch(`${world.asUrl}/owner/recover`, { headers: { Accept: "text/html" } })).text();
	const [a] = await sqlAll<{ person_id: string; verifier_json: unknown }>("SELECT person_id, verifier_json FROM people WHERE sign_in_name = ?", [SIGN_IN_NAMES.A]);
	const [b] = await sqlAll<{ verifier_json: unknown; recovery_code_hash: unknown }>("SELECT verifier_json, recovery_code_hash FROM people WHERE sign_in_name = ?", [SIGN_IN_NAMES.B]);
	assert.ok(a && b && b.verifier_json !== null && b.recovery_code_hash === null, "B has a password of their own and no code yet");
	await sqlAll("UPDATE people SET verifier_json = ?, recovery_code_hash = ? WHERE person_id = ? RETURNING person_id", [
		b.verifier_json, "a-stored-code-hash", a.person_id,
	]);
	try {
		assert.ok(!(await forgot()).includes('name="recoveryCode"'), "a code the recovery form would refuse is not offered");
	} finally {
		await sqlAll("UPDATE people SET verifier_json = ?, recovery_code_hash = NULL WHERE person_id = ? RETURNING person_id", [
			a.verifier_json ?? null, a.person_id,
		]);
	}
});

test("a password set in the environment has no recovery code: it is changed where it was set", async () => {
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
