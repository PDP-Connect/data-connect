// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One PostgreSQL transaction on one pooled connection, with an optional client-side bound on every phase.
 *
 * Without `bounds` this is the transaction every caller already had: BEGIN, the work, COMMIT; on failure ROLLBACK (a
 * ROLLBACK that fails does not hide the original error); the connection goes back to the pool.
 *
 * With `bounds`, each phase (getting a connection, BEGIN, the statement timeout setting, setup, the work, COMMIT and
 * ROLLBACK) has a limit, so a pool that cannot give a connection or a call that never answers ends the transaction with
 * an error instead of waiting for ever. A server-side `statement_timeout` is set inside the transaction as well, and it
 * is the smaller limit, so the server cancels a slow statement first and the connection stays usable. A connection in
 * an unknown state is destroyed, never returned to the pool: one whose call timed out, or whose ROLLBACK failed or
 * timed out. A connection that arrives after its acquire limit is given straight back, unused. The error reported is
 * always the original one.
 */

export interface PostgresTransactionBounds {
  /** How long one phase may take before it is given up on. */
  phaseTimeoutMs: number;
  /** The server-side `SET LOCAL statement_timeout`; larger than this is the phase limit's job. Omit to set none. */
  statementTimeoutMs?: number;
}

export interface TransactionClient {
  query(text: string): Promise<unknown>;
  release(destroy?: boolean | Error): void;
}

class PhaseTimeoutError extends Error {
  constructor(phase: string, ms: number) {
    super(`postgres ${phase} did not finish within ${ms} ms`);
    this.name = "PhaseTimeoutError";
  }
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

async function acquireWithin<C extends TransactionClient>(
  pool: { connect(): Promise<C> },
  bounds: PostgresTransactionBounds
): Promise<C> {
  const connecting = pool.connect();
  try {
    return await within(connecting, "acquire", bounds.phaseTimeoutMs);
  } catch (error) {
    // A connection that arrives after the bound is given straight back; it is not used.
    connecting.then(
      (late) => late.release(),
      () => undefined
    );
    throw error;
  }
}

export async function runPostgresTransaction<C extends TransactionClient, T>(
  pool: { connect(): Promise<C> },
  work: (client: C) => Promise<T>,
  options: { prepare?: (client: C) => Promise<void>; bounds?: PostgresTransactionBounds | undefined } = {}
): Promise<T> {
  const { bounds } = options;
  const client = bounds ? await acquireWithin(pool, bounds) : await pool.connect();
  let destroy = false;
  const step = async <R>(phase: string, call: () => Promise<R>): Promise<R> => {
    if (!bounds) {
      return await call();
    }
    try {
      return await within(call(), phase, bounds.phaseTimeoutMs);
    } catch (error) {
      destroy ||= error instanceof PhaseTimeoutError;
      throw error;
    }
  };
  try {
    await step("begin", () => client.query("BEGIN"));
    if (bounds?.statementTimeoutMs !== undefined) {
      const ms = Math.max(1, Math.trunc(bounds.statementTimeoutMs));
      await step("set", () => client.query(`SET LOCAL statement_timeout = ${ms}`));
    }
    if (options.prepare) {
      const prepare = options.prepare;
      await step("prepare", () => prepare(client));
    }
    const value = await step("work", () => work(client));
    await step("commit", () => client.query("COMMIT"));
    return value;
  } catch (err) {
    // A connection that already timed out is not asked again: it is destroyed below.
    if (!destroy) {
      try {
        await step("rollback", () => client.query("ROLLBACK"));
      } catch {
        // Rollback failure must not hide the original transaction error. With bounds, a connection that could not
        // roll back is in an unknown state and is destroyed.
        destroy ||= bounds !== undefined;
      }
    }
    throw err;
  } finally {
    if (destroy) {
      client.release(true);
    } else {
      client.release();
    }
  }
}
