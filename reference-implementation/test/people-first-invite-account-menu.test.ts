// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The name typed as "Your name" in Settings, People, Before you invite someone is the name the account menu
 * shows (the sidebar foot and the phone header), also after the page is loaded again.
 * Risk: the check saves the name where the roster reads it but the shell reads another field, so the menu keeps
 * "Admin". Oracle: the one route the shell reads for its account, `GET /owner/sessions?view=account`
 * (the console's server read in lib/owner-account-scope.ts and its browser read in shell-account.tsx), answered
 * for a session that was open before the check and for one signed in after it. Runs on whichever store the
 * suite is given (SQLite, or PostgreSQL when a test database is configured).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let solo: SoloOwnerWorld;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
});

after(async () => {
	await solo.close();
});

async function call(cookie: string, path: string, body?: unknown) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		...(body === undefined ? {} : { body: JSON.stringify(body), method: "POST" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

/** What the shell reads for its account, exactly as the console reads it. */
const accountMenu = (cookie: string) => call(cookie, "/owner/sessions?view=account");

test("the name typed in the before-invite check is the name in the account menu after a reload and after signing in again", async () => {
	const open = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const menuBefore = await accountMenu(open);
	assert.equal(menuBefore.status, 200);
	assert.equal(menuBefore.body.name, null, "a server set up before it had people has no chosen name to show yet");

	const checked = await call(open, "/owner/people/first-invite", { name: "Casey Lee", signInName: "casey" });
	assert.equal(checked.status, 200);
	const read = await call(open, "/owner/people/first-invite");
	assert.equal(read.body.invitingAllowed, true, "the check passed");

	// A page loaded again with the session that was already open.
	const reloaded = await accountMenu(open);
	assert.equal(reloaded.status, 200);
	assert.equal(reloaded.body.name, "Casey Lee");
	assert.equal(reloaded.body.preferencesScope, menuBefore.body.preferencesScope, "a new name does not move the person's saved views");

	// A page loaded by a session signed in after the check.
	const fresh = await signInAs(solo.asUrl, "casey", OWNER_PASSWORD);
	const menuFresh = await accountMenu(fresh);
	assert.equal(menuFresh.body.name, "Casey Lee");
});
