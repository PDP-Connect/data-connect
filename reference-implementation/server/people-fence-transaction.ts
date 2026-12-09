// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One people-fence attempt on one PostgreSQL connection, with a client-side
 * bound on every statement (see people-fence-retry.ts for the whole design).
 *
 * The database bounds what it can: `lock_timeout` for each lock wait, and
 * `statement_timeout` set to the time left before every statement. A connection
 * that stops answering cannot be bounded by the database, so every statement
 * this attempt sends, BEGIN, COMMIT and ROLLBACK included, also races a timer
 * built from the same deadline, and a connection that missed its bound is
 * destroyed, never returned to the pool. COMMIT and ROLLBACK get at least
 * `graceMs`, so a request that spent its whole deadline can still finish
 * cleanly.
 *
 * Before the COMMIT is sent, a missed bound means nothing was committed
 * (`FenceClientTimeout`, answered as busy). Once the COMMIT is sent, anything
 * but an answer from the server leaves the outcome unknown
 * (`PeopleFenceOutcomeUnknownError`): no answer in time, or a connection that
 * closes or resets before it answers. An error the server itself sends for the
 * COMMIT (a `DatabaseError`, such as a deadlock) means the server ended the
 * transaction, so it keeps its own error and a retry stays possible, except the
 * errors PostgreSQL itself sends when it cannot say how a statement ended (a
 * lost connection, a shutdown, "statement completion unknown", a system or
 * internal error): those are unknown too.
 */

import { DatabaseError, type QueryResultRow } from "pg";

import {
	type FenceBudget,
	FenceClientTimeout,
	FenceDeadlineReached,
	PeopleFenceOutcomeUnknownError,
} from "./people-fence-retry.ts";
import type { FenceTransaction } from "./stores/people-store.ts";

/** The part of a pooled connection the attempt uses. */
export interface FenceConnection {
	query(text: string, params?: unknown[]): Promise<{ rows: QueryResultRow[]; rowCount: number | null }>;
	release(destroy?: boolean): void;
}

/** How long COMMIT and ROLLBACK may take at least, even when the deadline has passed. */
export const FENCE_FINISH_GRACE_MS = 2_000;

export async function runFenceOnClient<T>(
	client: FenceConnection,
	budget: FenceBudget,
	lockTables: readonly string[],
	body: (tx: FenceTransaction) => Promise<T>,
	toPostgres: (sql: string) => string,
	graceMs: number = FENCE_FINISH_GRACE_MS,
): Promise<T> {
	let destroy = false;
	const left = () => Math.floor(budget.remainingMs());

	const send = async (phase: string, text: string, params: unknown[], ms: number) => {
		let timer: NodeJS.Timeout | undefined;
		const pending = client.query(text, params);
		pending.catch(() => undefined);
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new FenceClientTimeout(phase)), Math.max(1, ms));
				}),
			]);
		} catch (error) {
			if (error instanceof FenceClientTimeout) destroy = true;
			throw error;
		} finally {
			clearTimeout(timer);
		}
	};
	const startBounded = (phase: string, text: string, params: unknown[]) => {
		const time = left();
		if (time <= 0) throw new FenceDeadlineReached();
		return send(phase, text, params, time);
	};
	const bounded = async (phase: string, text: string, params: unknown[]) => {
		const time = left();
		if (time <= 0) throw new FenceDeadlineReached();
		await send(`${phase} setup`, `SET LOCAL statement_timeout = ${time}`, [], time);
		return startBounded(phase, text, params);
	};

	try {
		await startBounded("BEGIN", "BEGIN", []);
		await send("lock_timeout setup", `SET LOCAL lock_timeout = ${Math.floor(budget.lockTimeoutMs)}`, [], Math.max(1, left()));
		await bounded("LOCK TABLE", `LOCK TABLE ${[...lockTables].join(", ")} IN SHARE ROW EXCLUSIVE MODE`, []);
		const value = await body({
			exec: async (sql, params = []) =>
				(await bounded("a statement", toPostgres(sql), [...params])).rowCount ?? 0,
			query: async <R extends QueryResultRow>(sql: string, params: readonly unknown[] = []) =>
				(await bounded("a statement", toPostgres(sql), [...params])).rows as R[],
		});
		try {
			await send("COMMIT", "COMMIT", [], Math.max(left(), graceMs));
		} catch (error) {
			if (serverEndedTransaction(error)) throw error;
			// No settled answer from the server: the transaction may have committed. Never reuse this connection.
			destroy = true;
			throw new PeopleFenceOutcomeUnknownError({ cause: error });
		}
		client.release(destroy);
		return value;
	} catch (error) {
		if (destroy) {
			client.release(true);
		} else {
			try {
				await send("ROLLBACK", "ROLLBACK", [], Math.max(left(), graceMs));
				client.release();
			} catch {
				// A connection that cannot roll back is in an unknown state: drop it rather than reuse it.
				client.release(true);
			}
		}
		throw error;
	}
}

/** SQLSTATEs that do not settle how a COMMIT ended: connection exceptions, completion unknown, shutdowns, system and internal errors. */
const UNSETTLED_SQLSTATE = /^(08|58|XX)|^(40003|57P01|57P02|57P03)$/u;

/** Whether `error` is the server's own answer that it ended the transaction without committing it. */
function serverEndedTransaction(error: unknown): boolean {
	return error instanceof DatabaseError && !UNSETTLED_SQLSTATE.test(error.code ?? "");
}
