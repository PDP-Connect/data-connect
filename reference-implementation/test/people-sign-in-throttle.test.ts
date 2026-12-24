// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Guesses at one person's password are throttled by that person's sign-in
 * name, so spreading them over many addresses does not get around the limit.
 * Each request below comes from a different client address (the header the
 * console reports it in, honoured only from a loopback peer).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { CLIENT_ADDRESSES_HEADER } from "../server/request-locality.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	startPeopleWorld,
} from "./helpers/people/world.ts";

const REMOTE_CEILING = 8;
const HOME = "203.0.113.50";
let world: PeopleWorld;
let cookieOfA = "";
let cookieOfB = "";

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
	const first = await guess(SIGN_IN_NAMES.B, B_PASSWORD, HOME);
	assert.match(first.knownBrowser, /; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+$/);
	cookieOfB = pair(first.knownBrowser);
	cookieOfA = pair((await guess(SIGN_IN_NAMES.A, OWNER_PASSWORD, HOME)).knownBrowser);
});

after(async () => {
	await world.close();
});

function pair(setCookie: string): string {
	return setCookie.split(";", 1)[0] ?? "";
}

async function guess(signInName: string, password: string, address: string, cookie = "") {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			...(cookie ? { Cookie: cookie } : {}),
			[CLIENT_ADDRESSES_HEADER]: address,
		},
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return {
		knownBrowser: response.headers.getSetCookie().find((entry) => entry.startsWith("pdpp_known_browser_")) ?? "",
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

test("a browser that signed in before has an allowance of its own for that person", async () => {
	assert.equal((await guess(SIGN_IN_NAMES.B, B_PASSWORD, HOME)).status, 429, "without the cookie the name is throttled");
	const [nameOfA = "", valueOfA = ""] = cookieOfA.split("=");
	const [name = "", value = ""] = cookieOfB.split("=");
	assert.notEqual(name, nameOfA, "people who share a browser keep a cookie each");

	// Only the cookie this server gave for this person counts.
	const [id, issuedAt, signature] = value.split(".");
	for (const cookie of [
		cookieOfA,
		`${name}=${valueOfA}`,
		`${name}=${id}.${Number(issuedAt) + 1}.${signature}`,
		`${name}=${"A".repeat(22)}.${issuedAt}.${signature}`,
		`${name}=${value}x`,
		`${name}=`,
	]) {
		assert.equal((await guess(SIGN_IN_NAMES.B, B_PASSWORD, HOME, cookie)).status, 429, cookie);
	}
	const known = await guess(SIGN_IN_NAMES.B, B_PASSWORD, HOME, `${cookieOfA}; ${cookieOfB}`);
	assert.equal(known.setsSession, true, "the same browser signs in");
	assert.notEqual(pair(known.knownBrowser), cookieOfB, "and gets a new cookie");
});
