// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The sign-in name rule with two people on the install: a name is always
 * asked for, a missing or unknown name never signs anyone in, and the
 * owner's correct password cannot be used without the owner's name. The way
 * back in for a locked-out admin is the server command, not the sign-in
 * page. Also: a removed person's sessions stop at once, pairing codes belong
 * to the person who made them, and one recovery code works once even when
 * two people send it together. Runs on whichever backend the runner supplies.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { resetAdminPassword, AdminResetRefusedError } from "../server/people-admin-reset.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createOwnerPasswordVerifierStore } from "../server/stores/owner-password-verifier-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;
// Pairing writes the server's identity file under PDPP_DATA_DIR; keep it out of the working tree.
const identityDir = mkdtempSync(join(tmpdir(), "pdpp-name-rule-identity-"));
process.env.PDPP_DATA_DIR = identityDir;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world.close();
	rmSync(identityDir, { force: true, recursive: true });
});

interface Attempt {
	alert: string;
	body: string;
	contentType: string | null;
	setsSession: boolean;
	status: number;
}

async function attempt(signInName: string | undefined, password: string): Promise<Attempt> {
	const response = await fetch(`${world.asUrl}/owner/login`, {
		body: JSON.stringify(signInName === undefined ? { password } : { password, signInName }),
		headers: { Accept: "text/html", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	const body = await response.text();
	return {
		alert: /role="alert">([^<]*)</u.exec(body)?.[1] ?? "",
		body,
		contentType: response.headers.get("content-type"),
		setsSession: response.headers
			.getSetCookie()
			.some((entry) => entry.startsWith("pdpp_owner_session=")),
		status: response.status,
	};
}

async function sql(text: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(
			text.replace(/\?/gu, () => `$${++index}`),
			params,
		);
		return;
	}
	getDb()
		.prepare(text)
		.run(...params);
}

/** A GET and a POST as this cookie, named so the access manifest sees the asserted request. */
const get = (cookie: string, path: string) => send(cookie, path);
const post = (cookie: string, path: string, json: Record<string, unknown>) => send(cookie, path, json);

async function send(cookie: string, path: string, json?: Record<string, unknown>) {
	const response = await fetch(`${world.asUrl}${path}`, {
		headers: {
			Accept: "application/json",
			...(json === undefined ? {} : { "Content-Type": "application/json" }),
			Cookie: cookie,
		},
		method: json === undefined ? "GET" : "POST",
		redirect: "manual",
		...(json === undefined ? {} : { body: JSON.stringify(json) }),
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

test("two people: no name with the owner's correct password is refused and gives no session", async () => {
	const nameless = await attempt(undefined, OWNER_PASSWORD);
	const empty = await attempt("", OWNER_PASSWORD);
	const blank = await attempt("   ", OWNER_PASSWORD);
	for (const reply of [nameless, empty, blank]) {
		assert.equal(reply.status, 401);
		assert.equal(reply.setsSession, false, "no session cookie is issued");
	}
});

test("two people: an unknown name with the owner's correct password looks exactly like a wrong password", async () => {
	const wrong = await attempt(SIGN_IN_NAMES.A, "this is not the password");
	const unknown = await attempt("nobody-here", OWNER_PASSWORD);
	const swapped = await attempt(SIGN_IN_NAMES.B, OWNER_PASSWORD);
	assert.equal(unknown.setsSession, false);
	assert.equal(unknown.status, wrong.status);
	assert.equal(unknown.contentType, wrong.contentType);
	assert.equal(unknown.alert, wrong.alert, "the same words");
	assert.ok(wrong.alert.length > 0);
	assert.equal(swapped.status, wrong.status);
	assert.equal(swapped.alert, wrong.alert);
	// Whole pages match once the one-off page token is taken out.
	const plain = (page: string) => page.replace(/value="[^"]*"/gu, 'value=""');
	assert.equal(plain(unknown.body), plain(wrong.body), "the same page, not only the same words");
});

test("two people: each signs in with their own name and password", async () => {
	assert.equal((await attempt(SIGN_IN_NAMES.A, OWNER_PASSWORD)).setsSession, true);
	assert.equal((await attempt(SIGN_IN_NAMES.B, B_PASSWORD)).setsSession, true);
});

test("a server command, not the sign-in page, is the way back in for a locked-out admin", async () => {
	const people = createPeopleStore();
	const passwordStore = createOwnerPasswordVerifierStore();
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);

	// A person who is not an admin cannot be reset this way.
	await assert.rejects(
		resetAdminPassword({
			installOwnerSubjectId: world.people.A.subject,
			newPassword: "reset password that b must not get",
			passwordStore,
			people,
			signInName: SIGN_IN_NAMES.B,
		}),
		(error: unknown) => error instanceof AdminResetRefusedError && error.reason === "not_admin",
	);
	await assert.rejects(
		resetAdminPassword({
			installOwnerSubjectId: world.people.A.subject,
			newPassword: "reset password for nobody",
			passwordStore,
			people,
			signInName: "nobody-here",
		}),
		(error: unknown) => error instanceof AdminResetRefusedError && error.reason === "unknown_person",
	);
	assert.equal((await send(bCookie, "/owner/sessions")).status, 200, "B was not touched");
	assert.equal((await attempt(SIGN_IN_NAMES.B, B_PASSWORD)).setsSession, true);

	// The admin can: by name, and only that admin's sign-ins end.
	await resetAdminPassword({
		installOwnerSubjectId: world.people.A.subject,
		newPassword: "the admin's new password after reset",
		passwordStore,
		people,
		signInName: SIGN_IN_NAMES.A,
	});
	assert.equal((await send(aCookie, "/owner/sessions")).status, 401, "A's old sign-in ended");
	assert.equal((await send(bCookie, "/owner/sessions")).status, 200, "B's sign-in is untouched");
	assert.equal((await attempt(SIGN_IN_NAMES.A, OWNER_PASSWORD)).setsSession, false);
	assert.equal(
		(await attempt(SIGN_IN_NAMES.A, "the admin's new password after reset")).setsSession,
		true,
	);
	// Put A's password back for the rest of the file.
	await resetAdminPassword({
		installOwnerSubjectId: world.people.A.subject,
		newPassword: OWNER_PASSWORD,
		passwordStore,
		people,
		signInName: SIGN_IN_NAMES.A,
	});
});

test("the server command refuses an admin who has been removed", async () => {
	const people = createPeopleStore();
	const passwordStore = createOwnerPasswordVerifierStore();
	await sql("UPDATE people SET is_admin = 1, removed_at = ? WHERE subject_id = ?", [
		Math.floor(Date.now() / 1000),
		world.people.B.subject,
	]);
	try {
		await assert.rejects(
			resetAdminPassword({
				installOwnerSubjectId: world.people.A.subject,
				newPassword: "reset password for a removed admin",
				passwordStore,
				people,
				signInName: SIGN_IN_NAMES.B,
			}),
			(error: unknown) => error instanceof AdminResetRefusedError && error.reason === "unknown_person",
		);
	} finally {
		await sql("UPDATE people SET is_admin = 0, removed_at = NULL WHERE subject_id = ?", [world.people.B.subject]);
	}
	assert.equal((await attempt(SIGN_IN_NAMES.B, B_PASSWORD)).setsSession, true, "B's password was not changed");
});

test("a pairing code belongs to the person who made it", async () => {
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const made = await send(aCookie, "/owner/desktop-pairings", {});
	assert.equal(made.status, 201, JSON.stringify(made.body));
	const code = (made.body as { code?: string }).code;
	assert.equal(typeof code, "string");

	const redeemed = await send("", "/owner/desktop-pairings/redeem", { code });
	assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
	const session = (redeemed.body as { session?: string }).session;
	assert.equal(typeof session, "string");

	// The new session is A's: it lists A's devices and not B's.
	const cookieName = "pdpp_owner_session";
	const asNew = await send(`${cookieName}=${session}`, "/owner/sessions");
	assert.equal(asNew.status, 200);
	const forB = await send(bCookie, "/owner/sessions");
	const idsNew = new Set((asNew.body as { sessions: { id: string }[] }).sessions.map((row) => row.id));
	const idsOfB = (forB.body as { sessions: { id: string }[] }).sessions.map((row) => row.id);
	assert.ok(idsOfB.length > 0, "B has a session to look for");
	assert.ok(!idsOfB.some((id) => idsNew.has(id)), "the paired session shows none of B's devices");
	// Same code twice gives nothing the second time.
	assert.equal((await send("", "/owner/desktop-pairings/redeem", { code })).status, 401);

	// B acts against A's code: redeemed with B's own session on the request, it is still A's session, listing A's
	// devices and none of B's.
	const second = await send(aCookie, "/owner/desktop-pairings", {});
	assert.equal(second.status, 201, JSON.stringify(second.body));
	const viaB = await send(bCookie, "/owner/desktop-pairings/redeem", { code: (second.body as { code?: string }).code });
	assert.equal(viaB.status, 200, JSON.stringify(viaB.body));
	const asViaB = await send(`${cookieName}=${(viaB.body as { session: string }).session}`, "/owner/sessions");
	assert.equal(asViaB.status, 200);
	const idsViaB = new Set((asViaB.body as { sessions: { id: string }[] }).sessions.map((row) => row.id));
	const bOwn = (forB.body as { sessions: { id: string }[] }).sessions;
	assert.ok(bOwn.length > 0, "control: B has a session of their own to look for");
	assert.ok(!bOwn.some((row) => idsViaB.has(row.id)), "a code A made, redeemed under B's sign-in, shows none of B's devices");
	const forA = await send(aCookie, "/owner/sessions");
	const aOwn = (forA.body as { sessions: { id: string }[] }).sessions;
	assert.ok(aOwn.length > 0, "control: A has a session of their own to look for");
	assert.ok(aOwn.every((row) => idsViaB.has(row.id)), "and it shows A's own devices");
});

test("a pairing code made by a person who has since been removed gives no session", async () => {
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const made = await send(bCookie, "/owner/desktop-pairings", {});
	assert.equal(made.status, 201);
	const code = (made.body as { code?: string }).code;
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [
		Math.floor(Date.now() / 1000),
		world.people.B.subject,
	]);
	try {
		const reply = await send("", "/owner/desktop-pairings/redeem", { code });
		assert.notEqual(reply.status, 200);
		assert.equal(
			(reply.body as { session?: unknown } | null)?.session,
			undefined,
			"no session id in the answer",
		);
	} finally {
		await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", [world.people.B.subject]);
	}
});

test("a removed person's sessions and sign-in stop at once, and nobody else's do", async () => {
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	assert.equal((await send(bCookie, "/owner/sessions")).status, 200);
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [
		Math.floor(Date.now() / 1000),
		world.people.B.subject,
	]);
	try {
		assert.equal((await send(bCookie, "/owner/sessions")).status, 401, "B's open session is refused");
		assert.equal(
			(await send(bCookie, "/owner/sessions/revoke-all", {})).status,
			401,
			"and cannot act",
		);
		const login = await attempt(SIGN_IN_NAMES.B, B_PASSWORD);
		assert.equal(login.status, 401);
		assert.equal(login.setsSession, false, "B cannot sign in again");
		assert.equal((await send(aCookie, "/owner/sessions")).status, 200, "A is untouched");
	} finally {
		await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", [world.people.B.subject]);
	}
});

/** Every row of the person's, read straight from the database and hashed, to show a request left them alone. */
async function rowsOf(subject: string): Promise<unknown> {
	const db = openPersonalDb(world.backend);
	return await hashPersonRows(db, await readSchema(db), subject);
}

// Going back to the service's name acts only on the signed-in person, whoever the request names.
// Runs before the recovery test below, which changes B's password.
test("AS POST /owner/me/name/use-service", async () => {
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	// B is linked to the active service, which calls them Bee Service; B's shown name is their own.
	await sql("UPDATE people SET name = 'Bee Typed', name_source = 'typed' WHERE subject_id = ?", [world.people.B.subject]);
	await sql(
		"INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('active', 'rev-1', 'https://sign-in.example.test', 'client-1', 'Household') ON CONFLICT(slot) DO NOTHING",
	);
	const [b] = await createPeopleStore().list().then((people) => people.filter((person) => person.subjectId === world.people.B.subject));
	assert.ok(b);
	await sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id, name) VALUES ('https://sign-in.example.test', 'sub-b', ?, 'client-1', 'Bee Service') ON CONFLICT(issuer, oidc_subject) DO UPDATE SET name = excluded.name",
		[b.personId],
	);
	// A asks, naming B in the body: A has no service name, and B is untouched.
	const bRows = await rowsOf(world.people.B.subject);
	const asA = await post(aCookie, "/owner/me/name/use-service", { personId: b.personId, subjectId: world.people.B.subject });
	assert.equal(asA.status, 409, JSON.stringify(asA.body));
	assert.equal((await createPeopleStore().findBySubject(world.people.B.subject))?.name, "Bee Typed");
	assert.deepEqual(await rowsOf(world.people.B.subject), bRows, "none of B's rows changed");
	// B asks for themself: their name goes back to the service's.
	const asB = await post(bCookie, "/owner/me/name/use-service", {});
	assert.equal(asB.status, 204, JSON.stringify(asB.body));
	const after = await createPeopleStore().findBySubject(world.people.B.subject);
	assert.equal(after?.name, "Bee Service");
	assert.equal(after?.nameSource, "provider");
});

// The name read takes no person id, so each person sees only their own name, and reading changes nothing.
test("AS GET /owner/me/name", async () => {
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const a = await createPeopleStore().findBySubject(world.people.A.subject);
	const b = await createPeopleStore().findBySubject(world.people.B.subject);
	assert.ok(a && b && a.name !== b.name);
	const [aRows, bRows] = [await rowsOf(world.people.A.subject), await rowsOf(world.people.B.subject)];
	const asA = await get(aCookie, "/owner/me/name");
	assert.equal(asA.status, 200, JSON.stringify(asA.body));
	assert.equal((asA.body as { object?: string }).object, "own_name");
	assert.ok(!JSON.stringify(asA.body).includes(b.name), "nothing of B's in A's answer");
	const asB = await get(bCookie, "/owner/me/name");
	assert.equal(asB.status, 200, JSON.stringify(asB.body));
	assert.equal((asB.body as { name?: string }).name, b.name);
	assert.ok(!JSON.stringify(asB.body).includes(a.name), "nothing of A's in B's answer");
	assert.equal((await get("", "/owner/me/name")).status, 401, "no session sees nothing");
	assert.deepEqual(await rowsOf(world.people.A.subject), aRows);
	assert.deepEqual(await rowsOf(world.people.B.subject), bRows);
});

test("a person reads only their own name and picture, and an admin reads anyone's picture", async () => {
	const aCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const people = await createPeopleStore().list();
	const a = people.find((person) => person.subjectId === world.people.A.subject);
	const b = people.find((person) => person.subjectId === world.people.B.subject);
	assert.ok(a && b);
	// The name read takes no person id: B sees B's own name and service name, never A's.
	const bName = await get(bCookie, "/owner/me/name");
	assert.equal(bName.status, 200, JSON.stringify(bName.body));
	assert.equal((bName.body as { name?: string }).name, b.name);
	const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
	await sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id, picture_url, picture_content_type, picture_base64) VALUES ('https://sign-in.example.test', 'sub-a', ?, 'client-1', 'https://pictures.example.test/a.png', 'image/png', ?) ON CONFLICT(issuer, oidc_subject) DO UPDATE SET picture_content_type = excluded.picture_content_type, picture_base64 = excluded.picture_base64",
		[a.personId, png],
	);
	await sql(
		"UPDATE people_oidc_identities SET picture_content_type = 'image/png', picture_base64 = ? WHERE oidc_subject = 'sub-b'",
		[png],
	);
	// B, who is not an admin, cannot see A's picture: the answer is the same as for a person with none.
	const bSeesA = await get(bCookie, `/owner/people/${a.personId}/picture`);
	assert.equal(bSeesA.status, 404);
	assert.equal((await get(bCookie, `/owner/people/${b.personId}/picture`)).status, 200, "B sees their own picture");
	assert.equal((await get(aCookie, `/owner/people/${b.personId}/picture`)).status, 200, "the admin sees B's picture");
	assert.equal((await get("", `/owner/people/${a.personId}/picture`)).status, 401, "no session sees nothing");
});

test("one recovery code sent twice at once works exactly once", async () => {
	const bCookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
	const made = await send(bCookie, "/owner/recovery-code", { currentPassword: B_PASSWORD });
	const code = (made.body as { recoveryCode?: string }).recoveryCode;
	assert.equal(typeof code, "string");
	const sendRecover = (newPassword: string) =>
		send("", "/owner/recover", { newPassword, recoveryCode: code, signInName: SIGN_IN_NAMES.B });
	const [first, second] = await Promise.all([
		sendRecover("first concurrent recovery password"),
		sendRecover("second concurrent recovery password"),
	]);
	const statuses = [first.status, second.status].sort();
	assert.deepEqual(statuses, [200, 401], "one wins, the other is refused");
	const winnerPassword =
		first.status === 200
			? "first concurrent recovery password"
			: "second concurrent recovery password";
	const loserPassword =
		first.status === 200
			? "second concurrent recovery password"
			: "first concurrent recovery password";
	assert.equal((await attempt(SIGN_IN_NAMES.B, winnerPassword)).setsSession, true);
	assert.equal((await attempt(SIGN_IN_NAMES.B, loserPassword)).setsSession, false);
});
