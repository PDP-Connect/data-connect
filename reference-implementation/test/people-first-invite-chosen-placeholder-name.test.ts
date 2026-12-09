// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An install's first person starts with the placeholder name "Admin". Risk: an admin who chooses "Admin" as
 * their own name finds the before-invite page's name field blank on the next visit, because the server
 * withholds every name that reads "Admin". Oracle: what a later read of the first-invite state offers back.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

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

test("the placeholder is not offered back, but a chosen name that reads the same is", async () => {
	assert.equal((await call("/owner/people/first-invite")).body.displayName, null, "the placeholder is withheld");
	const checked = await call("/owner/people/first-invite", { name: "Admin", signInName: "casey" });
	assert.equal(checked.status, 200);
	assert.equal(checked.body.displayName, "Admin");
	const read = await call("/owner/people/first-invite");
	assert.equal(read.body.displayName, "Admin", "the chosen name, not a blank field");
});
