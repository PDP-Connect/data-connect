// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The name people see for the admin is chosen with the sign-in name in the first-invite check.
 * Risk: the name is lost or too long to be refused. Oracle: the first-invite read returns it and the
 * roster shows it.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sqlAll } from "../server/stores/people-store.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let solo: SoloOwnerWorld;
let cookie: string;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
});

after(async () => {
	await solo.close();
});

async function call(path: string, body?: unknown) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		...(body === undefined ? {} : { body: JSON.stringify(body), method: "POST" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

test("the display name is saved with the sign-in name and the roster shows it", async () => {
	const before = await call("/owner/people/first-invite");
	assert.equal(before.body.displayName, null, "the placeholder name is not offered back");

	const tooLong = await call("/owner/people/first-invite", { name: "x".repeat(101), signInName: "casey" });
	assert.equal(tooLong.status, 400);

	// The page showed no name, so it asks the server to save this one only while that is still so, and it is.
	const checked = await call("/owner/people/first-invite", { name: "  Casey Lee  ", onlyIfUnnamed: true, signInName: "casey" });
	assert.equal(checked.status, 200);
	assert.equal(checked.body.displayName, "Casey Lee");

	const read = await call("/owner/people/first-invite");
	assert.equal(read.body.displayName, "Casey Lee");
	const roster = await call("/owner/people?view=management");
	assert.equal(roster.body.people[0].name, "Casey Lee");
	// A name the admin typed is kept when a sign-in service later offers its own.
	const [stored] = await sqlAll<{ name_source: string }>("SELECT name_source FROM people WHERE name = ?", ["Casey Lee"]);
	assert.equal(stored?.name_source, "typed");
});
