// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The before-invite check asks for the admin's name. When the page opened with no name, the check saves the typed
 * one only while the admin still has none. Risk: a page left open replaces a name the admin chose since in another
 * tab. Oracle: the stored name and the check's answer.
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

async function post(path: string, body: unknown) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	return { body: (await response.json().catch(() => null)) as { displayName?: unknown } | null, status: response.status };
}

test("a check opened with no name keeps a name chosen in another tab since, and answers with it", async () => {
	// The check form opened while the admin had no name. Another tab then saves one under Your name.
	assert.equal((await post("/owner/me/name", { name: "Ada Lovelace" })).status, 204);
	const checked = await post("/owner/people/first-invite", { name: "Ada", onlyIfUnnamed: true, signInName: "ada" });
	assert.equal(checked.status, 200);
	assert.equal(checked.body?.displayName, "Ada Lovelace", "the answer carries the name that was kept");
	const [stored] = await sqlAll<{ name: string; name_source: string }>("SELECT name, name_source FROM people WHERE sign_in_name = ?", ["ada"]);
	assert.deepEqual(stored && { ...stored }, { name: "Ada Lovelace", name_source: "typed" }, "the other tab's name stays");
});
