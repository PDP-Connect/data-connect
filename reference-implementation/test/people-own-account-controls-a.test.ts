// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Own account, part one: signing in, being admitted, and ending sessions. Person A makes each request with A's own
 * session; person B owns the state that must not move. Each test names what A receives and then reads B's stored
 * sessions, tokens and sign-in rows to show they are exactly what they were.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";

import { OWNER_BEARER_CACHE_ID_HEADER } from "../server/owner-session-constants.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../server/owner-session.ts";
import { actAs, type ActorResponse, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	type PersonId,
	SIGN_IN_NAMES,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

const PASSWORDS: Record<PersonId, string> = { A: OWNER_PASSWORD, B: B_PASSWORD };

let world: PeopleWorld | undefined;

before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true });
});

after(async () => {
	await world?.close();
});

function current(): PeopleWorld {
	assert.ok(world, "the two-person world started");
	return world;
}

/** A new browser session for one person, made through the real sign-in route. */
async function newSession(id: PersonId): Promise<string> {
	return await signInAs(current().asUrl, SIGN_IN_NAMES[id], PASSWORDS[id]);
}

/** Person A's own request, sent with the given browser session instead of the world's shared one. */
function asA(path: string, cookie: string, init: { body?: Record<string, unknown>; headers?: Record<string, string>; method?: string } = {}) {
	const w = current();
	return actAs(w, personActor(w, "A")).as(path, { ...init, headers: { Cookie: cookie, ...init.headers } });
}

async function sessionStatus(cookie: string): Promise<number> {
	return (await sendActorRequest(current().asUrl, "/owner/session", { Cookie: cookie })).status;
}

async function liveSessions(db: PersonalDb, subject: string): Promise<number> {
	const rows = await db.all("SELECT COUNT(*) AS n FROM owner_sessions WHERE subject_id = ? AND revoked_at IS NULL", [subject]);
	return Number(rows[0]?.n);
}

/** B's stored rows, read from the database and not from any route. */
async function rowsOfB(db: PersonalDb) {
	const w = current();
	return await hashPersonRows(db, await readSchema(db), w.people.B.subject);
}

function publicBearerId(token: string): string {
	return `tok_${createHash("sha256").update(token).digest("base64url")}`;
}

async function mintConsoleBearer(cookie: string): Promise<string> {
	const reply = await sendActorRequest(current().asUrl, "/oauth/owner_bearer", { Cookie: cookie }, {
		body: { client_id: "dataconnect-console" },
		method: "POST",
	});
	assert.equal(reply.status, 200, "a signed-in session gets its console bearer");
	const token = (reply.body as { access_token?: unknown }).access_token;
	assert.equal(typeof token, "string");
	return token as string;
}

test("AS GET /owner/session", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const a = await newSession("A");
	const b = await newSession("B");
	const aBearer = publicBearerId(await mintConsoleBearer(a));
	const bBearer = publicBearerId(await mintConsoleBearer(b));
	const rowsBefore = await rowsOfB(db);

	const echoed = (reply: ActorResponse) => reply.headers.get(OWNER_BEARER_CACHE_ID_HEADER);
	const own = await asA("/owner/session", a, { headers: { [OWNER_BEARER_CACHE_ID_HEADER]: aBearer } });
	assert.equal(own.status, 204);
	assert.equal(echoed(own), aBearer, "A is told their own console bearer is still current");

	// A names B's console bearer: A is admitted, but the answer never confirms a bearer that belongs to B.
	const aboutB = await asA("/owner/session", a, { headers: { [OWNER_BEARER_CACHE_ID_HEADER]: bBearer } });
	assert.equal(aboutB.status, 204);
	assert.equal(echoed(aboutB), null, "B's bearer is not confirmed to A");
	assert.equal(aboutB.text, "");

	// B's session has the same two answers the other way round, so the refusal is by person and not by who asks first.
	const asB = await sendActorRequest(w.asUrl, "/owner/session", { Cookie: b }, { headers: { [OWNER_BEARER_CACHE_ID_HEADER]: aBearer } });
	assert.equal(asB.status, 204);
	assert.equal(echoed(asB), null, "A's bearer is not confirmed to B");

	assert.equal((await sendActorRequest(w.asUrl, "/owner/session", {})).status, 401, "no session is not admitted");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
});

test("AS POST /owner/logout", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a1, a2, b1, b2] = [await newSession("A"), await newSession("A"), await newSession("B"), await newSession("B")];
	const aLive = await liveSessions(db, w.people.A.subject);
	const bLive = await liveSessions(db, w.people.B.subject);
	const rowsBefore = await rowsOfB(db);

	const out = await asA("/owner/logout", a1, { body: {}, method: "POST" });
	assert.equal(out.status, 204);
	assert.equal(out.text, "");
	assert.equal(await liveSessions(db, w.people.A.subject), aLive - 1, "exactly one of A's sessions ended");
	assert.equal(await liveSessions(db, w.people.B.subject), bLive, "none of B's sessions ended");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal(await sessionStatus(a1), 401, "the session A signed out is gone");
	assert.equal(await sessionStatus(a2), 204, "A's other session still works");
	assert.equal(await sessionStatus(b1), 204);
	assert.equal(await sessionStatus(b2), 204);
});

test("AS POST /owner/sessions/revoke-all", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a1, a2, b1, b2] = [await newSession("A"), await newSession("A"), await newSession("B"), await newSession("B")];
	const bLive = await liveSessions(db, w.people.B.subject);
	const rowsBefore = await rowsOfB(db);

	const reply = await asA("/owner/sessions/revoke-all", a1, { body: {}, method: "POST" });
	assert.equal(reply.status, 204);
	assert.equal(reply.text, "");
	assert.equal(await liveSessions(db, w.people.A.subject), 0, "every session of A's ended");
	assert.equal(await sessionStatus(a1), 401);
	assert.equal(await sessionStatus(a2), 401);
	assert.equal(await liveSessions(db, w.people.B.subject), bLive, "none of B's sessions ended");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal(await sessionStatus(b1), 204);
	assert.equal(await sessionStatus(b2), 204);
});

test("AS POST /owner/sessions/revoke-others", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a1, a2, a3, b1, b2] = [
		await newSession("A"),
		await newSession("A"),
		await newSession("A"),
		await newSession("B"),
		await newSession("B"),
	];
	const aBefore = await liveSessions(db, w.people.A.subject);
	const bLive = await liveSessions(db, w.people.B.subject);
	const rowsBefore = await rowsOfB(db);

	const reply = await asA("/owner/sessions/revoke-others", a1, { body: {}, method: "POST" });
	assert.equal(reply.status, 204);
	assert.equal(reply.text, "");
	assert.equal(await sessionStatus(a1), 204, "the device A used keeps working");
	assert.equal(await sessionStatus(a2), 401);
	assert.equal(await sessionStatus(a3), 401);
	assert.ok((await liveSessions(db, w.people.A.subject)) < aBefore, "A's other sessions ended");
	assert.equal(await liveSessions(db, w.people.B.subject), bLive, "none of B's sessions ended");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal(await sessionStatus(b1), 204);
	assert.equal(await sessionStatus(b2), 204);
});

test("AS POST /owner/login", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const bSessions = await liveSessions(db, w.people.B.subject);
	const rowsBefore = await rowsOfB(db);
	const a = actAs(w, personActor(w, "A"));
	const signIn = (signInName: string, password: string) =>
		a.as("/owner/login", { body: { password, signInName }, method: "POST" });
	const sessionCookie = (reply: ActorResponse) =>
		reply.headers.getSetCookie().find((line) => line.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`));

	// A's password does not sign in as B, and B's does not sign in as A: the name and the password must be one person's.
	const asBWithAPassword = await signIn(SIGN_IN_NAMES.B, OWNER_PASSWORD);
	assert.equal(asBWithAPassword.status, 401);
	assert.equal(sessionCookie(asBWithAPassword), undefined, "no session is made for B");
	const asAWithBPassword = await signIn(SIGN_IN_NAMES.A, B_PASSWORD);
	assert.equal(asAWithBPassword.status, 401);
	assert.equal(sessionCookie(asAWithBPassword), undefined, "no session is made for A");
	assert.equal(await liveSessions(db, w.people.B.subject), bSessions, "B has no new session");

	// A's own name and password sign in as A and nobody else.
	const own = await signIn(SIGN_IN_NAMES.A, OWNER_PASSWORD);
	assert.equal(own.status, 302);
	const cookie = sessionCookie(own)?.split(";")[0];
	assert.ok(cookie, "A gets a session");
	const who = await sendActorRequest(w.asUrl, "/owner/password", { Cookie: cookie });
	assert.equal(who.status, 200);
	assert.equal((who.body as { sign_in_name?: unknown }).sign_in_name, SIGN_IN_NAMES.A, "the session is A's");
	assert.equal((who.body as { is_admin?: unknown }).is_admin, true);
	assert.equal(await liveSessions(db, w.people.B.subject), bSessions, "B still has the same sessions");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
});
