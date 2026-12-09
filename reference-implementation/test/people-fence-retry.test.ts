// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the people fence retries under one deadline: a deadlock (40P01) or a lock
 * wait that ran out (55P03) runs the attempt again after a short, growing
 * pause; a statement the database cancelled for the deadline (57014), or an
 * attempt that finds the deadline passed, ends the request at once with
 * `PeopleFenceBusyError`; any other error escapes on the first attempt. A fake
 * monotonic clock drives it, so nothing here waits.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	FENCE_LOCK_TIMEOUT_MS,
	FenceDeadlineReached,
	PeopleFenceBusyError,
	runFenceAttempts,
} from "../server/people-fence-retry.ts";

function fakeClock() {
	let now = 1_000;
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
			async (budget) => {
				waits.push(budget.lockTimeoutMs);
				if (waits.length === 1) throw pgError(code);
				effects.push("committed");
				return "done";
			},
			{ clock },
		);
		assert.equal(result, "done");
		assert.deepEqual(waits, [FENCE_LOCK_TIMEOUT_MS, FENCE_LOCK_TIMEOUT_MS]);
		assert.deepEqual(effects, ["committed"]);
		assert.deepEqual(pauses, [25]);
	});
}

test("the pause between attempts grows and stops growing", async () => {
	const { clock, pauses } = fakeClock();
	let attempts = 0;
	await runFenceAttempts(
		async () => {
			attempts += 1;
			if (attempts <= 6) throw pgError("55P03");
		},
		{ clock },
	);
	assert.deepEqual(pauses, [25, 50, 100, 200, 200, 200]);
});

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

for (const [name, error] of [
	["a statement the database cancelled for the deadline (57014)", pgError("57014")],
	["an attempt that finds the deadline passed", new FenceDeadlineReached()],
] as const) {
	test(`${name} ends the request at once with PeopleFenceBusyError`, async () => {
		const { clock, pauses } = fakeClock();
		let attempts = 0;
		await assert.rejects(
			runFenceAttempts(
				async () => {
					attempts += 1;
					throw error;
				},
				{ clock },
			),
			(thrown: unknown) => thrown instanceof PeopleFenceBusyError && thrown.cause === error,
		);
		assert.equal(attempts, 1);
		assert.deepEqual(pauses, []);
	});
}

test("past the deadline the caller gets PeopleFenceBusyError, with the last error as its cause", async () => {
	const { clock, spend } = fakeClock();
	let attempts = 0;
	await assert.rejects(
		runFenceAttempts(
			async () => {
				attempts += 1;
				spend(500);
				throw pgError("55P03");
			},
			{ clock, deadlineMs: 2_000 },
		),
		(error: unknown) =>
			error instanceof PeopleFenceBusyError && (error.cause as { code?: string }).code === "55P03",
	);
	assert.ok(attempts >= 2 && attempts <= 4, `attempts: ${attempts}`);
});

test("an attempt never waits for a lock longer than what is left of the deadline, and sees the time left", async () => {
	const { clock, spend } = fakeClock();
	const seen: { lock: number; left: number }[] = [];
	await assert.rejects(
		runFenceAttempts(
			async (budget) => {
				seen.push({ lock: budget.lockTimeoutMs, left: budget.remainingMs() });
				spend(budget.lockTimeoutMs);
				throw pgError("55P03");
			},
			{ clock, deadlineMs: 900 },
		),
		PeopleFenceBusyError,
	);
	assert.ok(seen.every(({ lock, left }) => lock <= FENCE_LOCK_TIMEOUT_MS && lock <= left));
	assert.ok(seen.at(0)?.left === 900);
	assert.ok(seen.every(({ left }, index) => index === 0 || left < (seen[index - 1]?.left ?? 0)));
});
