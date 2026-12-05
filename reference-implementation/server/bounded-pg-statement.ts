// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One PostgreSQL statement with a bound on every phase of getting it done.
 *
 * `SET LOCAL statement_timeout` only counts once the pool has handed over a connection and BEGIN has run. A pool
 * that cannot give a connection, or a BEGIN or COMMIT that never answers, would leave the caller waiting for ever.
 * Here the acquire, BEGIN, the timeout setting, the statement and COMMIT each have a client-side limit. A
 * connection whose call timed out is in an unknown state, so it is destroyed rather than returned to the pool.
 *
 * The statement's own limit is the server's `statement_timeout`; the phase limit is larger, so the server cancels a
 * slow statement first and the connection stays usable.
 */

import type { QueryResultRow } from "pg";

export interface StatementResult {
  rowCount: number | null;
  rows: QueryResultRow[];
}

export interface BoundedClient {
  query(config: string | { text: string; values?: readonly unknown[] }): Promise<StatementResult>;
  release(destroy?: boolean | Error): void;
}

export interface BoundedPool {
  connect(): Promise<BoundedClient>;
}

/** What set a statement's limit: the run's own deadline (the time it had left), or a configured limit. */
export type StatementLimit = "deadline" | "configured";

export interface StatementBounds {
  /** How long one phase (acquire, BEGIN, set, statement, COMMIT) may take before it is given up on. */
  phaseTimeoutMs: number;
  /** The server-side limit for the statement itself. */
  statementTimeoutMs: number;
  /**
   * What set `statementTimeoutMs`. Kept with a timeout error, so a caller can tell the run's deadline cancelling the
   * statement (`endedByDeadline`) from a configured limit or another cancellation. Default behaviour is unchanged.
   */
  limitedBy?: StatementLimit;
}

export interface TimeoutOrigin {
  boundMs: number;
  limitedBy: StatementLimit | undefined;
  phase: string;
  ranMs: number;
}

/** Which bound, in which phase and after how long, a timeout error came from. Kept beside the error, never on it. */
const timeoutOrigins = new WeakMap<object, TimeoutOrigin>();

/** How much of its limit a cancelled statement must have used to count as having reached it. */
const REACHED_LIMIT_SHARE = 0.9;

/** The server's own words for a statement the statement timeout ended; an explicit cancel says "due to user request". */
const SERVER_TIMEOUT_MESSAGE = /due to statement timeout/u;

/**
 * True only for a stop that can be shown to be ours: the server says the statement timeout ended it (SQLSTATE 57014
 * and its own "due to statement timeout"), the timeout armed was the run's deadline, and the statement ran for about
 * that long. SQLSTATE 57014 alone proves nothing: an administrator's `pg_cancel_backend` gives it too, with "due to
 * user request", whenever it lands. That, a configured limit, a phase limit (acquire, BEGIN, COMMIT, or a server that
 * did not answer the cancel) and a cancellation that arrives early are failures the caller sees. A server that words
 * its messages in another language is never told apart this way, so its stops are failures too: the safe side.
 */
export function endedByDeadline(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const origin = timeoutOrigins.get(error);
  return (
    origin?.limitedBy === "deadline" &&
    origin.phase === "statement" &&
    (error as { code?: unknown }).code === "57014" &&
    SERVER_TIMEOUT_MESSAGE.test(String((error as { message?: unknown }).message)) &&
    origin.ranMs >= origin.boundMs * REACHED_LIMIT_SHARE
  );
}

/**
 * Which bound, in which phase and after how long a timeout error came from, or undefined for any other error. SQLSTATE
 * 57014 is also what an explicit cancel (`pg_cancel_backend`) gives, so this says which bound was armed, not that it was
 * the bound that fired: a caller that reports a stop reports this beside the server's own message.
 */
export function timeoutOriginOf(error: unknown): TimeoutOrigin | undefined {
  return typeof error === "object" && error !== null ? timeoutOrigins.get(error) : undefined;
}

/** `startedAt` is a `performance.now()` reading: a monotonic clock, so a step of the wall clock cannot change what a statement is said to have run. */
function noteOrigin(error: unknown, phase: string, startedAt: number, bounds: StatementBounds): void {
  if (typeof error === "object" && error !== null && isBoundTimeout(error)) {
    timeoutOrigins.set(error, {
      boundMs: bounds.statementTimeoutMs,
      limitedBy: bounds.limitedBy,
      phase,
      ranMs: performance.now() - startedAt,
    });
  }
}

class PhaseTimeoutError extends Error {
  constructor(phase: string, ms: number) {
    super(`postgres ${phase} did not finish within ${ms} ms`);
    this.name = "PhaseTimeoutError";
  }
}

/** True when the error is a bound of this module running out: the server cancelling the statement, or a phase limit. */
export function isBoundTimeout(error: unknown): boolean {
  return (
    error instanceof PhaseTimeoutError ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "57014")
  );
}

async function within<T>(work: Promise<T>, phase: string, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PhaseTimeoutError(phase, ms)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function boundedPostgresStatement(
  pool: BoundedPool,
  sql: string,
  params: readonly unknown[],
  bounds: StatementBounds
): Promise<StatementResult> {
  const { phaseTimeoutMs, statementTimeoutMs } = bounds;
  const connecting = pool.connect();
  let client: BoundedClient;
  const acquiring = performance.now();
  try {
    client = await within(connecting, "acquire", phaseTimeoutMs);
  } catch (error) {
    noteOrigin(error, "acquire", acquiring, bounds);
    // A connection that arrives after the bound is given straight back; it is not used.
    connecting.then(
      (late) => late.release(),
      () => undefined
    );
    throw error;
  }

  let destroy = false;
  const step = async <T>(phase: string, work: Promise<T>): Promise<T> => {
    const startedAt = performance.now();
    try {
      return await within(work, phase, phaseTimeoutMs);
    } catch (error) {
      noteOrigin(error, phase, startedAt, bounds);
      destroy ||= error instanceof PhaseTimeoutError;
      throw error;
    }
  };
  try {
    await step("begin", client.query("BEGIN"));
    await step("set", client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.trunc(statementTimeoutMs))}`));
    const result = await step("statement", client.query({ text: sql, values: params }));
    await step("commit", client.query("COMMIT"));
    return result;
  } catch (error) {
    if (!destroy) {
      try {
        await step("rollback", client.query("ROLLBACK"));
      } catch {
        // The original error is the one worth reporting; a connection that cannot roll back is destroyed.
        destroy = true;
      }
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}
