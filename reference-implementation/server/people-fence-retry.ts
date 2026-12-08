// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How the PostgreSQL people fence waits for the tables it locks.
 *
 * The fence locks several tables, `records` among them, for its whole run. The
 * server builds records indexes in the background just after it starts, with
 * `CREATE INDEX CONCURRENTLY`. That build holds a lock the fence needs, then
 * waits for every transaction that began earlier, the fence's among them.
 * PostgreSQL ends one side of the cycle with a deadlock error (40P01), and it
 * can end the fence. While the build only holds its lock, with no cycle yet,
 * the fence just waits behind it, and a build over a large table runs long.
 *
 * So every attempt waits for its locks a bounded time (`lock_timeout`, 55P03
 * when it runs out), a rolled-back attempt runs again after either error, and
 * the whole request stops after a total deadline with `PeopleFenceBusyError`,
 * which a route answers with a plain "try again" instead of hanging. Any other
 * error passes through at once. A fence body only reads and writes the
 * database, so a rolled-back attempt is safe to run again.
 */

const DEADLOCK_SQLSTATE = "40P01";
const LOCK_TIMEOUT_SQLSTATE = "55P03";

/** How long one attempt waits for any one lock. */
export const FENCE_LOCK_TIMEOUT_MS = 3_000;
/** How long the request tries in all before it answers that it is busy. */
export const FENCE_RETRY_DEADLINE_MS = 15_000;
const FIRST_DELAY_MS = 50;
const MAX_DELAY_MS = 400;

/** The fence could not get its locks in time, because the server is still busy finishing its start. */
export class PeopleFenceBusyError extends Error {
	readonly code = "people_fence_busy";
	constructor(options?: ErrorOptions) {
		super("The people fence could not get its table locks in time.", options);
		this.name = "PeopleFenceBusyError";
	}
}

/** What a route tells the person when it catches `PeopleFenceBusyError`. */
export const PEOPLE_FENCE_BUSY_MESSAGE =
	"DataConnect is still finishing its start-up. Try again in a moment.";

function isRetryable(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return code === DEADLOCK_SQLSTATE || code === LOCK_TIMEOUT_SQLSTATE;
}

export interface FenceRetryClock {
	now: () => number;
	sleep: (delayMs: number) => Promise<void>;
}

const realClock: FenceRetryClock = {
	now: () => Date.now(),
	sleep: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

/**
 * Run `attempt` until it succeeds, stopping at the first error that is not a
 * deadlock or a lock timeout, and at the total deadline. `attempt` receives
 * the lock wait it may use, never longer than what is left of the deadline.
 * The pause between attempts happens here, outside any transaction, so it
 * holds nothing the index build could wait on.
 */
export async function runFenceAttempts<T>(
	attempt: (lockTimeoutMs: number) => Promise<T>,
	options: {
		clock?: FenceRetryClock;
		deadlineMs?: number;
		lockTimeoutMs?: number;
	} = {},
): Promise<T> {
	const clock = options.clock ?? realClock;
	const deadlineMs = options.deadlineMs ?? FENCE_RETRY_DEADLINE_MS;
	const lockTimeoutMs = options.lockTimeoutMs ?? FENCE_LOCK_TIMEOUT_MS;
	const startedAt = clock.now();
	for (let n = 0; ; n += 1) {
		const left = deadlineMs - (clock.now() - startedAt);
		try {
			// biome-ignore lint/performance/noAwaitInLoops: each attempt must end before the next one starts.
			return await attempt(Math.max(1, Math.min(lockTimeoutMs, left)));
		} catch (error) {
			if (!isRetryable(error)) throw error;
			const delayMs = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** n);
			if (deadlineMs - (clock.now() - startedAt) <= delayMs) {
				throw new PeopleFenceBusyError({ cause: error });
			}
			await clock.sleep(delayMs);
		}
	}
}
