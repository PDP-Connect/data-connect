// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The before-invite page's two actions, run as the console runs them against the real server, with
 * a second page (a direct request) changing the names in between. Risk: the page keeps showing the
 * names it sent, or the claim runs after the names changed. Oracle: what each action returns is
 * what the people table holds; a claim after a change returns the stored names and assigns nothing.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { type ConsoleHarness, startConsoleHarness } from "./helpers/people/console-harness.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

let solo: SoloOwnerWorld;
let cookie: string;
let consoleHarness: ConsoleHarness;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	consoleHarness = await startConsoleHarness(solo);
	const now = "2026-01-01T00:00:00Z";
	for (const id of ["doc_actions_1", "doc_actions_2"]) {
		const sql = `INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', 'owner_before_sign_in', '${now}', '${now}')`;
		if (isPostgresStorageBackend()) await postgresQuery(sql);
		else getDb().exec(sql);
	}
});

after(async () => {
	await solo.close();
});

/** Another page of the same admin: a direct request to the route. */
async function otherPage(name: string, signInName: string) {
	const response = await fetch(`${solo.asUrl}/owner/people/first-invite`, {
		body: JSON.stringify({ name, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	assert.equal(response.status, 200);
}

const stored = async () => (await rows<{ name: string; sign_in_name: string }>("SELECT name, sign_in_name FROM people"))[0];
const act = async <T>(fn: (actions: Awaited<ReturnType<ConsoleHarness["peopleActions"]>>) => Promise<T>) => {
	const actions = await consoleHarness.peopleActions();
	return consoleHarness.asSession(cookie, () => fn(actions));
};

test("the check answers with the stored names, and a claim after another page changed them is refused with the stored names", async () => {
	const checked = await act((a) => a.checkFirstInvite("SAM", "  Sam A  "));
	assert.equal(checked.ok, true);
	assert.equal(checked.displayName, "Sam A", "the answer carries the stored name, which the page shows");
	assert.equal(checked.signInName, "sam");
	assert.equal(checked.claimOffered, true);

	await otherPage("Sam B", "sam");
	const stale = await act((a) => a.claimUnassigned({ displayName: "Sam A", signInName: "sam" }));
	assert.equal(stale.ok, false);
	assert.deepEqual(stale.changed, { displayName: "Sam B", signInName: "sam" });
	assert.deepEqual(await stored(), { name: "Sam B", sign_in_name: "sam" });
	const owned = await rows<{ n: number | string }>("SELECT COUNT(*) AS n FROM cimd_client_documents WHERE owner_subject_id = 'owner_before_sign_in'");
	assert.equal(Number(owned[0]?.n), 2, "nothing was assigned");
});

test("after the page checks the new names, the claim passes and the answer carries the stored names", async () => {
	const rechecked = await act((a) => a.checkFirstInvite("sam", "Sam B"));
	const claimed = await act((a) => a.claimUnassigned({ displayName: String(rechecked.displayName), signInName: String(rechecked.signInName) }));
	assert.equal(claimed.ok, true);
	assert.equal(claimed.invitingAllowed, true);
	assert.deepEqual({ name: claimed.displayName, signIn: claimed.signInName }, { name: "Sam B", signIn: "sam" });
	assert.deepEqual(await stored(), { name: "Sam B", sign_in_name: "sam" });
	// A page that is out of date sends its own name once the check has passed; the answer is still the stored one.
	const late = await act((a) => a.checkFirstInvite("sam", "Sam A"));
	assert.equal(late.displayName, "Sam B");
	assert.deepEqual(await stored(), { name: "Sam B", sign_in_name: "sam" });
});
