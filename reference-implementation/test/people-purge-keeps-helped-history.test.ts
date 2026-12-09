// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Deleting a person for good deletes the sign-in help history that is about them, and no one else's. The help
 * links table holds one row per link, read as Activity by the person it was for and by the admin who made it.
 * When an admin who helped others is deleted, the people they helped keep their rows; when a helped person is
 * deleted, their rows go. On whichever store the run uses.
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { createBrowserProfilePurger } from "../server/browser-profile-purge.ts";
import { sweepExpiredPeople } from "../server/index.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS, sqlAll } from "../server/stores/people-store.ts";
import {
	B_PASSWORD,
	OWNER_PASSWORD,
	type PeopleWorld,
	SIGN_IN_NAMES,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

const CONSOLE_WORDS = new URL("../../apps/console/src/app/(console)/settings/sign-in-help/sign-in-help-words.ts", import.meta.url).href;
interface ConsoleWords {
	activitySentence: (event: unknown) => string;
	signInHelpActivity: { parse: (body: unknown) => { events: unknown[] } };
}
let words: ConsoleWords;

const HELPER_SIGN_IN = "hal";
const HELPER_PASSWORD = "the helper admin's own password";
const purgeBrowserProfile = createBrowserProfilePurger({
	env: { PDPP_BROWSER_PROFILE_ROOT: "/nonexistent-people-purge-test-profiles" },
});

let world: PeopleWorld;
let a: string;
let bPassword = B_PASSWORD;

before(async () => {
	words = (await import(CONSOLE_WORDS)) as ConsoleWords;
	world = await startPeopleWorld({ appManagedPassword: true });
	a = await signInAs(world.asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
});
after(async () => {
	await world?.close();
});

async function call(cookie: string, path: string, body?: Record<string, unknown>, origin?: string) {
	const response = await fetch(`${world.asUrl}${path}`, {
		...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
		headers: {
			Accept: "application/json",
			...(body ? { "Content-Type": "application/json" } : {}),
			...(cookie ? { Cookie: cookie } : {}),
			...(origin ? { Origin: origin } : {}),
		},
		redirect: "manual",
	});
	const text = await response.text();
	return { body: text ? (JSON.parse(text) as Record<string, unknown>) : null, cookies: response.headers.getSetCookie(), status: response.status };
}

async function personId(subject: string): Promise<string> {
	const person = await createPeopleStore().findBySubject(subject);
	assert.ok(person);
	return person.personId;
}

/** B turns help on, as B's own browser does, and keeps the device cookie a link works from. */
async function turnHelpOn(b: string): Promise<string> {
	const answer = await call(b, "/owner/sign-in-help", { currentPassword: bPassword, on: true }, new URL(world.asUrl).origin);
	assert.equal(answer.status, 204);
	return (answer.cookies.find((value) => value.startsWith("pdpp_sign_in_help_device_")) ?? "").split(";", 1)[0] ?? "";
}

function tokenOf(link: unknown): string {
	return new URLSearchParams(new URL(link as string).hash.slice(1)).get("token") ?? "";
}

interface LinkRow {
	ended_at: number | string | null;
	ended_reason: string | null;
	helper_id: string;
	link_id: string;
	person_id: string;
	used_at: number | string | null;
}

async function linkRows(column: "helper_id" | "person_id", id: string): Promise<LinkRow[]> {
	const rows = await sqlAll<LinkRow>(
		`SELECT link_id, person_id, helper_id, used_at, ended_at, ended_reason FROM people_sign_in_help_links WHERE ${column} = ? ORDER BY link_id`,
		[id],
	);
	return rows.map((row) => ({ ...row, ended_at: row.ended_at === null ? null : Number(row.ended_at), used_at: row.used_at === null ? null : Number(row.used_at) }));
}

async function deleteForGood(adminCookie: string, subject: string): Promise<void> {
	const removed = await call(adminCookie, `/owner/people/${await personId(subject)}/access`, { action: "remove" });
	assert.equal(removed.status, 204);
	await sweepExpiredPeople({
		importBaseDir: join(tmpdir(), "unused-people-purge-keeps-history-uploads"),
		now: Math.floor(Date.now() / 1000) + PERSON_REMOVAL_RETENTION_SECONDS + 1,
		purgeBrowserProfile,
	});
	assert.equal((await createPeopleStore().findBySubject(subject))?.name, "", "the person is deleted: only the empty tombstone row is left");
}

test("deleting an admin for good keeps the help history of the people they helped", async () => {
	const store = createPeopleStore();
	const helper = await store.createPerson({
		isAdmin: true,
		name: "Hal",
		signInName: HELPER_SIGN_IN,
		subjectId: "test_helper_admin",
		verifier: await createOwnerPasswordVerifier(HELPER_PASSWORD),
	});
	const bId = await personId(world.people.B.subject);
	const b = await signInAs(world.asUrl, SIGN_IN_NAMES.B, bPassword);
	const bDevice = await turnHelpOn(b);
	const hal = await signInAs(world.asUrl, HELPER_SIGN_IN, HELPER_PASSWORD);

	// Hal helps B once (the link is used), then makes a second link that is still waiting when Hal is removed.
	const first = await call(hal, `/owner/people/${encodeURIComponent(bId)}/sign-in-help`, {});
	assert.equal(first.status, 201);
	bPassword = "bea picks a new password";
	assert.equal((await call(bDevice, "/owner/sign-in-help/use", { newPassword: bPassword, token: tokenOf(first.body?.link) })).status, 200);
	const second = await call(hal, `/owner/people/${encodeURIComponent(bId)}/sign-in-help`, {});
	assert.equal(second.status, 201);

	const removed = await call(a, `/owner/people/${helper.personId}/access`, { action: "remove" });
	assert.equal(removed.status, 204);
	const before = await linkRows("person_id", bId);
	assert.equal(before.length, 2);
	assert.ok(before.some((row) => row.used_at !== null), "one link was used");
	assert.ok(before.some((row) => row.ended_reason === "access_ended"), "the waiting one ended when Hal was removed");

	await deleteForGood(a, "test_helper_admin");

	assert.deepEqual(await linkRows("person_id", bId), before, "B's rows are still there, in the same state");
	const bSession = await signInAs(world.asUrl, SIGN_IN_NAMES.B, bPassword);
	const events = ((await call(bSession, "/owner/sign-in-help/activity")).body as { events: unknown[] }).events;
	assert.equal(events.length, 4, "B still sees both links: made, and used or cancelled");
	const sentences = words.signInHelpActivity.parse({ events }).events.map(words.activitySentence);
	for (const sentence of sentences) {
		assert.match(sentence, /someone who was removed/u, "Hal's name is gone; B reads a neutral label, never a blank");
		assert.doesNotMatch(sentence, /^(\s|’s)/u);
	}
	assert.equal((await call(bSession, "/owner/sign-in-help")).body?.on, true, "B still manages their own help");
});

test("deleting a helped person for good deletes the rows about them, and only those", async () => {
	const bId = await personId(world.people.B.subject);
	const aId = await personId(world.people.A.subject);
	const b = await signInAs(world.asUrl, SIGN_IN_NAMES.B, bPassword);
	await turnHelpOn(b);
	const link = await call(a, `/owner/people/${encodeURIComponent(bId)}/sign-in-help`, {});
	assert.equal(link.status, 201);
	assert.ok((await linkRows("person_id", bId)).length > 0);
	assert.ok((await linkRows("helper_id", aId)).length > 0);

	await deleteForGood(a, world.people.B.subject);

	assert.deepEqual(await linkRows("person_id", bId), [], "every row about B is gone");
	assert.deepEqual(await linkRows("helper_id", aId), [], "so is the admin's side of those same links");
	const events = ((await call(a, "/owner/sign-in-help/activity")).body as { events: unknown[] }).events;
	assert.deepEqual(events, [], "the admin's Activity no longer lists the deleted person's links");
});
