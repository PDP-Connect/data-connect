// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Own account, part three: sign-in help. Help is each person's own choice, and a help link works only in the browser
 * where that person turned help on. Person A makes every request here with A's own session or A's own browser; person B
 * owns the choice, the notice and the link that must not move. A third person, C, is seeded below the product so the
 * activity list has a link that is neither A's nor for A.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { actAs, type ActorResponse, personActor, sendActorRequest } from "./helpers/people/actors.ts";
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

const C_PASSWORD = "people-world-password-for-c";
const C_NAME = "cleo";
const C_SUBJECT = "owner_c";

let world: PeopleWorld | undefined;
const passwords: Record<PersonId, string> = { A: OWNER_PASSWORD, B: B_PASSWORD };
/** The mark each browser got when its person turned help on; a link works only where it is sent. */
const deviceCookie: Partial<Record<PersonId | "C", string>> = {};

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

const origin = () => new URL(current().asUrl).origin;

async function newSession(id: PersonId): Promise<string> {
	return await signInAs(current().asUrl, SIGN_IN_NAMES[id], passwords[id]);
}

/** A's own request, from the given browser state (a session, or only a help-device mark). */
function asA(path: string, cookie: string, init: { body?: Record<string, unknown>; method?: string } = {}) {
	const w = current();
	return actAs(w, personActor(w, "A")).as(path, { ...init, headers: { Cookie: cookie, Origin: origin() } });
}

function post(cookie: string, path: string, body: Record<string, unknown>): Promise<ActorResponse> {
	return sendActorRequest(current().asUrl, path, { Cookie: cookie, Origin: origin() }, { body, method: "POST" });
}

function get(cookie: string, path: string): Promise<ActorResponse> {
	return sendActorRequest(current().asUrl, path, { Cookie: cookie });
}

/** Turn a person's help on from their session; keeps the mark the server leaves in that browser. */
async function turnOn(who: PersonId | "C", cookie: string, password: string): Promise<void> {
	const reply = await post(cookie, "/owner/sign-in-help", { currentPassword: password, on: true });
	assert.equal(reply.status, 204);
	const mark = reply.headers.getSetCookie().find((line) => line.startsWith("pdpp_sign_in_help_device_"));
	assert.ok(mark, "turning help on leaves a mark in this browser");
	deviceCookie[who] = mark.split(";", 1)[0] ?? "";
}

async function personIds(adminCookie: string): Promise<Record<string, string>> {
	const roster = (await get(adminCookie, "/owner/people?view=management")).body as {
		people: { id: string; signInName: string | null }[];
	};
	return Object.fromEntries(roster.people.map((person) => [person.signInName ?? "", person.id]));
}

function tokenOf(link: unknown): string {
	assert.equal(typeof link, "string", "the admin is shown a link");
	return new URLSearchParams(new URL(link as string).hash.slice(1)).get("token") ?? "";
}

async function issueLink(adminCookie: string, personId: string): Promise<string> {
	const made = await post(adminCookie, `/owner/people/${encodeURIComponent(personId)}/sign-in-help`, {});
	assert.equal(made.status, 201);
	return tokenOf((made.body as { link?: unknown }).link);
}

async function loginStatus(id: PersonId, password: string): Promise<number> {
	return (
		await sendActorRequest(current().asUrl, "/owner/login", {}, {
			body: { password, signInName: SIGN_IN_NAMES[id] },
			method: "POST",
		})
	).status;
}

/** B's whole sign-in row (choice, notice, password), read straight from the database; "last sign-in" is the one column a login moves. */
async function signInRowOf(db: PersonalDb, id: PersonId): Promise<Row[]> {
	const rows = await db.all("SELECT * FROM people WHERE subject_id = ?", [current().people[id].subject]);
	return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== "last_signed_in_at")));
}

async function linksOf(db: PersonalDb, id: PersonId): Promise<Row[]> {
	const [person] = await db.all("SELECT person_id FROM people WHERE subject_id = ?", [current().people[id].subject]);
	return await db.all("SELECT * FROM people_sign_in_help_links WHERE person_id = ? ORDER BY link_id", [person?.person_id]);
}

async function rowsOfB(db: PersonalDb) {
	return await hashPersonRows(db, await readSchema(db), current().people.B.subject);
}

test("AS GET /owner/sign-in-help", async () => {
	const w = current();
	const [a, b] = [await newSession("A"), await newSession("B")];
	await turnOn("B", b, B_PASSWORD);

	// B chose help; A reads A's own choice through the same route and sees A's own state, not B's.
	const own = await asA("/owner/sign-in-help", a);
	assert.equal(own.status, 200);
	assert.deepEqual(own.body, { available: true, hasRecoveryCode: false, notice: null, object: "sign_in_help", on: false });
	const theirs = await get(b, "/owner/sign-in-help");
	assert.equal((theirs.body as { on?: unknown }).on, true, "B's own answer shows B's choice");
	assert.ok(!own.text.includes(SIGN_IN_NAMES.B) && !own.text.includes(w.people.B.subject));
});

test("AS POST /owner/sign-in-help", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const [a, b] = [await newSession("A"), await newSession("B")];
	const bRow = await signInRowOf(db, "B");
	const bLinks = await linksOf(db, "B");
	const rowsBefore = await rowsOfB(db);

	// B's password does not turn on A's help.
	const wrong = await asA("/owner/sign-in-help", a, { body: { currentPassword: B_PASSWORD, on: true }, method: "POST" });
	assert.equal(wrong.status, 401);
	assert.equal(((await get(a, "/owner/sign-in-help")).body as { on?: unknown }).on, false);

	const reply = await asA("/owner/sign-in-help", a, { body: { currentPassword: OWNER_PASSWORD, on: true }, method: "POST" });
	assert.equal(reply.status, 204);
	assert.equal(reply.text, "");
	const mark = reply.headers.getSetCookie().find((line) => line.startsWith("pdpp_sign_in_help_device_"));
	assert.ok(mark, "A's browser holds A's mark");
	deviceCookie.A = mark.split(";", 1)[0] ?? "";
	assert.equal(((await get(a, "/owner/sign-in-help")).body as { on?: unknown }).on, true, "A's choice changed");
	assert.equal(((await get(b, "/owner/sign-in-help")).body as { on?: unknown }).on, true, "B's choice stays as B left it");
	assert.deepEqual(await signInRowOf(db, "B"), bRow, "B's stored sign-in row did not change");
	assert.deepEqual(await linksOf(db, "B"), bLinks, "B's links did not change");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
});

test("AS GET /owner/sign-in-help/activity", async () => {
	const w = current();
	const a = await newSession("A");
	const ids = await personIds(a);
	const aId = ids[SIGN_IN_NAMES.A];
	const bId = ids[SIGN_IN_NAMES.B];
	assert.ok(aId && bId);

	// A third person, and B as an admin: B makes a link for C, which is neither A's nor for A.
	await createPeopleStore().createPerson({
		isAdmin: false,
		name: "C",
		signInName: C_NAME,
		subjectId: C_SUBJECT,
		verifier: await createOwnerPasswordVerifier(C_PASSWORD),
	});
	const c = await signInAs(w.asUrl, C_NAME, C_PASSWORD);
	await turnOn("C", c, C_PASSWORD);
	assert.equal((await post(a, `/owner/people/${bId}/role`, { role: "admin" })).status, 204);
	const bAdmin = await newSession("B");
	const cId = (await personIds(a))[C_NAME];
	assert.ok(cId);
	await issueLink(bAdmin, cId);
	await issueLink(a, bId);

	const own = await asA("/owner/sign-in-help/activity", a);
	assert.equal(own.status, 200);
	const events = (own.body as { events: { kind: string; otherName: string; role: string }[] }).events;
	assert.deepEqual(
		events.map((event) => [event.kind, event.role, event.otherName]),
		[["issued", "helper", "B"]],
		"A sees only the link A made for B",
	);
	assert.ok(!own.text.includes('"C"'), "nothing of B's link for C");

	// B sees both of their links, and C sees only theirs: the list follows the reader.
	const forB = ((await get(bAdmin, "/owner/sign-in-help/activity")).body as { events: { otherName: string; role: string }[] }).events;
	assert.deepEqual(forB.map((event) => `${event.role}:${event.otherName}`).sort(), ["helper:C", "person:Admin"]);
	const forC = ((await get(c, "/owner/sign-in-help/activity")).body as { events: { otherName: string; role: string }[] }).events;
	assert.deepEqual(forC.map((event) => `${event.role}:${event.otherName}`), ["person:B"]);

	// B is a person again for the tests after this one.
	assert.equal((await post(a, `/owner/people/${bId}/role`, { role: "person" })).status, 204);
});

test("AS POST /owner/sign-in-help/notice/dismiss", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const a = await newSession("A");
	const bId = (await personIds(a))[SIGN_IN_NAMES.B];
	assert.ok(bId);
	const token = await issueLink(a, bId);
	// B opens the link signed out, in the browser where B turned help on, and chooses a new password: that leaves B a notice.
	const newPassword = "a new password for bea after help";
	const used = await sendActorRequest(w.asUrl, "/owner/sign-in-help/use", { Cookie: deviceCookie.B ?? "", Origin: origin() }, {
		body: { newPassword, token },
		method: "POST",
	});
	assert.equal(used.status, 200);
	passwords.B = newPassword;
	const b = await newSession("B");
	const noticeOf = async (cookie: string) => ((await get(cookie, "/owner/sign-in-help")).body as { notice?: unknown }).notice;
	assert.notEqual(await noticeOf(b), null, "set-up: B has a notice");
	assert.equal(await noticeOf(a), null, "set-up: A has none");
	const bRow = await signInRowOf(db, "B");
	const rowsBefore = await rowsOfB(db);

	const reply = await asA("/owner/sign-in-help/notice/dismiss", a, { body: {}, method: "POST" });
	assert.equal(reply.status, 204);
	assert.equal(reply.text, "");
	assert.notEqual(await noticeOf(b), null, "B's notice is still B's to dismiss");
	assert.deepEqual(await signInRowOf(db, "B"), bRow, "B's stored sign-in row did not change");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal((await post(b, "/owner/sign-in-help/notice/dismiss", {})).status, 204);
	assert.equal(await noticeOf(b), null, "and B's own dismissal clears it");
});

test("AS POST /owner/sign-in-help/preview", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const a = await newSession("A");
	const bId = (await personIds(a))[SIGN_IN_NAMES.B];
	assert.ok(bId);
	const token = await issueLink(a, bId);
	const linksBefore = await linksOf(db, "B");
	const rowsBefore = await rowsOfB(db);

	// A, signed in, cannot open a link: a link is opened signed out.
	const signedIn = await asA("/owner/sign-in-help/preview", a, { body: { token }, method: "POST" });
	assert.equal(signedIn.status, 409);
	// A's own browser, signed out, holds A's mark and not B's: the link is refused and does not say whose it is.
	const fromA = await asA("/owner/sign-in-help/preview", deviceCookie.A ?? "", { body: { token }, method: "POST" });
	assert.equal(fromA.status, 403);
	assert.equal((fromA.body as { error?: { code?: unknown } }).error?.code, "sign_in_help_other_browser");
	assert.ok(!fromA.text.includes(SIGN_IN_NAMES.B), "the refusal does not say whose link it is");
	// B's browser, with B's own mark, is the one it works in.
	const fromB = await post(deviceCookie.B ?? "", "/owner/sign-in-help/preview", { token });
	assert.equal(fromB.status, 200);
	assert.equal((fromB.body as { signInName?: unknown }).signInName, SIGN_IN_NAMES.B);
	assert.deepEqual(await linksOf(db, "B"), linksBefore, "previewing spends nothing");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
});

test("AS POST /owner/sign-in-help/use", async () => {
	const w = current();
	const db = openPersonalDb(w.backend);
	const a = await newSession("A");
	const bId = (await personIds(a))[SIGN_IN_NAMES.B];
	assert.ok(bId);
	const token = await issueLink(a, bId);
	const bRow = await signInRowOf(db, "B");
	const linksBefore = await linksOf(db, "B");
	const rowsBefore = await rowsOfB(db);
	const aTried = "a password A tried to give bea";

	// A, signed in, cannot use a link; A's own browser, signed out, cannot set B's password with it either.
	assert.equal((await asA("/owner/sign-in-help/use", a, { body: { newPassword: aTried, token }, method: "POST" })).status, 409);
	const fromA = await asA("/owner/sign-in-help/use", deviceCookie.A ?? "", { body: { newPassword: aTried, token }, method: "POST" });
	assert.equal(fromA.status, 403);
	assert.equal((fromA.body as { error?: { code?: unknown } }).error?.code, "sign_in_help_other_browser");
	assert.deepEqual(await signInRowOf(db, "B"), bRow, "B's stored sign-in row did not change");
	assert.deepEqual(await linksOf(db, "B"), linksBefore, "the link is not spent");
	assert.deepEqual(changedTables(rowsBefore, await rowsOfB(db)), [], "none of B's rows changed");
	assert.equal(await loginStatus("B", passwords.B), 302, "B's password is unchanged");
	assert.equal(await loginStatus("B", aTried), 401);

	// B's own browser still can: refusing A did not use the link up.
	const newPassword = "a second password for bea after help";
	const fromB = await post(deviceCookie.B ?? "", "/owner/sign-in-help/use", { newPassword, token });
	assert.equal(fromB.status, 200);
	passwords.B = newPassword;
	assert.equal(await loginStatus("B", newPassword), 302);
});
