// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person's request gets when the people fence cannot finish before its
 * deadline: a 503 with `Retry-After` and the action's own "try again" words,
 * for the first-invite check and for a person-access action. The deadline is
 * shortened for the test, and another session holds a lock the fence needs
 * (readers are not held up by it, so the request reaches the fence). Nothing
 * the request did is kept, and the same request works once the lock is gone.
 * The unknown-outcome answer is reached through the same routes by a pooled
 * connection that resets when COMMIT is sent: the first invite and the sign-in
 * service enable answer 503 `people_outcome_unknown` with the same words, and
 * every busy answer is `people_busy`.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { __setFenceDeadlineMsForTest } from "../server/people-fence-retry.ts";
import { getPostgresPool } from "../server/postgres-storage.ts";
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

/** Runs `run` while every pooled connection resets as soon as COMMIT is sent, as a dropped network would. */
async function whileCommitResets<T>(run: () => Promise<T>): Promise<T> {
	const pool = getPostgresPool();
	const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
	(pool as unknown as { connect: () => Promise<pg.PoolClient> }).connect = async () => {
		const client = await connect();
		const query = client.query.bind(client) as (...args: unknown[]) => unknown;
		(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) =>
			args[0] === "COMMIT"
				? Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))
				: query(...args);
		return client;
	};
	try {
		return await run();
	} finally {
		(pool as unknown as { connect: () => Promise<pg.PoolClient> }).connect = connect;
	}
}

async function errorCode(response: Response): Promise<string> {
	return ((await response.json()) as { error: { code: string } }).error.code;
}

test("allowing invitations answers people_outcome_unknown, with the same words, when COMMIT never gets an answer", { skip }, async () => {
	assert.ok(world);
	const { A } = world.people;
	const unknown = await whileCommitResets(() =>
		post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" }),
	);
	const body = (await unknown.clone().json()) as { error: { code: string } };
	assert.equal(body.error.code, "people_outcome_unknown");
	await assertBusy(unknown, "Couldn't turn on invitations. Try again.");
	const retried = await post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" });
	assert.equal(retried.status, 200, "repeating it is safe");
});

test("turning on the sign-in service answers people_busy when the fence cannot finish and people_outcome_unknown when COMMIT gets no answer", { skip }, async () => {
	assert.ok(world);
	const { A } = world.people;
	const busy = await whileFenceIsBlocked(() => post("/owner/provider/enable", A.sessionCookie, { revision: "r" }));
	assert.equal(busy.status, 503);
	assert.ok(Number(busy.headers.get("retry-after")) > 0);
	assert.equal(await errorCode(busy), "people_busy");

	const unknown = await whileCommitResets(() => post("/owner/provider/enable", A.sessionCookie, { revision: "r" }));
	assert.equal(unknown.status, 503);
	assert.ok(Number(unknown.headers.get("retry-after")) > 0);
	assert.equal(await errorCode(unknown), "people_outcome_unknown");

	const settled = await post("/owner/provider/enable", A.sessionCookie, { revision: "r" });
	assert.equal(settled.status, 409, "with the fence free the request reaches its own answer");
});
