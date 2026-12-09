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
 * every busy answer is `people_busy`. When a pause or restore did commit and
 * only its answer was lost, the repeat answers 204 and runs the follow-up the
 * lost answer skipped: the person's runs are cancelled, or schedules resume.
 */

import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";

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

type CommitFault = "reset before it arrives" | "answer lost";
let commitFault: CommitFault | null = null;
const faultable = new WeakSet<object>();

/**
 * Lets the next fence COMMITs fail on the way: "reset before it arrives" never reaches the database (nothing is
 * kept); "answer lost" reaches it and applies, then the answer is lost. Only a fence transaction (one that took
 * the fence's SHARE ROW EXCLUSIVE lock) is touched, and every other query, including `pool.query`, passes through.
 */
function makeFaultable(client: pg.PoolClient): void {
	if (faultable.has(client)) return;
	faultable.add(client);
	const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
	let inFence = false;
	(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
		const text = typeof args[0] === "string" ? args[0] : "";
		if (/^LOCK TABLE .* IN SHARE ROW EXCLUSIVE MODE$/u.test(text)) inFence = true;
		if (text !== "COMMIT" || !inFence || commitFault === null) {
			if (text === "COMMIT" || text === "ROLLBACK") inFence = false;
			return query(...args);
		}
		inFence = false;
		const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
		if (commitFault === "reset before it arrives") return Promise.reject(reset);
		return query(...args).then(() => {
			throw reset;
		});
	};
}

async function whileFenceCommit<T>(fault: CommitFault, run: () => Promise<T>): Promise<T> {
	const pool = getPostgresPool();
	pool.on("acquire", makeFaultable);
	commitFault = fault;
	try {
		return await run();
	} finally {
		commitFault = null;
		pool.off("acquire", makeFaultable);
	}
}

async function errorCode(response: Response): Promise<string> {
	return ((await response.json()) as { error: { code: string } }).error.code;
}

test("allowing invitations answers people_outcome_unknown, with the same words, when COMMIT never gets an answer", { skip }, async () => {
	assert.ok(world);
	const { A } = world.people;
	const unknown = await whileFenceCommit("reset before it arrives", () =>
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

	const unknown = await whileFenceCommit("reset before it arrives", () => post("/owner/provider/enable", A.sessionCookie, { revision: "r" }));
	assert.equal(unknown.status, 503);
	assert.ok(Number(unknown.headers.get("retry-after")) > 0);
	assert.equal(await errorCode(unknown), "people_outcome_unknown");

	const settled = await post("/owner/provider/enable", A.sessionCookie, { revision: "r" });
	assert.equal(settled.status, 409, "with the fence free the request reaches its own answer");
});

test("a pause or restore that committed but lost its answer: the repeat answers 204 and runs the skipped follow-up", { skip }, async () => {
	assert.ok(world);
	const { A, B } = world.people;
	const { controller, schedulerManager } = world.server;
	assert.ok(controller && schedulerManager);
	const target = await createPeopleStore().findBySubject(B.subject);
	assert.ok(target);
	const path = `/owner/people/${target.personId}/access`;
	if (target.pausedAt === null) assert.equal((await post(path, A.sessionCookie, { action: "pause" })).status, 204);
	const cancelled = mock.method(controller, "cancelRunsForPerson");
	const refreshed = mock.method(schedulerManager, "refresh");
	try {
		const lostRestore = await whileFenceCommit("answer lost", () => post(path, A.sessionCookie, { action: "restore" }));
		assert.equal(await errorCode(lostRestore), "people_outcome_unknown");
		assert.equal((await createPeopleStore().findBySubject(B.subject))?.pausedAt, null, "the restore did commit");
		assert.equal(refreshed.mock.callCount(), 0, "the lost answer skipped resuming schedules");
		assert.equal((await post(path, A.sessionCookie, { action: "restore" })).status, 204, "the repeat is done, not refused");
		assert.equal(refreshed.mock.callCount(), 1, "the repeat resumed schedules");

		const lostPause = await whileFenceCommit("answer lost", () => post(path, A.sessionCookie, { action: "pause" }));
		assert.equal(await errorCode(lostPause), "people_outcome_unknown");
		assert.notEqual((await createPeopleStore().findBySubject(B.subject))?.pausedAt, null, "the pause did commit");
		assert.equal(cancelled.mock.calls.filter((call) => call.arguments[0] === B.subject).length, 0);
		assert.equal((await post(path, A.sessionCookie, { action: "pause" })).status, 204, "the repeat is done, not refused");
		assert.deepEqual(cancelled.mock.calls.map((call) => call.arguments[0]), [B.subject], "the repeat cancelled B's runs only");
	} finally {
		cancelled.mock.restore();
		refreshed.mock.restore();
	}
});
