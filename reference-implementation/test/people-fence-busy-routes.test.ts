// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person's request gets when the people fence cannot finish before its
 * deadline: a 503 with `Retry-After` and the action's own "try again" words,
 * for the first-invite check and for a person-access action. The deadline is
 * shortened for the test, and another session holds a lock the fence needs
 * (readers are not held up by it, so the request reaches the fence). Nothing
 * the request did is kept, and the same request works once the lock is gone.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { __setFenceDeadlineMsForTest } from "../server/people-fence-retry.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const { Client } = pg;
const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

let world: PeopleWorld | undefined;
let locker: InstanceType<typeof Client> | undefined;

before(async () => {
	if (skip) return;
	world = await startPeopleWorld();
	locker = new Client({ connectionString: configuredPostgresTestUrl });
	await locker.connect();
});

after(async () => {
	__setFenceDeadlineMsForTest(null);
	await locker?.end();
	await world?.close();
});

function post(path: string, cookie: string, body: object) {
	assert.ok(world);
	return fetch(new URL(path, world.asUrl), {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
		redirect: "manual",
	});
}

async function whileFenceIsBlocked<T>(run: () => Promise<T>): Promise<T> {
	assert.ok(locker);
	__setFenceDeadlineMsForTest(150);
	// Blocks the fence's lock on people, and nothing that only reads it.
	await locker.query("BEGIN");
	await locker.query("LOCK TABLE people IN ROW EXCLUSIVE MODE");
	try {
		return await run();
	} finally {
		await locker.query("ROLLBACK");
		__setFenceDeadlineMsForTest(null);
	}
}

async function assertBusy(response: Response, words: string): Promise<void> {
	assert.equal(response.status, 503);
	assert.ok(Number(response.headers.get("retry-after")) > 0, "Retry-After tells a program when to try again");
	const body = (await response.json()) as { error: { code: string; message: string } };
	assert.equal(body.error.message, words);
	assert.doesNotMatch(body.error.message, /start/iu);
}

test("allowing invitations answers 503 with its own words when the fence cannot finish, then works", { skip }, async () => {
	assert.ok(world);
	const { A } = world.people;
	const before = await createPeopleStore().findBySubject(A.subject);
	const markBefore = await createPeopleStore().readInvitingAllowedAt();
	const busy = await whileFenceIsBlocked(() =>
		post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" }),
	);
	await assertBusy(busy, "Couldn't turn on invitations. Try again.");
	assert.equal(await createPeopleStore().readInvitingAllowedAt(), markBefore, "the busy request kept nothing");
	assert.equal((await createPeopleStore().findBySubject(A.subject))?.signInName, before?.signInName);

	const retried = await post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" });
	assert.equal(retried.status, 200);
});

test("pausing a person answers 503 with its own words when the fence cannot finish, then works", { skip }, async () => {
	assert.ok(world);
	const { A, B } = world.people;
	const target = await createPeopleStore().findBySubject(B.subject);
	assert.ok(target);
	const path = `/owner/people/${target.personId}/access`;
	const busy = await whileFenceIsBlocked(() => post(path, A.sessionCookie, { action: "pause" }));
	await assertBusy(busy, "Could not update this person. Try again.");
	assert.equal((await createPeopleStore().findBySubject(B.subject))?.pausedAt, null, "the busy request kept nothing");

	const retried = await post(path, A.sessionCookie, { action: "pause" });
	assert.equal(retried.status, 204);
});
