// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Faults for the PostgreSQL people fence, for route tests: a lock the fence needs is held past a short deadline
 * (the fence gives up as busy), or a fence COMMIT fails on the way (the outcome is unknown).
 */

import assert from "node:assert/strict";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { __setFenceDeadlineMsForTest } from "../../../server/people-fence-retry.ts";
import { getPostgresPool } from "../../../server/postgres-storage.ts";

/** Runs `run` while another session holds `people` and the fence's deadline is 150 ms, so the fence gives up as busy. */
export async function whileFenceIsBlocked<T>(connectionString: string | undefined, run: () => Promise<T>): Promise<T> {
	assert.ok(connectionString);
	const locker = new pg.Client({ connectionString });
	await locker.connect();
	__setFenceDeadlineMsForTest(150);
	try {
		// Blocks the fence's lock on people, and nothing that only reads it.
		await locker.query("BEGIN");
		await locker.query("LOCK TABLE people IN ROW EXCLUSIVE MODE");
		return await run();
	} finally {
		__setFenceDeadlineMsForTest(null);
		await locker.end();
	}
}

export type CommitFault = "reset before it arrives" | "answer lost";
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

export async function whileFenceCommit<T>(fault: CommitFault, run: () => Promise<T>): Promise<T> {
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

