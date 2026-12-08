// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people, one install. B signed in as B tries to reach A's devices, A's
 * app tokens and A's password through every sign-in route that takes an id or
 * acts on "my" sign-ins. Each test names what B receives and then proves A's
 * state is exactly what it was. Runs on whichever backend the runner supplies.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { issueOwnerToken } from "../server/auth.ts";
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
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world.close();
});

interface Reply {
	body: unknown;
	status: number;
}

async function send(
	cookie: string,
	path: string,
	init: RequestInit & { json?: Record<string, unknown> } = {},
): Promise<Reply> {
	const { json, ...rest } = init;
	const response = await fetch(`${world.asUrl}${path}`, {
		...rest,
		...(json === undefined ? {} : { body: JSON.stringify(json) }),
		headers: {
			Accept: "application/json",
			...(json === undefined ? {} : { "Content-Type": "application/json" }),
			Cookie: cookie,
		},
		redirect: "manual",
	});
	const text = await response.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		// Non-JSON body kept as text.
	}
	return { body, status: response.status };
}

const get = (cookie: string, path: string) => send(cookie, path);
const post = (cookie: string, path: string, json: Record<string, unknown> = {}) =>
	send(cookie, path, { json, method: "POST" });

interface Listing {
	bearers: { id: string }[];
	sessions: { current: boolean; id: string }[];
}

async function listing(cookie: string): Promise<Listing> {
	const reply = await get(cookie, "/owner/sessions");
	assert.equal(reply.status, 200);
	return reply.body as Listing;
}

async function loginStatus(signInName: string, password: string) {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	await response.text();
	return response.status;
}

const streamsStatus = async (token: string) =>
	(
		await fetch(`${world.rsUrl}/v1/streams`, {
			headers: { Authorization: `Bearer ${token}` },
		})
	).status;

async function twoPeople() {
	const a = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const a2 = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const b = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	return { a, a2, b };
}

test("B listing devices gets only B's own, and the list shares no id with A's", async () => {
	const { a, b } = await twoPeople();
	const asA = await listing(a);
	const asB = await listing(b);
	const idsA = new Set([...asA.sessions, ...asA.bearers].map((row) => row.id));
	assert.ok(asB.sessions.length > 0);
	for (const row of [...asB.sessions, ...asB.bearers]) {
		assert.ok(!idsA.has(row.id), "B never sees an id of A's");
	}
	assert.ok(asB.sessions.some((row) => row.current));
	assert.deepEqual(await listing(a), asA, "A's own list is unchanged");
});

test("B signing out A's device by its id gets 404, and A's device keeps working", async () => {
	const { a, a2, b } = await twoPeople();
	const before = await listing(a);
	const target = before.sessions.find((row) => !row.current);
	assert.ok(target, "A has a second device");
	const reply = await post(b, `/owner/sessions/${target.id}/revoke`);
	assert.equal(reply.status, 404, "B is told there is no such device");
	assert.equal((await get(a2, "/owner/sessions")).status, 200, "A's other device still works");
	assert.equal((await get(a, "/owner/sessions")).status, 200);
	assert.deepEqual(
		(await listing(a)).sessions.map((row) => row.id).sort(),
		before.sessions.map((row) => row.id).sort(),
		"A's device list is the same ids as before",
	);
});

test("B revoking A's app token by its id gets 404, and A's owner token stays active", async () => {
	const { a, b } = await twoPeople();
	const aToken = await issueOwnerToken(world.people.A.subject, {
		clientId: "pdpp_cli",
	});
	const bearers = (await listing(a)).bearers;
	assert.ok(bearers.length > 0, "set-up: A has an owner token listed");
	const target = bearers[0];
	assert.ok(target);
	assert.notEqual(await streamsStatus(aToken), 401, "set-up: the token works");
	const reply = await post(b, `/owner/bearers/${target.id}/revoke`);
	assert.equal(reply.status, 404);
	assert.notEqual(await streamsStatus(aToken), 401, "A's token still works");
	assert.deepEqual(
		(await listing(a)).bearers.map((row) => row.id).sort(),
		bearers.map((row) => row.id).sort(),
		"A's token list is unchanged",
	);
});

test("B logging out ends only B's session; A's sessions are untouched", async () => {
	const { a, a2, b } = await twoPeople();
	const before = await listing(a);
	assert.equal((await post(b, "/owner/logout")).status < 400, true);
	assert.equal((await get(b, "/owner/sessions")).status, 401, "B is signed out");
	assert.equal((await get(a, "/owner/sessions")).status, 200);
	assert.equal((await get(a2, "/owner/sessions")).status, 200);
	assert.equal((await listing(a)).sessions.length, before.sessions.length);
});

test("B signing out everywhere ends only B's devices", async () => {
	const { a, a2, b } = await twoPeople();
	const b2 = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const before = await listing(a);
	assert.equal((await post(b, "/owner/sessions/revoke-all")).status, 204);
	assert.equal((await get(b, "/owner/sessions")).status, 401);
	assert.equal((await get(b2, "/owner/sessions")).status, 401);
	assert.equal((await get(a, "/owner/sessions")).status, 200);
	assert.equal((await get(a2, "/owner/sessions")).status, 200);
	assert.equal((await listing(a)).sessions.length, before.sessions.length);
});

test("B signing out other devices ends only B's other devices", async () => {
	const { a, a2, b } = await twoPeople();
	const b2 = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const before = await listing(a);
	assert.equal((await post(b, "/owner/sessions/revoke-others")).status, 204);
	assert.equal((await get(b, "/owner/sessions")).status, 200, "B keeps this device");
	assert.equal((await get(b2, "/owner/sessions")).status, 401);
	assert.equal((await get(a, "/owner/sessions")).status, 200);
	assert.equal((await get(a2, "/owner/sessions")).status, 200);
	assert.equal((await listing(a)).sessions.length, before.sessions.length);
});

test("B's password change changes B's password only; A's password and sessions are unchanged", async () => {
	const { a, b } = await twoPeople();
	const before = await listing(a);
	// Giving A's password as B's current password is not a way into A.
	const wrong = await post(b, "/owner/password/change", {
		currentPassword: OWNER_PASSWORD,
		newPassword: "a brand new password for a",
	});
	assert.equal(wrong.status, 401, "B is told the current password is wrong");
	assert.equal(await loginStatus(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302, "A's password still works");
	assert.equal(await loginStatus(SIGN_IN_NAMES.A, "a brand new password for a"), 401);
	assert.equal((await get(a, "/owner/sessions")).status, 200);
	// The checks above signed A in again, so A has more devices, never fewer.
	const nowIds = new Set((await listing(a)).sessions.map((row) => row.id));
	for (const row of before.sessions) assert.ok(nowIds.has(row.id), "none of A's devices ended");

	const own = await post(b, "/owner/password/change", {
		currentPassword: B_PASSWORD,
		newPassword: "the new password for person b",
	});
	assert.ok(own.status < 400, `B changes B's own password (status ${own.status})`);
	assert.equal(await loginStatus(SIGN_IN_NAMES.B, "the new password for person b"), 302);
	assert.equal(await loginStatus(SIGN_IN_NAMES.B, B_PASSWORD), 401);
	assert.equal(await loginStatus(SIGN_IN_NAMES.A, OWNER_PASSWORD), 302, "A is unaffected");
	// Put B's password back for the tests after this one.
	const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, "the new password for person b");
	assert.ok(
		(
			await post(cookie, "/owner/password/change", {
				currentPassword: "the new password for person b",
				newPassword: B_PASSWORD,
			})
		).status < 400,
	);
});

test("B reading the password answer gets B's own, with nothing of A's in it", async () => {
	const { a, b } = await twoPeople();
	const asA = await get(a, "/owner/password");
	const asB = await get(b, "/owner/password");
	assert.equal(asB.status, 200);
	const text = JSON.stringify(asB.body);
	assert.ok(!text.includes(SIGN_IN_NAMES.A));
	assert.ok(!text.includes("owner_local"));
	assert.equal((await get(a, "/owner/password")).status, asA.status, "A's answer is unchanged");
});

test("each person reads only their own signed-in session status", async () => {
	const { a, b } = await twoPeople();
	assert.equal((await get(a, "/owner/session")).status, 204);
	assert.equal((await get(b, "/owner/session")).status, 204);
});

test("the shell shows each signed-in person and the ordinary form signs out this browser", async () => {
	const { a, b } = await twoPeople();
	const otherMemberSession = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const accountPath = "/owner/sessions?view=account";
	async function readAccount(cookie: string, name: string) {
		const response = await fetch(`${world.asUrl}${accountPath}`, {
			headers: { Accept: "application/json", Cookie: cookie },
		});
		assert.equal(response.status, 200);
		assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u);
		const account = await response.json() as { csrfToken?: unknown; name?: unknown; object?: unknown; preferencesScope?: unknown; serverOwner?: unknown; sessionRef?: unknown };
		// A member also learns the admin's name (who runs this server); the admin's own account has no such line.
		assert.deepEqual(
			Object.keys(account).sort(),
			name === "Admin"
				? ["csrfToken", "name", "object", "preferencesScope", "sessionRef"]
				: ["csrfToken", "name", "object", "preferencesScope", "serverOwner", "sessionRef"],
		);
		if (name !== "Admin") assert.equal(account.serverOwner, "Admin");
		assert.equal(account.object, "owner_account");
		assert.equal(account.name, name);
		assert.ok(typeof account.csrfToken === "string" && account.csrfToken.length > 0);
		assert.ok(typeof account.preferencesScope === "string" && account.preferencesScope.length > 0);
		const csrfCookie = response.headers.getSetCookie()
			.find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0];
		assert.ok(csrfCookie, "the account form and cookie use the same CSRF pair");
		assert.ok(typeof account.sessionRef === "string" && account.sessionRef.length > 0);
		return { csrfCookie, token: account.csrfToken, preferencesScope: account.preferencesScope, sessionRef: account.sessionRef };
	}

	const admin = await readAccount(a, "Admin");
	const { csrfCookie, token, preferencesScope, sessionRef } = await readAccount(b, "B");
	assert.notEqual(preferencesScope, admin.preferencesScope, "each person has a separate browser preferences scope");
	const signOut = await fetch(`${world.asUrl}/owner/logout`, {
		body: new URLSearchParams({ _csrf: token, session_ref: sessionRef }),
		headers: { Accept: "text/html", Cookie: `${b}; ${csrfCookie}` },
		method: "POST",
		redirect: "manual",
	});
	assert.equal(signOut.status, 302);
	assert.equal(signOut.headers.get("location"), "/owner/login");
	assert.ok(signOut.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session=;")));
	assert.ok(signOut.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_csrf=;")));
	assert.equal((await get("", accountPath)).status, 401);
	assert.equal((await get(b, accountPath)).status, 401);
	assert.equal((await readAccount(a, "Admin")).preferencesScope, admin.preferencesScope);
	assert.equal((await readAccount(otherMemberSession, "B")).preferencesScope, preferencesScope, "B’s other session keeps the same preferences scope");
});

test("each person creates a separate desktop pairing", async () => {
	const { a, b } = await twoPeople();
	const pairingA = await post(a, "/owner/desktop-pairings");
	const pairingB = await post(b, "/owner/desktop-pairings");
	assert.equal(pairingA.status, 201);
	assert.equal(pairingB.status, 201);
	assert.notEqual(
		(pairingA.body as { code: string }).code,
		(pairingB.body as { code: string }).code,
		"one person's pairing code is not reused for another person",
	);
});

test("Today preferences read and save only the signed-in person's own choices", async () => {
	const { A, B } = world.people;
	// Password rotation in this suite revokes previously issued owner tokens.
	const credentials = await Promise.all([A, B].map(async (person) => ({
		person,
		token: await issueOwnerToken(person.subject, { clientId: "pdpp_cli" }),
	})));
	const request = (token: string, method: "GET" | "POST", json?: Record<string, unknown>) =>
		fetch(`${world.rsUrl}/v1/owner/show-on-today`, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				...(json ? { "Content-Type": "application/json" } : {}),
			},
			...(json ? { body: JSON.stringify(json) } : {}),
		});
	for (const { person, token } of credentials) {
		const data = { connectionId: person.connectionId, stream: "records", show: false };
		const response = await request(token, "POST", data);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { data, object: "show_on_today_preference" });
	}
	for (const { person, token } of credentials) {
		const response = await request(token, "GET");
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), {
			data: [{ connectionId: person.connectionId, stream: "records" }],
			object: "show_on_today_preferences",
		});
	}
});

test("both people register, list, remove and test only their own browser push", async () => {
	const { a, b } = await twoPeople();
	const browserA = "https://push.example.invalid/sub/people-regression-a";
	const browserB = "https://push.example.invalid/sub/people-regression-b";
	const pushPath = "/_ref/web-push/subscriptions";
	const responseHas = async (cookie: string, endpoint: string) => {
		const listed = await get(cookie, pushPath);
		assert.equal(listed.status, 200);
		return (listed.body as { data: { endpoint: string }[] }).data.some((row) => row.endpoint === endpoint);
	};
	for (const [cookie, endpoint] of [[a, browserA], [b, browserB]] as const) {
		const saved = await post(cookie, pushPath, {
			platform: "test",
			subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } },
		});
		assert.equal(saved.status, 201);
		assert.equal((saved.body as { subscription: { endpoint: string } }).subscription.endpoint, endpoint);
	}
	assert.equal(await responseHas(a, browserA), true);
	assert.equal(await responseHas(b, browserB), true);
	assert.equal(await responseHas(a, browserB), false);
	assert.equal(await responseHas(b, browserA), false);
	for (const [cookie, endpoint] of [[a, browserA], [b, browserB]] as const) {
		const removed = await send(cookie, pushPath, { method: "DELETE", json: { endpoint } });
		assert.equal(removed.status, 200);
		assert.equal((removed.body as { deleted: boolean }).deleted, true);
		assert.equal(await responseHas(cookie, endpoint), false);
	}
	// Remove the world fixtures before Ping, so this test never contacts a service.
	for (const [cookie, person] of [[a, world.people.A], [b, world.people.B]] as const) {
		const removed = await send(cookie, pushPath, { method: "DELETE", json: { endpoint: person.pushEndpoint } });
		assert.equal(removed.status, 200);
		const listed = await get(cookie, pushPath);
		assert.equal(listed.status, 200);
		assert.deepEqual((listed.body as { data: unknown[] }).data, []);
	}
	for (const cookie of [a, b]) {
		const ping = await post(cookie, "/_ref/web-push/test");
		assert.equal(ping.status, 200);
		assert.equal((ping.body as { attempted: number }).attempted, 0);
	}
});
