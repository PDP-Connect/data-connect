// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two pages of the before-invite check open on the same server (two browser tabs, or a phone and a
 * desktop). Risk: a page that is out of date makes the other page's names look like the server's:
 * it claims records under names the server never checked, or shows the name it typed after the
 * server kept another. Oracle: what the roster and the people table hold, compared with what each
 * answer says the server holds; a claim after another page changed a name assigns nothing.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

let solo: SoloOwnerWorld;
let cookie: string;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const now = "2026-01-01T00:00:00Z";
	for (const id of ["doc_two_pages_1", "doc_two_pages_2"]) {
		await change(
			`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', 'owner_before_sign_in', '${now}', '${now}')`,
		);
	}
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

const check = (name: string, signInName: string) => call("/owner/people/first-invite", { name, signInName });
const claim = (name: string, signInName: string) => call("/owner/people/claim-unowned", { name, signInName });

// PostgreSQL returns a count as text.
const unowned = async () =>
	Number((await rows<{ n: number | string }>("SELECT COUNT(*) AS n FROM cimd_client_documents WHERE owner_subject_id = 'owner_before_sign_in'"))[0]?.n);
const stored = async () => (await rows<{ name: string; sign_in_name: string }>("SELECT name, sign_in_name FROM people"))[0];
const rosterName = async () => (await call("/owner/people?view=management")).body.people[0].name;

test("a claim from a page that has not seen another page's new name is refused, assigns nothing, and says what the server holds", async () => {
	const pageA = await check("Sam A", "sam");
	assert.equal(pageA.status, 200);
	assert.equal(pageA.body.claimOffered, true, "set-up: the only person is offered the claim");
	assert.equal(pageA.body.ownership.unowned["client metadata documents"], 2, "set-up: two documents under no person");

	// Another page saves a new display name on its own failed check.
	const pageB = await check("Sam B", "sam");
	assert.equal(pageB.body.displayName, "Sam B");
	assert.equal(pageB.body.invitingAllowed, false);

	const before = await unowned();
	const stale = await claim("Sam A", "sam");
	assert.equal(stale.status, 409);
	assert.equal(stale.body.error.code, "names_changed");
	assert.deepEqual({ name: stale.body.displayName, signIn: stale.body.signInName }, { name: "Sam B", signIn: "sam" });
	assert.equal(await unowned(), before, "nothing was assigned");
	assert.equal((await stored())?.name, "Sam B");
	assert.equal(await rosterName(), "Sam B");
});

test("the same goes for a sign-in name another page changed, and for a claim that sends no names", async () => {
	const pageB = await check("Sam B", "sam2");
	assert.equal(pageB.status, 200);
	assert.equal(pageB.body.signInName, "sam2");

	const before = await unowned();
	const stale = await claim("Sam B", "sam");
	assert.equal(stale.status, 409);
	assert.equal(stale.body.error.code, "names_changed");
	assert.equal(stale.body.signInName, "sam2");
	const none = await call("/owner/people/claim-unowned", {});
	assert.equal(none.status, 409);
	assert.equal(none.body.error.code, "names_changed");
	assert.equal(await unowned(), before, "nothing was assigned");
	assert.equal((await stored())?.sign_in_name, "sam2");
});

test("a claim with the names the server holds goes through, and every answer carries the stored names", async () => {
	const current = await check("  Sam B  ", "SAM2");
	assert.equal(current.body.displayName, "Sam B", "the answer is the stored name, trimmed");
	assert.equal(current.body.signInName, "sam2", "and the stored sign-in name, in lower case");
	const claimed = await claim(current.body.displayName, current.body.signInName);
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.claimed, 2);
	assert.equal(claimed.body.invitingAllowed, true);
	assert.deepEqual({ name: claimed.body.displayName, signIn: claimed.body.signInName }, { name: "Sam B", signIn: "sam2" });
	assert.equal(await unowned(), 0);
	assert.deepEqual(await stored(), { name: "Sam B", sign_in_name: "sam2" });
});

test("a page that is out of date after the check passed is shown the stored names, and nothing is written", async () => {
	const stale = await check("Sam A", "sam2");
	assert.equal(stale.status, 200);
	assert.equal(stale.body.invitingAllowed, true);
	assert.equal(stale.body.displayName, "Sam B", "the page must show this, not the name it sent");
	assert.equal((await stored())?.name, "Sam B");
	assert.equal(await rosterName(), "Sam B");
	const read = await call("/owner/people/first-invite");
	assert.equal(read.body.displayName, "Sam B");
	// The sign-in name was fixed when the check passed.
	const renamed = await check("Sam B", "sam");
	assert.equal(renamed.status, 409);
	assert.equal(renamed.body.error.code, "sign_in_name_locked");
});
