// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the people fence retries when PostgreSQL cannot give it its table locks:
 * a deadlock (40P01) or a lock wait that ran out (55P03) runs the attempt again,
 * any other error escapes at once, and when the deadline passes the caller gets
 * `PeopleFenceBusyError` instead of a hang. A fake clock drives it, so nothing
 * here waits.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	FENCE_LOCK_TIMEOUT_MS,
	PeopleFenceBusyError,
	runFenceAttempts,
} from "../server/people-fence-retry.ts";

function fakeClock() {
	let now = 0;
	const pauses: number[] = [];
	return {
		pauses,
		clock: {
			now: () => now,
			sleep: async (delayMs: number) => {
				pauses.push(delayMs);
				now += delayMs;
			},
		},
		spend: (ms: number) => {
			now += ms;
		},
	};
}

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

for (const code of ["40P01", "55P03"]) {
	test(`attempt one gets ${code}, then a fresh attempt succeeds and its effect happens once`, async () => {
		const { clock, pauses } = fakeClock();
		const effects: string[] = [];
		const waits: number[] = [];
		const result = await runFenceAttempts(
			async (lockTimeoutMs) => {
				waits.push(lockTimeoutMs);
				if (waits.length === 1) throw pgError(code);
				effects.push("committed");
				return "done";
			},
			{ clock },
		);
		assert.equal(result, "done");
		assert.deepEqual(waits, [FENCE_LOCK_TIMEOUT_MS, FENCE_LOCK_TIMEOUT_MS]);
		assert.deepEqual(effects, ["committed"]);
		assert.deepEqual(pauses, [50]);
	});
}

test("an error that is not a deadlock or a lock timeout escapes on the first attempt", async () => {
	const { clock, pauses } = fakeClock();
	let attempts = 0;
	await assert.rejects(
		runFenceAttempts(
			async () => {
				attempts += 1;
				throw pgError("23505");
			},
			{ clock },
		),
		(error: unknown) => (error as { code?: string }).code === "23505",
	);
	assert.equal(attempts, 1);
	assert.deepEqual(pauses, []);
});

test("past the deadline the caller gets PeopleFenceBusyError, with the last error as its cause", async () => {
	const { clock, spend } = fakeClock();
	let attempts = 0;
	await assert.rejects(
		runFenceAttempts(
			async () => {
				attempts += 1;
				spend(3_000);
				throw pgError("55P03");
			},
			{ clock, deadlineMs: 10_000 },
		),
		(error: unknown) =>
			error instanceof PeopleFenceBusyError &&
			(error.cause as { code?: string }).code === "55P03",
	);
	assert.equal(attempts, 4);
});

test("an attempt never waits for a lock longer than what is left of the deadline", async () => {
	const { clock, spend } = fakeClock();
	const waits: number[] = [];
	await assert.rejects(
		runFenceAttempts(
			async (lockTimeoutMs) => {
				waits.push(lockTimeoutMs);
				spend(lockTimeoutMs);
				throw pgError("55P03");
			},
			{ clock, deadlineMs: 4_000 },
		),
		PeopleFenceBusyError,
	);
	assert.ok(waits.every((ms) => ms <= FENCE_LOCK_TIMEOUT_MS));
	assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 4_000);
});
