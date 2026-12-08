// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One fence attempt on a connection that stops answering. A fake connection
 * never answers a chosen statement; the attempt must give up on its own bound
 * (milliseconds here, from the budget), destroy the connection instead of
 * returning it to the pool, and say which kind of giving up it was: nothing
 * committed (busy) when the statement before COMMIT hung, outcome unknown when
 * COMMIT itself hung. No test waits for more than a few tens of milliseconds.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	FenceClientTimeout,
	PeopleFenceBusyError,
	PeopleFenceOutcomeUnknownError,
	runFenceAttempts,
} from "../server/people-fence-retry.ts";
import { type FenceConnection, runFenceOnClient } from "../server/people-fence-transaction.ts";

const GRACE_MS = 20;

function fakeConnection(hangOn?: RegExp) {
	const sent: string[] = [];
	const released: (boolean | undefined)[] = [];
	const connection: FenceConnection = {
		query: (text) => {
			sent.push(text);
			if (hangOn?.test(text)) return new Promise(() => undefined);
			return Promise.resolve({ rows: [], rowCount: 0 });
		},
		release: (destroy) => {
			released.push(destroy);
		},
	};
	return { connection, sent, released };
}

function budgetOf(totalMs: number) {
	const startedAt = performance.now();
	return { lockTimeoutMs: 5, remainingMs: () => totalMs - (performance.now() - startedAt) };
}

const toPostgres = (sql: string) => sql;

test("a statement before COMMIT that gets no answer ends the attempt as busy and destroys the connection", async () => {
	for (const hang of [/^BEGIN$/u, /^SET LOCAL lock_timeout/u, /^LOCK TABLE/u, /^UPDATE people/u]) {
		const { connection, sent, released } = fakeConnection(hang);
		await assert.rejects(
			runFenceAttempts(
				(budget) =>
					runFenceOnClient(
						connection,
						budget,
						["people"],
						(tx) => tx.exec("UPDATE people SET name = ?", ["x"]),
						toPostgres,
						GRACE_MS,
					),
				{ deadlineMs: 25 },
			),
			(error: unknown) => error instanceof PeopleFenceBusyError && error.cause instanceof FenceClientTimeout,
			String(hang),
		);
		assert.deepEqual(released, [true], `${hang}: destroyed, never returned to the pool`);
		assert.equal(sent.includes("ROLLBACK"), false, `${hang}: no ROLLBACK on a connection that is not answering`);
		assert.equal(sent.includes("COMMIT"), false, `${hang}: COMMIT was never sent`);
	}
});

test("a COMMIT that gets no answer leaves the outcome unknown, not busy", async () => {
	const { connection, sent, released } = fakeConnection(/^COMMIT$/u);
	await assert.rejects(
		runFenceAttempts(
			(budget) => runFenceOnClient(connection, budget, ["people"], async () => "done", toPostgres, GRACE_MS),
			{ deadlineMs: 25 },
		),
		(error: unknown) =>
			error instanceof PeopleFenceOutcomeUnknownError && !(error instanceof PeopleFenceBusyError),
	);
	assert.deepEqual(released, [true]);
	assert.equal(sent.includes("ROLLBACK"), false);
});

test("a ROLLBACK that gets no answer destroys the connection and the original error is the one thrown", async () => {
	const { connection, released } = fakeConnection(/^ROLLBACK$/u);
	await assert.rejects(
		runFenceOnClient(
			connection,
			budgetOf(1_000),
			["people"],
			async () => {
				throw new Error("the work failed");
			},
			toPostgres,
			GRACE_MS,
		),
		/the work failed/u,
	);
	assert.deepEqual(released, [true]);
});

test("a work error rolls back and returns the connection to the pool", async () => {
	const { connection, sent, released } = fakeConnection();
	await assert.rejects(
		runFenceOnClient(
			connection,
			budgetOf(1_000),
			["people"],
			async () => {
				throw new Error("the work failed");
			},
			toPostgres,
			GRACE_MS,
		),
		/the work failed/u,
	);
	assert.equal(sent.at(-1), "ROLLBACK");
	assert.deepEqual(released, [undefined]);
});

test("a finished attempt commits, in order, and returns the connection to the pool", async () => {
	const { connection, sent, released } = fakeConnection();
	const value = await runFenceOnClient(
		connection,
		budgetOf(1_000),
		["people", "people_install_state"],
		async (tx) => {
			await tx.query("SELECT 1");
			return "done";
		},
		toPostgres,
		GRACE_MS,
	);
	assert.equal(value, "done");
	assert.equal(sent[0], "BEGIN");
	assert.match(sent[1] ?? "", /^SET LOCAL lock_timeout = 5$/u);
	assert.match(sent[2] ?? "", /^SET LOCAL statement_timeout = \d+$/u);
	assert.equal(sent[3], "LOCK TABLE people, people_install_state IN SHARE ROW EXCLUSIVE MODE");
	assert.equal(sent.at(-1), "COMMIT");
	assert.deepEqual(released, [false]);
});

test("a request that used its whole deadline still gets the grace to COMMIT", async () => {
	const { connection, sent } = fakeConnection();
	const value = await runFenceOnClient(
		connection,
		budgetOf(10),
		["people"],
		async () => {
			// Exception: the work must outlast the 10 ms budget so the COMMIT starts past the deadline.
			await new Promise((resolve) => setTimeout(resolve, 15));
			return "done";
		},
		toPostgres,
		GRACE_MS * 5,
	);
	assert.equal(value, "done");
	assert.equal(sent.at(-1), "COMMIT");
});
