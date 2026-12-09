// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Own account, part two: the password and the recovery code. Person A reads and changes A's own password and makes
 * A's own recovery code; person B holds a password of their own that none of it may touch. Each test reads B's stored
 * sign-in row and B's rows from the database, not from a route, before and after A's request.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, type Row, readSchema } from "./helpers/people/personal-data.ts";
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

const A_CHANGED = "a different password for ada";
const A_RECOVERED = "a recovered password for ada";

let world: PeopleWorld | undefined;
const passwords: Record<PersonId, string> = { A: OWNER_PASSWORD, B: B_PASSWORD };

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
	return await signInAs(current().asUrl, SIGN_IN_NAMES[id], passwords[id]);
}

function asA(path: string, cookie: string, init: { body?: Record<string, unknown>; method?: string } = {}) {
	const w = current();
	return actAs(w, personActor(w, "A")).as(path, { ...init, headers: { Cookie: cookie } });
}

async function loginStatus(id: PersonId, password: string): Promise<number> {
	const reply = await sendActorRequest(current().asUrl, "/owner/login", {}, {
		body: { password, signInName: SIGN_IN_NAMES[id] },
		method: "POST",
	});
	return reply.status;
}

/** Leaves out the one column a sign-in moves, so a row can be compared across a request that signed someone in. */
function withoutLastSignIn(rows: Row[]): Row[] {
	return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== "last_signed_in_at")));
}

/** B's whole sign-in row (password verifier, recovery code, sign-in help), read straight from the database. */
async function signInRowOf(db: PersonalDb, id: PersonId): Promise<Row[]> {
	return await db.all("SELECT * FROM people WHERE subject_id = ?", [current().people[id].subject]);
}

async function rowsOfB(db: PersonalDb) {
	return await hashPersonRows(db, await readSchema(db), current().people.B.subject);
}

async function hasRecoveryCode(cookie: string): Promise<unknown> {
	const reply = await sendActorRequest(current().asUrl, "/owner/sign-in-help", { Cookie: cookie });
	assert.equal(reply.status, 200);
	return (reply.body as { hasRecoveryCode?: unknown }).hasRecoveryCode;
}

test("AS GET /owner/password", async () => {
	const w = current();
	const [a, b] = [await newSession("A"), await newSession("B")];
	const asAReply = await asA("/owner/password", a);
	assert.equal(asAReply.status, 200);
	const own = asAReply.body as Record<string, unknown>;
	assert.equal(own.object, "owner_password");
	assert.equal(own.source, "app");
	assert.equal(own.sign_in_name, SIGN_IN_NAMES.A, "A is shown A's own sign-in name");
	assert.equal(own.is_admin, true);
	assert.ok(!asAReply.text.includes(SIGN_IN_NAMES.B), "nothing of B's in A's answer");
	assert.ok(!asAReply.text.includes(w.people.B.subject));

	// B reads the same route with B's own session and sees B's own, so the answer follows the session and not the route.
	const asBReply = await sendActorRequest(w.asUrl, "/owner/password", { Cookie: b });
	assert.equal(asBReply.status, 200);
	assert.equal((asBReply.body as Record<string, unknown>).sign_in_name, SIGN_IN_NAMES.B);
	assert.equal((asBReply.body as Record<string, unknown>).is_admin, false);
	assert.ok(!asBReply.text.includes(SIGN_IN_NAMES.A));
	assert.deepEqual((await asA("/owner/password", a)).body, own, "A's own answer is unchanged");
});

test("AS POST /owner/password/change", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a, a2, b] = [await newSession("A"), await newSession("A"), await newSession("B")];
	const bRow = await signInRowOf(db, "B");
	const rowsBefore = await rowsOfB(db);

	// B's password is not a way to change A's: the current password must be the signed-in person's own.
	const wrong = await asA("/owner/password/change", a, {
		body: { currentPassword: B_PASSWORD, newPassword: A_CHANGED },
		method: "POST",
	});
	assert.equal(wrong.status, 401);
	assert.equal(await loginStatus("A", OWNER_PASSWORD), 302, "A's password is still the old one");

	const changed = await asA("/owner/password/change", a, {
		body: { currentPassword: OWNER_PASSWORD, newPassword: A_CHANGED },
		method: "POST",
	});
	assert.equal(changed.status, 204);
	assert.equal(await loginStatus("A", A_CHANGED), 302, "A signs in with the new password");
	assert.equal(await loginStatus("A", OWNER_PASSWORD), 401, "and no longer with the old one");
	assert.equal(await loginStatus("B", B_PASSWORD), 302, "B's password is untouched");
	assert.equal(await loginStatus("B", A_CHANGED), 401, "A's new password does not open B's account");
	passwords.A = A_CHANGED;
	assert.equal((await sendActorRequest(w.asUrl, "/owner/session", { Cookie: a2 })).status, 401, "A's other device was signed out");
	assert.equal((await sendActorRequest(w.asUrl, "/owner/session", { Cookie: b })).status, 204, "B's device was not");

	// The sign-in row B's login touched (last sign-in) is the only part of it that may differ.
	const after = await signInRowOf(db, "B");
	assert.deepEqual(withoutLastSignIn(after), withoutLastSignIn(bRow), "B's stored sign-in row did not change");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)).filter((entry) => !entry.startsWith("owner_sessions")), [], "none of B's other rows changed");

	// Put A's password back for the tests after this one.
	const restored = await asA("/owner/password/change", await newSession("A"), {
		body: { currentPassword: A_CHANGED, newPassword: OWNER_PASSWORD },
		method: "POST",
	});
	assert.equal(restored.status, 204);
	passwords.A = OWNER_PASSWORD;
});

test("AS POST /owner/recovery-code", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a, b] = [await newSession("A"), await newSession("B")];
	assert.equal(await hasRecoveryCode(a), false, "set-up: A has no recovery code");
	assert.equal(await hasRecoveryCode(b), false, "set-up: B has no recovery code");
	const bRow = await signInRowOf(db, "B");
	const rowsBefore = await rowsOfB(db);

	const refused = await asA("/owner/recovery-code", a, { body: { currentPassword: B_PASSWORD }, method: "POST" });
	assert.equal(refused.status, 401, "B's password does not make a code for A");
	assert.equal(await hasRecoveryCode(a), false);

	const made = await asA("/owner/recovery-code", a, { body: { currentPassword: OWNER_PASSWORD }, method: "POST" });
	assert.equal(made.status, 200);
	const code = (made.body as { recoveryCode?: unknown }).recoveryCode;
	assert.equal(typeof code, "string");
	assert.equal(await hasRecoveryCode(a), true, "the code belongs to A");
	assert.equal(await hasRecoveryCode(b), false, "and B still has none");
	assert.deepEqual(await signInRowOf(db, "B"), bRow, "B's stored sign-in row did not change");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
});

test("AS POST /owner/recover", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const made = await asA("/owner/recovery-code", await newSession("A"), { body: { currentPassword: passwords.A }, method: "POST" });
	assert.equal(made.status, 200, "set-up: A made a recovery code");
	const recoveryCodeOfA = (made.body as { recoveryCode: string }).recoveryCode;
	const b = await newSession("B");
	const bRow = await signInRowOf(db, "B");
	const rowsBefore = await rowsOfB(db);
	const recover = (signInName: string, recoveryCode: string, newPassword: string) =>
		actAs(w, personActor(w, "A")).as("/owner/recover", { body: { newPassword, recoveryCode, signInName }, method: "POST" });

	// A's code, aimed at B's sign-in name, sets nothing: a code only recovers the person it was made for.
	const aimedAtB = await recover(SIGN_IN_NAMES.B, recoveryCodeOfA, "a password chosen for bea");
	assert.equal(aimedAtB.status, 401);
	assert.equal((aimedAtB.body as { error?: { code?: unknown } }).error?.code, "owner_recovery_invalid");
	assert.equal(await loginStatus("B", B_PASSWORD), 302, "B's password is unchanged");
	assert.equal(await loginStatus("B", "a password chosen for bea"), 401);
	assert.deepEqual(withoutLastSignIn(await signInRowOf(db, "B")), withoutLastSignIn(bRow), "B's stored sign-in row did not change");

	// The same code with A's own name recovers A, and gives A a new code.
	const own = await recover(SIGN_IN_NAMES.A, recoveryCodeOfA, A_RECOVERED);
	assert.equal(own.status, 200);
	const next = (own.body as { recoveryCode?: unknown }).recoveryCode;
	assert.equal(typeof next, "string");
	assert.notEqual(next, recoveryCodeOfA, "the used code is replaced");
	assert.equal(await loginStatus("A", A_RECOVERED), 302, "A signs in with the recovered password");
	assert.equal(await loginStatus("A", OWNER_PASSWORD), 401);
	passwords.A = A_RECOVERED;
	assert.equal(await loginStatus("B", B_PASSWORD), 302, "B's password is still B's own");
	assert.equal((await sendActorRequest(w.asUrl, "/owner/session", { Cookie: b })).status, 204, "B's device was not signed out");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)).filter((entry) => !entry.startsWith("owner_sessions")), [], "none of B's other rows changed");
});
