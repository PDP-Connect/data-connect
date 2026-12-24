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
 * Under `liveness` the phase bounds still apply to the database steps (acquire, BEGIN, set, COMMIT), but the
 * prepare and work steps are never abandoned: a phase timeout on either acts as a cancel (the connection is ended) and
 * the step is still waited for before this call returns or throws, so the writer's gate is never passed while its work
 * runs. The result is then mapped as a cancel is mapped: no COMMIT, and the phase error. A COMMIT that timed out is a
 * commit in doubt, the same as one cancelled after it was sent. In fact every failed COMMIT under `liveness` is a
 * commit in doubt unless its error is on the allowlist of `commitCertainlyRolledBack`, whatever the cancel and timer
 * state; then it is thrown as the plain failure. A write cancelled before COMMIT is dispatched never sends it.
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

/**
 * Whether a failed COMMIT certainly committed nothing. Only an explicit allowlist says so, from the SQLSTATE codes of
 * PostgreSQL's "Error Codes" appendix (https://www.postgresql.org/docs/current/errcodes-appendix.html) where the server
 * guarantees the transaction was rolled back: class 23, integrity constraint violation (a deferred constraint that
 * fails at COMMIT); 40001 serialization_failure; 40002 transaction_integrity_constraint_violation; 40P01
 * deadlock_detected. Every other failure leaves the outcome unknown: 40003 statement_completion_unknown; 57014
 * query_canceled (a cancel that lands while COMMIT waits on synchronous replication leaves the commit done locally);
 * class 08 and 57P01 to 57P03 (the connection or server going away); 53xxx and 58xxx; codes not known here; and errors
 * with no SQLSTATE at all (a transport error, a driver or proxy error, our own phase timeout).
 */
function commitCertainlyRolledBack(error: unknown): boolean {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && (/^23[0-9A-Z]{3}$/.test(code) || code === "40001" || code === "40002" || code === "40P01");
}

export async function runPostgresTransaction<C extends TransactionClient, T>(
  pool: { connect(): Promise<C> },
  work: (client: C) => Promise<T>,
  options: {
    prepare?: (client: C) => Promise<void>;
    bounds?: PostgresTransactionBounds | undefined;
    liveness?: PostgresTransactionLiveness | undefined;
    commitInDoubt?: ((cause: unknown) => Error) | undefined;
  } = {}
): Promise<T> {
  const { bounds, liveness } = options;
  const commitInDoubt = options.commitInDoubt ?? liveness?.commitInDoubt;
  const client = bounds ? await acquireWithin(pool, bounds) : await pool.connect();
  let destroy = false;
  // `released` is set when the connection has been handed back or ended; it is released exactly once.
  let released = false;
  // Set once COMMIT has been sent.
  let commitSent = false;
  const endConnection = (reason: unknown) => {
    if (!released) {
      released = true;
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
  // A step that runs caller code (the lock acquisition, the work) inside a write's liveness bound is never abandoned:
  // its phase limit, like a cancel, ends the connection, and the call still waits for the step to settle before it
  // returns or throws, so the writer's gate is never passed while the step runs. Results map as a cancel maps: a
  // cancel throws its reason, a phase timeout throws the phase error, otherwise the step's own error or value.
  const joined = async <R>(liveBy: PostgresTransactionLiveness, phase: string, call: () => Promise<R>): Promise<R> => {
    // Checked with no await between it and the start of the step: a cancel that has landed means the connection is ended.
    if (liveBy.signal.aborted) {
      throw liveBy.signal.reason;
    }
    const outcome = (async () => await call())().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ error, ok: false as const })
    );
    let timedOut: PhaseTimeoutError | undefined;
    let timer: NodeJS.Timeout | undefined;
    if (bounds) {
      timer = setTimeout(() => {
        timedOut = new PhaseTimeoutError(phase, bounds.phaseTimeoutMs);
        endConnection(timedOut);
      }, bounds.phaseTimeoutMs);
    }
    const settled = await outcome.finally(() => clearTimeout(timer));
    if (liveBy.signal.aborted) {
      throw liveBy.signal.reason;
    }
    if (timedOut) {
      throw timedOut;
    }
    if (!settled.ok) {
      throw settled.error;
    }
    return settled.value;
  };
  const caller = <R>(phase: string, call: () => Promise<R>): Promise<R> =>
    liveness ? joined(liveness, phase, call) : step(phase, call);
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
      await caller("prepare", () => prepare(client));
    }
    // A write cancelled while its work was finishing never sends COMMIT: its connection is being ended, so the
    // database rolls the transaction back, and the caller is told so (nothing was saved).
    const value = await caller("work", () => work(client));
    // A cancel can land in the gap since the work settled. Checked with no await between it and the dispatch of
    // COMMIT: a cancelled write never sends COMMIT, on an ended connection or any other.
    if (liveness?.signal.aborted) {
      throw liveness.signal.reason;
    }
    commitSent = true;
    await step("commit", () => client.query("COMMIT"));
    return value;
  } catch (err) {
    if (commitInDoubt && commitSent && !commitCertainlyRolledBack(err)) {
      // Whatever our own flags say: the failure of a COMMIT is classified by the evidence in the error alone. The
      // connection is destroyed, never returned to the pool, and the caller is told the outcome is not known.
      destroy = true;
      throw commitInDoubt(err);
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
