// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * With one person and no sign-in name yet, signing in with the password alone
 * still works. That is the install as it was before several people.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { OWNER_PASSWORD, startPeopleWorld } from "./helpers/people/world.ts";

async function attempt(asUrl: string, signInName: string | undefined, password: string) {
	const started = process.hrtime.bigint();
	const response = await fetch(`${asUrl}/owner/login`, {
		body: JSON.stringify(signInName === undefined ? { password } : { password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return {
		micros: Number((process.hrtime.bigint() - started) / 1000n),
		setsSession: response.headers
			.getSetCookie()
			.some((entry) => entry.startsWith("pdpp_owner_session=")),
		status: response.status,
	};
}

test("one person and no name yet: the password alone still signs in", async () => {
	const world = await startPeopleWorld({ soloOwner: true });
	try {
		const reply = await attempt(world.asUrl, undefined, OWNER_PASSWORD);
		assert.equal(reply.status, 302);
		assert.equal(reply.setsSession, true);
		const wrong = await attempt(world.asUrl, undefined, "not the password at all");
		assert.equal(wrong.status, 401);
		assert.equal(wrong.setsSession, false);
	} finally {
		await world.close();
	}
});
