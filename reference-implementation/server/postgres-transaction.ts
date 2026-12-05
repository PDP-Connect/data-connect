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
 *
 * With `liveness` the transaction shares the liveness bound of the write it runs inside (see
 * connector-instance-write-coordinator.ts). Postgres itself ends a statement or an idle transaction that outlives the
 * bound. When the write is cancelled, this transaction's connection is ended, which rolls it back and frees its locks:
 * the gate's holder is bounded by the work that holds it, and is never handed to another writer by force. The work is
 * always waited for, also after the cancel, so the caller does not return (and the writer's gate does not go to the next
 * writer) until the work has stopped. A cancel that arrives after COMMIT was sent cannot undo a commit the database
 * accepted, so what happened is reported as unknown, never as "not saved".
 *
 * Under `liveness` the phase bounds still apply to the database steps (acquire, BEGIN, set, prepare, COMMIT), but the
 * work step is never abandoned: a phase timeout on the work acts as a cancel (the connection is ended) and the work is
 * still waited for before this call returns or throws, so the writer's gate is never passed while its work runs. The
 * result is then mapped as a cancel is mapped: no COMMIT, and the work-phase error. A COMMIT that timed out is a
 * commit in doubt, the same as one cancelled after it was sent.
 *
 * `SET LOCAL statement_timeout` is set once, to the smaller of the write's bound and the bounds' statement limit; the
 * idle-in-transaction limit stays at the write's bound.
 */

export interface PostgresTransactionBounds {
  /** How long one phase may take before it is given up on. */
  phaseTimeoutMs: number;
  /** The server-side `SET LOCAL statement_timeout`; larger than this is the phase limit's job. Omit to set none. */
  statementTimeoutMs?: number;
}

export interface PostgresTransactionLiveness {
  /** Aborted when the write this transaction runs inside is cancelled. */
  signal: AbortSignal;
  /** Server-side limit on one statement and on an idle transaction: the write's hold limit. */
  boundMs: number;
  /** The error for a cancel that arrived with COMMIT already sent: the outcome is not known. */
  commitInDoubt(cause: unknown): Error;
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
  options: {
    prepare?: (client: C) => Promise<void>;
    bounds?: PostgresTransactionBounds | undefined;
    liveness?: PostgresTransactionLiveness | undefined;
  } = {}
): Promise<T> {
  const { bounds, liveness } = options;
  const client = bounds ? await acquireWithin(pool, bounds) : await pool.connect();
  let destroy = false;
  // `released` is set when the connection has been handed back or ended; it is released exactly once.
  let released = false;
  // Set once COMMIT has been sent, and when the cancel (not the database) ended the connection.
  let commitSent = false;
  let endedByCancel = false;
  const endConnection = (reason: unknown) => {
    if (!released) {
      released = true;
      endedByCancel = true;
      client.release(reason instanceof Error ? reason : new Error("connector-instance write aborted"));
    }
  };
  const onCancel = () => endConnection(liveness?.signal.reason);
  if (liveness) {
    if (liveness.signal.aborted) {
      endConnection(liveness.signal.reason);
      throw liveness.signal.reason;
    }
    liveness.signal.addEventListener("abort", onCancel, { once: true });
  }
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
    const statementLimits = [liveness?.boundMs, bounds?.statementTimeoutMs].filter(
      (ms): ms is number => ms !== undefined && Number.isFinite(ms)
    );
    if (statementLimits.length > 0) {
      const ms = Math.max(1, Math.trunc(Math.min(...statementLimits)));
      await step("set", () => client.query(`SET LOCAL statement_timeout = ${ms}`));
    }
    if (liveness && Number.isFinite(liveness.boundMs)) {
      const ms = Math.max(1, Math.trunc(liveness.boundMs));
      await step("set", () => client.query(`SET LOCAL idle_in_transaction_session_timeout = ${ms}`));
    }
    if (options.prepare) {
      const prepare = options.prepare;
      await step("prepare", () => prepare(client));
    }
    let value: T;
    if (liveness) {
      // The work is always waited for, also after the write is cancelled or the work's phase limit is reached: that
      // ends this connection at once, so a query the work is waiting on fails, but work that waits on something else
      // (a timer, another handle) is still running, and this call must not return, and so let the writer's gate go
      // to the next writer, until it has stopped.
      const outcome = work(client).then(
        (done) => ({ ok: true as const, value: done }),
        (error: unknown) => ({ error, ok: false as const })
      );
      let workTimedOut: PhaseTimeoutError | undefined;
      let workTimer: NodeJS.Timeout | undefined;
      if (bounds) {
        workTimer = setTimeout(() => {
          workTimedOut = new PhaseTimeoutError("work", bounds.phaseTimeoutMs);
          endConnection(workTimedOut);
        }, bounds.phaseTimeoutMs);
      }
      const settled = await outcome.finally(() => clearTimeout(workTimer));
      // A write cancelled while its work was finishing never sends COMMIT: its connection is being ended, so the
      // database rolls the transaction back, and the caller is told so (nothing was saved).
      if (liveness.signal.aborted) {
        throw liveness.signal.reason;
      }
      if (workTimedOut) {
        throw workTimedOut;
      }
      if (!settled.ok) {
        throw settled.error;
      }
      value = settled.value;
    } else {
      value = await step("work", () => work(client));
    }
    commitSent = true;
    await step("commit", () => client.query("COMMIT"));
    return value;
  } catch (err) {
    if (liveness && commitSent && (endedByCancel || destroy)) {
      throw liveness.commitInDoubt(err);
    }
    // A connection that already timed out, or was ended by the cancel, is not asked again.
    if (!destroy && !released) {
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
    liveness?.signal.removeEventListener("abort", onCancel);
    if (!released) {
      released = true;
      if (destroy) {
        client.release(true);
      } else {
        client.release();
      }
    }
  }
}
