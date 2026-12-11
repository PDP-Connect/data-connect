// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install: each person signs in as themselves, with
 * their own name and password, and what they do to their own sign-in (devices,
 * password, recovery code) never reaches another person. Runs on the app-managed
 * password world, where every password lives in the app's own store.
 */

import assert from "node:assert/strict";
import { NEW_PASSWORD_TOO_SHORT } from "@pdpp/display/new-password";
import { after, before, test } from "node:test";

import { issueOwnerToken } from "../server/auth.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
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

async function login(signInName: string, password: string) {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	return { body: await response.text(), status: response.status };
}

async function withCookie(
	cookie: string,
	path: string,
	init: RequestInit = {},
) {
	const response = await fetch(`${world.asUrl}${path}`, {
		...init,
		headers: {
			Accept: "application/json",
			...(init.body ? { "Content-Type": "application/json" } : {}),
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

const post = (
	cookie: string,
	path: string,
	body: Record<string, unknown> = {},
) => withCookie(cookie, path, { body: JSON.stringify(body), method: "POST" });

function recoveryCodeOf(body: unknown): string {
	const code = (body as { recoveryCode?: unknown })?.recoveryCode;
	assert.equal(typeof code, "string", "a recovery code is shown");
	return code as string;
}

test("a person signs in with their own name and password, and the session is theirs", async () => {
	const cookieA = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const cookieB = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	// The session lists only the devices of the person it belongs to.
	const asA = (await withCookie(cookieA, "/owner/sessions")).body as {
		sessions: { current: boolean }[];
	};
	const asB = (await withCookie(cookieB, "/owner/sessions")).body as {
		sessions: { current: boolean }[];
	};
	assert.ok(
		asA.sessions.some((s) => s.current),
		"A sees A's own device",
	);
	assert.ok(
		asB.sessions.some((s) => s.current),
		"B sees B's own device",
	);
	const idsA = new Set(asA.sessions.map((s) => (s as { id?: string }).id));
	for (const s of asB.sessions) {
		assert.ok(!idsA.has((s as { id?: string }).id), "B never sees A's devices");
	}
});

test("a wrong password, a wrong name and the other person's password all fail the same way", async () => {
	const wrongPassword = await login(SIGN_IN_NAMES.A, "not the password at all");
	const wrongName = await login("nobody", OWNER_PASSWORD);
	const swapped = await login(SIGN_IN_NAMES.B, OWNER_PASSWORD);
	const noName = await login("", OWNER_PASSWORD);
	for (const attempt of [wrongPassword, wrongName, swapped, noName]) {
		assert.equal(attempt.status, 401);
	}
	const problem = (page: string) =>
		/role="alert">([^<]*)</u.exec(page)?.[1] ?? "";
	assert.ok(problem(wrongPassword.body), "the page says what went wrong");
	assert.equal(
		problem(wrongName.body),
		problem(wrongPassword.body),
		"an unknown name is not revealed",
	);
	assert.equal(problem(swapped.body), problem(wrongPassword.body));
});

test("sign-in names are not case sensitive", async () => {
	const result = await login(SIGN_IN_NAMES.A.toUpperCase(), OWNER_PASSWORD);
	assert.equal(result.status, 302);
});

test("A's session never acts as B, and B's never as A", async () => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const listA = (await a.as("/owner/sessions")).body as {
		sessions: { id: string }[];
	};
	const listB = (await b.as("/owner/sessions")).body as {
		sessions: { id: string }[];
	};
	assert.ok(listA.sessions.length > 0 && listB.sessions.length > 0);
	const idsA = new Set(listA.sessions.map((s) => s.id));
	assert.ok(
		listB.sessions.every((s) => !idsA.has(s.id)),
		"the two people's device lists share nothing",
	);
	// B asking to sign out A's device by A's own device id signs out nothing of A's.
	const target = listA.sessions[0];
	assert.ok(target);
	const attempt = await b.as(`/owner/sessions/${target.id}/revoke`, {
		body: {},
		method: "POST",
	});
	assert.ok([204, 404].includes(attempt.status), `status ${attempt.status}`);
	assert.equal(
		(await a.as("/owner/sessions")).status,
		200,
		"A is still signed in",
	);
});

test("sign out everywhere, and sign out the other devices, only touch the acting person", async () => {
	const a1 = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const a2 = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const b1 = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const b2 = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);

	// Sign out the other devices: B keeps this device, loses b2; A is untouched.
	assert.equal((await post(b1, "/owner/sessions/revoke-others")).status, 204);
	assert.equal((await withCookie(b1, "/owner/sessions")).status, 200);
	assert.equal((await withCookie(b2, "/owner/sessions")).status, 401);
	assert.equal((await withCookie(a1, "/owner/sessions")).status, 200);
	assert.equal((await withCookie(a2, "/owner/sessions")).status, 200);

	// Sign out everywhere: every one of B's devices, none of A's.
	assert.equal((await post(b1, "/owner/sessions/revoke-all")).status, 204);
	assert.equal((await withCookie(b1, "/owner/sessions")).status, 401);
	assert.equal((await withCookie(a1, "/owner/sessions")).status, 200);
	assert.equal((await withCookie(a2, "/owner/sessions")).status, 200);

	// Sign out one device by its id: only that device.
	const listed = (await withCookie(a1, "/owner/sessions")).body as {
		sessions: { current: boolean; id: string }[];
	};
	const other = listed.sessions.find((s) => !s.current);
	assert.ok(other);
	assert.equal(
		(await post(a1, `/owner/sessions/${other.id}/revoke`)).status,
		204,
	);
	assert.equal((await withCookie(a1, "/owner/sessions")).status, 200);
});

test("the forgot-password page says what a new password takes, before anyone types", async () => {
	// The page offers the recovery-code form only once someone here holds a code.
	const b = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	recoveryCodeOf((await post(b, "/owner/recovery-code", { currentPassword: B_PASSWORD })).body);
	const response = await fetch(`${world.asUrl}/owner/recover`, {
		headers: { Accept: "text/html" },
	});
	const html = await response.text();
	assert.equal(response.status, 200, html);
	assert.match(html, /<label for="r-pw">New password<\/label>/);
	assert.match(html, /id="r-pw" type="password" name="newPassword" minlength="15"/);
	assert.match(html, /<span id="r-pw-hint">At least 15 characters\.<\/span><button [^>]*data-show-password="r-pw"[^>]*>Show<\/button>/);
});

test("forgot password turns away a password that is too short with the shared sentence", async () => {
	const tooShort = "short one";
	const recover = await post("", "/owner/recover", { newPassword: tooShort, recoveryCode: "not-a-real-code" });
	assert.equal(recover.status, 400);
	assert.deepEqual(recover.body, { error: { code: "owner_password_too_short", message: NEW_PASSWORD_TOO_SHORT } });
});

test("a recovery code is shown once, works once, replaces itself and ends that person's sessions", async () => {
	const b = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const a = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const aSecond = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);

	// A password is needed to make a code.
	assert.equal(
		(
			await post(b, "/owner/recovery-code", {
				currentPassword: "wrong wrong wrong",
			})
		).status,
		401,
	);
	const first = recoveryCodeOf(
		(await post(b, "/owner/recovery-code", { currentPassword: B_PASSWORD }))
			.body,
	);

	// The code needs the person's name: A's name with B's code gets nowhere.
	const recoveredNewPassword = "recovered password for person b";
	const wrongPerson = await post("", "/owner/recover", {
		newPassword: recoveredNewPassword,
		recoveryCode: first,
		signInName: SIGN_IN_NAMES.A,
	});
	assert.equal(wrongPerson.status, 401);

	const recovered = await post("", "/owner/recover", {
		newPassword: recoveredNewPassword,
		recoveryCode: first,
		signInName: SIGN_IN_NAMES.B,
	});
	assert.equal(recovered.status, 200);
	const second = recoveryCodeOf(recovered.body);
	assert.notEqual(second, first, "a new code replaces the spent one");

	// B's sessions ended; A's did not.
	assert.equal((await withCookie(b, "/owner/sessions")).status, 401);
	assert.equal((await withCookie(a, "/owner/sessions")).status, 200);
	assert.equal((await withCookie(aSecond, "/owner/sessions")).status, 200);

	// B signs in with the new password only.
	assert.equal(
		(await login(SIGN_IN_NAMES.B, recoveredNewPassword)).status,
		302,
	);
	assert.equal((await login(SIGN_IN_NAMES.B, B_PASSWORD)).status, 401);

	// The spent code does not work again; the replacement does.
	const replay = await post("", "/owner/recover", {
		newPassword: "another password for person b",
		recoveryCode: first,
		signInName: SIGN_IN_NAMES.B,
	});
	assert.equal(replay.status, 401);
	assert.equal(
		(await login(SIGN_IN_NAMES.B, recoveredNewPassword)).status,
		302,
	);
	const again = await post("", "/owner/recover", {
		newPassword: "another password for person b",
		recoveryCode: second,
		signInName: SIGN_IN_NAMES.B,
	});
	assert.equal(again.status, 200);
	assert.equal(
		(await login(SIGN_IN_NAMES.B, "another password for person b")).status,
		302,
	);
});

test("a recovery code ends the person's own bearer tokens too, and not another person's", async () => {
	const bToken = await issueOwnerToken(world.people.B.subject, {
		clientId: "pdpp_cli",
	});
	const aToken = world.people.A.ownerToken;
	const status = async (token: string) =>
		(
			await fetch(`${world.rsUrl}/v1/streams`, {
				headers: { Authorization: `Bearer ${token}` },
			})
		).status;
	assert.notEqual(await status(bToken), 401, "set-up: B's owner token works");
	assert.notEqual(await status(aToken), 401, "set-up: A's owner token works");
	const bCookie = await signInAs(
		world.asUrl,
		SIGN_IN_NAMES.B,
		"another password for person b",
	);
	const code = recoveryCodeOf(
		(
			await post(bCookie, "/owner/recovery-code", {
				currentPassword: "another password for person b",
			})
		).body,
	);
	const recovered = await post("", "/owner/recover", {
		newPassword: "yet another password for b",
		recoveryCode: code,
		signInName: SIGN_IN_NAMES.B,
	});
	assert.equal(recovered.status, 200);
	assert.equal(await status(bToken), 401, "B's owner token ended");
	assert.notEqual(await status(aToken), 401, "A's owner token still works");
});

test("a recovery code that is too weak a password or an unknown name does not spend the code", async () => {
	const cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const code = recoveryCodeOf(
		(
			await post(cookie, "/owner/recovery-code", {
				currentPassword: OWNER_PASSWORD,
			})
		).body,
	);
	const tooShort = await post("", "/owner/recover", {
		newPassword: "short",
		recoveryCode: code,
		signInName: SIGN_IN_NAMES.A,
	});
	assert.equal(tooShort.status, 400);
	const unknown = await post("", "/owner/recover", {
		newPassword: "a perfectly fine new password",
		recoveryCode: code,
		signInName: "nobody",
	});
	assert.equal(unknown.status, 401);
	const recovered = await post("", "/owner/recover", {
		newPassword: "a perfectly fine new password",
		recoveryCode: code,
		signInName: SIGN_IN_NAMES.A,
	});
	assert.equal(recovered.status, 200, "the code was still unspent");
});

test("only an admin can run the first-invite check", async () => {
	const cookieB = await signInAs(
		world.asUrl,
		SIGN_IN_NAMES.B,
		"yet another password for b",
	);
	assert.equal(
		(await withCookie(cookieB, "/owner/people/first-invite")).status,
		404,
	);
	assert.equal(
		(
			await post(cookieB, "/owner/people/first-invite", {
				signInName: "mallory",
			})
		).status,
		404,
	);
});
