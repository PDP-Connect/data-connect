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
 *
 * A caller whose run has a deadline of its own gives `deadline`: the helper then owns that deadline. The server's
 * `statement_timeout` stays at the configured limit, a backstop whose firing is a failure. At the deadline a timer
 * sends our own `pg_cancel_backend` for that statement. A cancelled statement is the run reaching its time
 * (`endedByDeadline`) only if that cancel actually returned true for the statement's backend; a 57014 that arrives
 * while the cancel is still being made waits, with a bound, for its answer. No message text is read, so what language
 * the server speaks does not matter, and an administrator's `pg_cancel_backend` or the configured limit, which give
 * the same SQLSTATE (57014), are failures.
 *
 * A true from `pg_cancel_backend` shows the signal reached the backend, not that it caused the 57014, and PostgreSQL
 * gives no causal signal short of the message text. So the overlap is made impossible by timing: the configured
 * backstop must be at least `deadlineBackstopMinMs` (the deadline, two cancel bounds and a margin), the helper throws at
 * the call if it is not, and it stops asking for a cancel one cancel bound after the deadline, so no cancel of ours can
 * come back true after the backstop could have fired. The cutoff (one cancel bound after the deadline, from the call's
 * start, on one clock) is checked at each point that matters: immediately before the `pg_cancel_backend` query is sent
 * (it is not sent after the cutoff) and again at the moment its answer is received (a true received after the cutoff is not
 * ours; the time to close the connection afterwards does not count).
 * The one case that stays: an administrator's cancel landing in the same instant as our accepted cancel counts as ours,
 * which is the same result because the run had reached its deadline; it can count as ours only inside that window.
 */

import { randomUUID } from "node:crypto";
import { Client, type ClientConfig, type QueryResultRow } from "pg";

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

/**
 * Cancels the statement tagged `tag` on the backend `pid`, if it is the one running now. True when the cancel was
 * sent. The tag makes it safe against a statement that has just finished: a different statement on the same
 * backend does not carry it, so it is not cancelled. `mayStillSend` is the caller's cutoff: it is asked immediately
 * before the cancel query is sent, and when it says no the query is not sent and the answer is false; and it is asked
 * again at the moment the answer is received, and a true received after the cutoff is answered as false. The answer
 * therefore carries the receipt time with it, whatever closing the connection takes afterwards.
 */
export type CancelStatement = (pid: number, tag: string, mayStillSend: () => boolean) => Promise<boolean>;

export interface StatementBounds {
  /** How long one phase (acquire, BEGIN, set, statement, COMMIT) may take before it is given up on. */
  phaseTimeoutMs: number;
  /** The server-side limit for the statement itself: the configured one. When it fires, that is a failure. */
  statementTimeoutMs: number;
  /**
   * The run's own deadline, `afterMs` after this call started: the helper cancels the statement then, with `cancel`,
   * after recording that it did. Absent, there is no deadline of the run's and no stop is ever "the deadline's".
   */
  deadline?: { afterMs: number; cancel: CancelStatement };
  /** Rows to lock in the same transaction before the statement, so the statement reads what was committed while it waited. */
  lockFirst?: { text: string; values: readonly unknown[] } | undefined;
  /** The clock for the deadline window, in ms. A seam for tests; `performance.now` otherwise. */
  now?: () => number;
}

/** Room between the last moment a cancel of ours may still be answered and the moment the configured backstop may fire. */
export const BACKSTOP_MARGIN_MS = 1000;

/**
 * The smallest configured `statement_timeout` that may go with a deadline `afterMs`: a cancel is asked for until one
 * cancel bound after the deadline, and the last one may take a whole bound to be answered, so the backstop must not
 * come sooner than that plus a margin.
 */
export function deadlineBackstopMinMs(afterMs: number): number {
  return afterMs + 2 * CANCEL_BOUND_MS + BACKSTOP_MARGIN_MS;
}

/** What `cancelOnNewConnection` needs of a client; the default is a `pg` client on a connection of its own. */
export interface CancelClient {
  connect(): Promise<unknown>;
  query(text: string, values: readonly unknown[]): Promise<{ rows: { sent?: boolean }[] }>;
  end(): Promise<void>;
  /**
   * Force-close: closes the socket at once, without waiting for the server. It may be called at any time and more than
   * once, and must not leave the connection open. If it throws, the connection is treated as closed all the same.
   */
  destroy(): void;
}

/**
 * The most cancel connections open at once in this process. They are outside the pools: the connection budget of the
 * process is the interactive pool (8) + the bulk pool (3) + the one for the background index build, plus this many.
 * A cancel that finds the cap reached is not sent (it returns false) and is asked again by the caller while its
 * statement still runs; the statement's own limits end it if no cancel gets through.
 */
export const MAX_CANCELS_IN_FLIGHT = 4;

/** The whole of one cancel (connect, query, close) may not take longer than this; a client past it is destroyed. */
export const CANCEL_BOUND_MS = 3000;

let cancelsInFlight = 0;

/** How many cancel connections are open now. For tests and diagnostics. */
export function cancelsOpen(): number {
  return cancelsInFlight;
}

function newPgCancelClient(config: ClientConfig): CancelClient {
  const client = new Client({ ...config, connectionTimeoutMillis: CANCEL_BOUND_MS, query_timeout: CANCEL_BOUND_MS });
  return {
    connect: () => client.connect(),
    destroy: () => {
      // `end()` waits for the server; a wedged connection has to be closed from this side.
      (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
    },
    end: () => client.end(),
    query: (text, values) => client.query<{ sent?: boolean }>(text, [...values]),
  };
}

/**
 * `cancel` for a pool: a short-lived connection of its own, so a pool with no free connection can still cancel. The
 * whole cancel (connect, query and close) has one absolute deadline of `boundMs`; close gets what is left, and a client
 * past it is destroyed. No more than `MAX_CANCELS_IN_FLIGHT` are open at once in the process, and the count goes down
 * exactly once on every path, including a client factory or a `destroy` that throws. True only when
 * `pg_cancel_backend` returned true for the active statement carrying the tag.
 */
export function cancelOnNewConnection(
  pool: { options: ClientConfig },
  options: { boundMs?: number; newClient?: () => CancelClient; now?: () => number } = {}
): CancelStatement {
  const boundMs = options.boundMs ?? CANCEL_BOUND_MS;
  const now = options.now ?? (() => performance.now());
  return async (pid, tag, mayStillSend) => {
    if (cancelsInFlight >= MAX_CANCELS_IN_FLIGHT) {
      return false;
    }
    const endsAt = now() + boundMs;
    const remaining = () => Math.max(0, endsAt - now());
    let raised = false;
    let client: CancelClient | undefined;
    let destroyed = false;
    const destroy = () => {
      if (destroyed || !client) {
        return;
      }
      destroyed = true;
      try {
        client.destroy();
      } catch {
        // A destroy that throws leaves nothing more to do: the connection is treated as closed.
      }
    };
    try {
      cancelsInFlight += 1;
      raised = true;
      client = (options.newClient ?? (() => newPgCancelClient(pool.options)))();
      const open = client;
      const attempt = async (): Promise<boolean> => {
        await open.connect();
        if (!mayStillSend()) {
          return false; // the cutoff passed while connecting: nothing is sent
        }
        const answer = await open.query(
          "SELECT pg_cancel_backend(pid) AS sent FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND query LIKE $2",
          [pid, `/* ${tag} */%`]
        );
        // The receipt is judged here, at the moment the query settles, not after the close: a true received on time
        // stays on time however long closing the connection then takes.
        const receivedBeforeCutoff = mayStillSend();
        return receivedBeforeCutoff && answer.rows.some((row) => row.sent === true);
      };
      let sent = false;
      let healthy = true;
      try {
        sent = await within(attempt(), "cancel", remaining());
      } catch {
        healthy = false;
      }
      if (healthy) {
        // Close gets whatever is left of the one deadline; when that runs out, the client is destroyed.
        await within(open.end(), "cancel close", remaining()).catch(destroy);
      } else {
        destroy();
      }
      return sent;
    } catch {
      destroy();
      return false;
    } finally {
      if (raised) {
        cancelsInFlight -= 1;
      }
    }
  };
}

export interface TimeoutOrigin {
  /** The bound the statement had: the run's deadline when the helper owned one, else the configured limit. */
  boundMs: number;
  /** The helper's own cancel returned true for this statement's backend, for the run's deadline. */
  deadlineCancel: boolean;
  phase: string;
  ranMs: number;
}

/** Which bound, in which phase and after how long, a timeout error came from. Kept beside the error, never on it. */
const timeoutOrigins = new WeakMap<object, TimeoutOrigin>();

/**
 * True only for a statement that this helper cancelled for the run's deadline: its own cancel returned true for the
 * statement's backend, and the server ended the statement (SQLSTATE 57014) in the statement phase. SQLSTATE 57014 alone
 * proves nothing: an administrator's `pg_cancel_backend` and the configured statement timeout give it too. Those, a
 * phase limit (acquire, BEGIN, COMMIT, or a server that did not answer) and every other error are failures the caller
 * sees. No message is read.
 */
export function endedByDeadline(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const origin = timeoutOrigins.get(error);
  return origin?.deadlineCancel === true && origin.phase === "statement" && (error as { code?: unknown }).code === "57014";
}

/** Which bound, in which phase and after how long a timeout error came from, or undefined for any other error. */
export function timeoutOriginOf(error: unknown): TimeoutOrigin | undefined {
  return typeof error === "object" && error !== null ? timeoutOrigins.get(error) : undefined;
}

/** `startedAt` and `now` are readings of the call's one monotonic clock, so a step of the wall clock cannot change what a statement is said to have run. */
function noteOrigin(
  error: unknown,
  phase: string,
  startedAt: number,
  bounds: StatementBounds,
  deadlineCancel: boolean,
  now: () => number
): void {
  if (typeof error === "object" && error !== null && isBoundTimeout(error)) {
    timeoutOrigins.set(error, {
      boundMs: bounds.deadline?.afterMs ?? bounds.statementTimeoutMs,
      deadlineCancel,
      phase,
      ranMs: now() - startedAt,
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

/** How long to wait before asking again when a cancel found no statement of ours running yet. */
const CANCEL_RETRY_MS = 25;

export async function boundedPostgresStatement(
  pool: BoundedPool,
  sql: string,
  params: readonly unknown[],
  bounds: StatementBounds
): Promise<StatementResult> {
  const { phaseTimeoutMs, statementTimeoutMs } = bounds;
  if (bounds.deadline && statementTimeoutMs < deadlineBackstopMinMs(bounds.deadline.afterMs)) {
    // The deadline is never quietly dropped: a backstop this close could fire while one of our cancels may still be
    // answered, and then a stop could not be told from ours. The caller chooses bounds that fit, or gives no deadline.
    throw new Error(
      `statementTimeoutMs ${statementTimeoutMs} is below ${deadlineBackstopMinMs(bounds.deadline.afterMs)}: the deadline ${bounds.deadline.afterMs} ms needs the backstop at least two cancel bounds and a margin after it`
    );
  }
  const now = bounds.now ?? (() => performance.now());
  const callStartedAt = now();
  const connecting = pool.connect();
  let client: BoundedClient;
  const acquiring = now();
  try {
    client = await within(connecting, "acquire", phaseTimeoutMs);
  } catch (error) {
    noteOrigin(error, "acquire", acquiring, bounds, false, now);
    // A connection that arrives after the bound is given straight back; it is not used.
    connecting.then(
      (late) => late.release(),
      () => undefined
    );
    throw error;
  }

  let destroy = false;
  const step = async <T>(
    phase: string,
    work: Promise<T>,
    cancelledForDeadline: (error: unknown) => Promise<boolean> | boolean = () => false
  ): Promise<T> => {
    const startedAt = now();
    try {
      return await within(work, phase, phaseTimeoutMs);
    } catch (error) {
      noteOrigin(error, phase, startedAt, bounds, await cancelledForDeadline(error), now);
      destroy ||= error instanceof PhaseTimeoutError;
      throw error;
    }
  };

  /**
   * The statement with the run's deadline owned here. Everything is per call: the record that the deadline cancelled
   * this statement, the timers and the cancel in flight belong to this statement alone, so a cancel that races a
   * statement that has just finished cannot mark the next one, and the tag in the statement's text keeps the cancel
   * itself from reaching any other statement on the same backend. The timers are cleared, and a cancel in flight is
   * waited for, before anything else is sent on the connection.
   */
  const statementWithDeadline = async (deadline: NonNullable<StatementBounds["deadline"]>): Promise<StatementResult> => {
    const backend = await step("pid", client.query("SELECT pg_backend_pid() AS pid"));
    const pid = Number(backend.rows[0]?.pid);
    const tag = `deadline-${randomUUID()}`;
    // `requested`: the deadline has come and a cancel is being sent. `issued`: our pg_cancel_backend returned true for
    // this statement's backend. Only `issued` makes a stop ours; `requested` only makes the error wait for the answer.
    const state = { errored: false, finished: false, issued: false, requested: false };
    let retryTimer: NodeJS.Timeout | undefined;
    let wake: (() => void) | undefined;
    let cancelInFlight: Promise<void> = Promise.resolve();
    // No cancel is asked for after one cancel bound past the deadline (retries included, and those after a refusal at the
    // cap): after that the statement's own limits end it, and that ending is a failure.
    const askingEndsAt = deadline.afterMs + CANCEL_BOUND_MS;
    const beforeCutoff = () => now() - callStartedAt < askingEndsAt;
    const mayAsk = () => !(state.finished || state.errored) && beforeCutoff();
    const cancelForDeadline = async (): Promise<void> => {
      while (mayAsk()) {
        state.requested = true;
        const sent = await deadline.cancel(pid, tag, beforeCutoff).catch(() => false);
        // `deadline.cancel` answers true only for a cancel sent and answered before the cutoff, judged when the answer
        // was received (a true received later is false: by then the backstop may be about to fire, and a late answer
        // cannot be told from one that raced it). The check is not repeated here, where it would measure the cleanup.
        if (sent) {
          state.issued = true;
          return;
        }
        if (!mayAsk()) {
          return;
        }
        // Nothing of ours was running to cancel yet, or no cancel could be made: ask again in a moment.
        await new Promise<void>((resolve) => {
          wake = resolve;
          retryTimer = setTimeout(resolve, CANCEL_RETRY_MS);
        });
      }
    };
    /**
     * Whether the 57014 that ended the statement is ours. When it arrives while our cancel is still being made, the
     * cancel's answer decides, with a bound: true is ours; false, an error or a timeout is not.
     */
    // One bounded wait for the pending cancel, shared by whoever needs it: the 57014 that arrives meanwhile and the cleanup.
    let settled: Promise<void> | undefined;
    const cancelSettled = (): Promise<void> => {
      settled ??= within(cancelInFlight, "cancel", phaseTimeoutMs).then(
        () => undefined,
        () => undefined
      );
      return settled;
    };
    const isOurs = async (error: unknown): Promise<boolean> => {
      if ((error as { code?: unknown } | null)?.code !== "57014" || !state.requested) {
        return false;
      }
      state.errored = true;
      wake?.();
      await cancelSettled();
      return state.issued;
    };
    const timer = setTimeout(() => {
      cancelInFlight = cancelForDeadline();
    }, Math.max(0, deadline.afterMs - (now() - callStartedAt)));
    try {
      return await step("statement", client.query({ text: `/* ${tag} */ ${sql}`, values: params }), isOurs);
    } finally {
      state.finished = true;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      wake?.();
      await cancelSettled();
    }
  };

  try {
    await step("begin", client.query("BEGIN"));
    await step("set", client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.trunc(statementTimeoutMs))}`));
    if (bounds.lockFirst) {
      await step("lock", client.query(bounds.lockFirst));
    }
    const result = bounds.deadline
      ? await statementWithDeadline(bounds.deadline)
      : await step("statement", client.query({ text: sql, values: params }));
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
