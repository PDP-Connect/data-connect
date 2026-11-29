// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Guesses at one person's password are throttled by that person's sign-in
 * name, so spreading them over many addresses does not get around the limit.
 * Each request below comes from a different client address (the tunnel
 * client-address header, honoured only from a loopback peer).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	startPeopleWorld,
} from "./helpers/people/world.ts";

const REMOTE_CEILING = 8;
let world: PeopleWorld;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world.close();
});

async function guess(signInName: string, password: string, address: string) {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			"x-pdpp-owner-login-tunnel-client-ip": address,
		},
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return {
		retryAfter: response.headers.get("retry-after"),
		setsSession: response.headers
			.getSetCookie()
			.some((entry) => entry.startsWith("pdpp_owner_session=")),
		status: response.status,
	};
}

test("wrong guesses at one name from many addresses trip the throttle for that name only", async () => {
	for (let n = 1; n <= REMOTE_CEILING; n += 1) {
		const reply = await guess(SIGN_IN_NAMES.B, `wrong guess ${n}`, `203.0.113.${n}`);
		assert.equal(reply.status, 401, `guess ${n} from its own address is answered, not throttled`);
	}
	const blocked = await guess(SIGN_IN_NAMES.B, "one more wrong guess", "203.0.113.200");
	assert.equal(blocked.status, 429, "a new address does not help: the name is throttled");
	assert.ok(Number(blocked.retryAfter) > 0);

	// Even the right password is held back for the throttled name...
	const right = await guess(SIGN_IN_NAMES.B, B_PASSWORD, "203.0.113.201");
	assert.equal(right.status, 429);
	assert.equal(right.setsSession, false);

	// ...while another person, from yet another address, signs in as usual.
	const other = await guess(SIGN_IN_NAMES.A, OWNER_PASSWORD, "203.0.113.202");
	assert.equal(other.setsSession, true, "A is not throttled by guesses at B");
});
