// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the PostgreSQL people fence waits for the tables it locks, under one
 * deadline.
 *
 * The fence locks several tables for its whole run. Another transaction can
 * hold a lock it needs, and two transactions can wait for each other, so
 * PostgreSQL ends one with a deadlock error (40P01). Without a bound, the fence
 * would sit behind a long holder.
 *
 * One monotonic deadline covers the whole request: getting a connection, every
 * statement and every pause between attempts. Each attempt hands its remaining
 * time to the database (`lock_timeout`, and `statement_timeout` before every
 * statement), so the database cancels and rolls back by itself. No timer here
 * races a write: the only JavaScript timer races getting a connection, which
 * has written nothing, and a connection that arrives late goes straight back to
 * the pool. A COMMIT is never raced; once the work has finished, the fence
 * commits and answers, even when that is past the deadline.
 *
 * A lock wait that ran out (55P03) or a deadlock (40P01) rolls the attempt back
 * and runs it again after a short pause outside any transaction. Running out of
 * the deadline, in any form, throws `PeopleFenceBusyError`, which a route
 * answers with a 503 and its own "try again" words instead of hanging. Any
 * other error passes through at once. A fence body only reads and writes the
 * database, so a rolled-back attempt is safe to run again. The fence does not
 * lock `records`, so a background index build on it does not hold the fence up
 * (see OWNERSHIP_TABLES in people-upgrade.ts).
 */

const DEADLOCK_SQLSTATE = "40P01";
const LOCK_TIMEOUT_SQLSTATE = "55P03";
const STATEMENT_TIMEOUT_SQLSTATE = "57014";

/** How long one attempt waits for any one lock. */
export const FENCE_LOCK_TIMEOUT_MS = 500;
/** How long the request tries in all before it answers that it is busy. */
export const FENCE_RETRY_DEADLINE_MS = 15_000;
const FIRST_DELAY_MS = 25;
const MAX_DELAY_MS = 200;

/** The fence could not finish in time. Nothing it did was kept. */
export class PeopleFenceBusyError extends Error {
	readonly code = "people_fence_busy";
	constructor(options?: ErrorOptions) {
		super("The people fence could not finish before its deadline.", options);
		this.name = "PeopleFenceBusyError";
	}
}

/** Thrown by a fence attempt that finds the deadline already passed before it starts a statement. */
export class FenceDeadlineReached extends Error {
	constructor() {
		super("The people fence reached its deadline.");
		this.name = "FenceDeadlineReached";
	}
}

/** How long, and how much of it, an attempt may use. */
export interface FenceBudget {
	/** Milliseconds left of the whole request; zero or less means the deadline has passed. */
	remainingMs: () => number;
	/** The longest this attempt waits for one lock. */
	lockTimeoutMs: number;
}

function isRetryable(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return code === DEADLOCK_SQLSTATE || code === LOCK_TIMEOUT_SQLSTATE;
}

function isDeadlineReached(error: unknown): boolean {
	return (
		error instanceof FenceDeadlineReached ||
		(error as { code?: string } | null)?.code === STATEMENT_TIMEOUT_SQLSTATE
	);
}

export interface FenceRetryClock {
	/** A monotonic reading in milliseconds. */
	now: () => number;
	sleep: (delayMs: number) => Promise<void>;
}

const realClock: FenceRetryClock = {
	now: () => performance.now(),
	sleep: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

let deadlineForTest: number | null = null;

/** Test seam: shorten the deadline of every fence. Pass null to restore it. */
export function __setFenceDeadlineMsForTest(ms: number | null): void {
	deadlineForTest = ms;
}

/**
 * Run `attempt` until it succeeds, stopping at the first error that is neither
 * a deadlock nor a lock timeout, and at the deadline. The pause between
 * attempts happens here, outside any transaction, so it holds nothing another
 * transaction could wait on.
 */
export async function runFenceAttempts<T>(
	attempt: (budget: FenceBudget) => Promise<T>,
	options: {
		clock?: FenceRetryClock;
		deadlineMs?: number;
		lockTimeoutMs?: number;
	} = {},
): Promise<T> {
	const clock = options.clock ?? realClock;
	const deadlineMs = options.deadlineMs ?? deadlineForTest ?? FENCE_RETRY_DEADLINE_MS;
	const lockTimeoutMs = options.lockTimeoutMs ?? FENCE_LOCK_TIMEOUT_MS;
	const startedAt = clock.now();
	const remainingMs = () => deadlineMs - (clock.now() - startedAt);
	for (let n = 0; ; n += 1) {
		if (remainingMs() <= 0) throw new PeopleFenceBusyError();
		try {
			// biome-ignore lint/performance/noAwaitInLoops: each attempt must end before the next one starts.
			return await attempt({
				lockTimeoutMs: Math.max(1, Math.min(lockTimeoutMs, Math.floor(remainingMs()))),
				remainingMs,
			});
		} catch (error) {
			if (isDeadlineReached(error)) throw new PeopleFenceBusyError({ cause: error });
			if (!isRetryable(error)) throw error;
			const delayMs = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** n);
			if (remainingMs() <= delayMs) throw new PeopleFenceBusyError({ cause: error });
			await clock.sleep(delayMs);
		}
	}
}
