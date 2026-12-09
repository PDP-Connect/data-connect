// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Own account, part four: pairing the desktop app. A pairing code is made by one signed-in person and belongs to that
 * person's session; redeeming it starts a session for the person who made it, and nobody else. Person A makes and
 * redeems codes with A's own authority; person B's sessions and B's own code must not move.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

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

async function newSession(id: PersonId): Promise<string> {
	return await signInAs(current().asUrl, SIGN_IN_NAMES[id], PASSWORDS[id]);
}

/** A's own request, sent with the given browser session instead of the world's shared one. */
function asA(path: string, cookie: string, init: { body?: Record<string, unknown>; method?: string } = {}) {
	const w = current();
	return actAs(w, personActor(w, "A")).as(path, { ...init, headers: { Cookie: cookie } });
}

async function createCode(who: "A" | "B", cookie: string): Promise<string> {
	const w = current();
	const reply =
		who === "A"
			? await asA("/owner/desktop-pairings", cookie, { body: {}, method: "POST" })
			: await sendActorRequest(w.asUrl, "/owner/desktop-pairings", { Cookie: cookie }, { body: {}, method: "POST" });
	assert.equal(reply.status, 201);
	const body = reply.body as { code?: unknown; object?: unknown };
	assert.equal(body.object, "desktop_pairing");
	assert.equal(typeof body.code, "string");
	return body.code as string;
}

function redeem(code: string, cookie?: string): Promise<ActorResponse> {
	return sendActorRequest(current().asUrl, "/owner/desktop-pairings/redeem", cookie ? { Cookie: cookie } : {}, {
		body: { code, label: "Desktop" },
		method: "POST",
	});
}

/** Whose session the id from a redeemed code is: the sign-in name that the password route reports for it. */
async function whoOwns(redeemed: ActorResponse): Promise<unknown> {
	assert.equal(redeemed.status, 200);
	const session = (redeemed.body as { session?: unknown }).session;
	assert.equal(typeof session, "string");
	const reply = await sendActorRequest(current().asUrl, "/owner/password", {
		Cookie: `${OWNER_SESSION_COOKIE_NAME}=${session as string}`,
	});
	assert.equal(reply.status, 200);
	return (reply.body as { sign_in_name?: unknown }).sign_in_name;
}

async function liveSessions(db: PersonalDb, subject: string): Promise<number> {
	const rows = await db.all("SELECT COUNT(*) AS n FROM owner_sessions WHERE subject_id = ? AND revoked_at IS NULL", [subject]);
	return Number(rows[0]?.n);
}

async function rowsOfB(db: PersonalDb) {
	return await hashPersonRows(db, await readSchema(db), current().people.B.subject);
}

test("AS POST /owner/desktop-pairings", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a, b] = [await newSession("A"), await newSession("B")];
	const rowsBefore = await rowsOfB(db);
	const bSessions = await liveSessions(db, w.people.B.subject);

	const code = await createCode("A", a);
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "making A's code changed none of B's rows");

	// The code is A's: redeeming it starts a session for A, and B's sessions are not touched.
	assert.equal(await whoOwns(await redeem(code)), SIGN_IN_NAMES.A, "the code starts a session for the person who made it");
	assert.equal(await liveSessions(db, w.people.B.subject), bSessions, "B has no new session");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");

	// B's own code starts B's session, so the code follows the session that made it and not the route.
	assert.equal(await whoOwns(await redeem(await createCode("B", b))), SIGN_IN_NAMES.B);
});

test("AS POST /owner/desktop-pairings/redeem", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a, b] = [await newSession("A"), await newSession("B")];
	const aCode = await createCode("A", a);
	const bCode = await createCode("B", b);
	const rowsBefore = await rowsOfB(db);

	// A redeems A's code, with A's own session in the request: the new session is A's, and B's rows did not change.
	const redeemed = await asA("/owner/desktop-pairings/redeem", a, { body: { code: aCode, label: "Desktop" }, method: "POST" });
	assert.equal(await whoOwns(redeemed), SIGN_IN_NAMES.A);
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal((await redeem(aCode)).status, 401, "a code works once");

	// B's code is B's own: A's redemption did not use it up, and B's sign-out ends it without touching A's next code.
	const aNext = await createCode("A", a);
	assert.equal((await sendActorRequest(w.asUrl, "/owner/logout", { Cookie: b }, { body: {}, method: "POST" })).status, 204);
	const orphaned = await redeem(bCode);
	assert.equal(orphaned.status, 401, "a code stops working when the session that made it signs out");
	assert.equal((orphaned.body as { error?: { code?: unknown } }).error?.code, "invalid_pairing_code");
	assert.equal(await whoOwns(await redeem(aNext)), SIGN_IN_NAMES.A, "A's code still works");
});
