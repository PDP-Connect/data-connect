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
 * connection that resets when COMMIT is sent: the first invite answers 503
 * `people_outcome_unknown` with the same words, and every busy answer is
 * `people_busy` (the sign-in service enable route is checked the same way in
 * people-provider-sign-in.test.ts, which runs with a public origin). When a pause, remove or restore did commit and
 * only its answer was lost, the repeat answers 204 and runs the follow-up the
 * lost answer skipped: the person's runs are cancelled (pause, remove), or a
 * schedule refresh is started (restore).
 */

import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";

import { createPeopleStore } from "../server/stores/people-store.ts";
import { whileFenceCommit, whileFenceIsBlocked } from "./helpers/people/fence-faults.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

let world: PeopleWorld | undefined;

before(async () => {
	if (skip) return;
	world = await startPeopleWorld();
});

after(async () => {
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
	const busy = await whileFenceIsBlocked(configuredPostgresTestUrl, () =>
		post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" }),
	);
	await assertBusy(busy, "Couldn’t turn on invitations. Try again.");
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
	const busy = await whileFenceIsBlocked(configuredPostgresTestUrl, () => post(path, A.sessionCookie, { action: "pause" }));
	await assertBusy(busy, "Could not update this person. Try again.");
	assert.equal((await createPeopleStore().findBySubject(B.subject))?.pausedAt, null, "the busy request kept nothing");

	const retried = await post(path, A.sessionCookie, { action: "pause" });
	assert.equal(retried.status, 204);
});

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
	await assertBusy(unknown, "Couldn’t turn on invitations. Try again.");
	const retried = await post("/owner/people/first-invite", A.sessionCookie, { signInName: "ada" });
	assert.equal(retried.status, 200, "repeating it is safe");
});

test("a pause, restore or remove that committed but lost its answer: the repeat answers 204 and runs the skipped follow-up", { skip }, async () => {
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

		const lostRemove = await whileFenceCommit("answer lost", () => post(path, A.sessionCookie, { action: "remove" }));
		assert.equal(await errorCode(lostRemove), "people_outcome_unknown");
		assert.notEqual((await createPeopleStore().findBySubject(B.subject))?.removedAt, null, "the removal did commit");
		assert.equal(cancelled.mock.callCount(), 1, "the lost answer skipped cancelling B's runs");
		assert.equal((await post(path, A.sessionCookie, { action: "remove" })).status, 204, "the repeat is done, not refused");
		assert.deepEqual(cancelled.mock.calls.map((call) => call.arguments[0]), [B.subject, B.subject], "the repeat cancelled B's runs");
		assert.equal((await post(path, A.sessionCookie, { action: "restore" })).status, 204);
	} finally {
		cancelled.mock.restore();
		refreshed.mock.restore();
	}
});
