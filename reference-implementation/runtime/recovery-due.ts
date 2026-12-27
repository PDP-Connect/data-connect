// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When the details an earlier run left behind are worth a run of their own.
 *
 * Every run is offered the pending details, so this decides only whether to start an EXTRA run for them: the
 * scheduler between two of its slots, the controller after a run a person started. A detail that keeps failing waits
 * longer after each try, and a kind of detail the last such run did not touch is no work for the next one either.
 *
 * Nothing is stored for the waits. They follow from what a detail already carries (its tries, the time of the last)
 * and from the source's newest runs, so they hold for details that were stored before this rule, and a waiting detail
 * still counts as missing everywhere else.
 */

import { type HistoryImportRun, wasCutShort } from "../lib/history-import.ts";
import { classifyRecoveryGap, type RecoveryGapRow, resolveRecoveryAdmission } from "./recovery-decision.ts";

const FIRST_WAIT_MS = 60 * 60_000;
const LONGEST_WAIT_MS = 24 * 60 * 60_000;
/**
 * How long a kind of detail that a run was offered but never tried stays out of the count. The connector may learn to
 * fetch it with its next version, and ordinary runs offer it all the time, so this is only the fallback.
 */
const UNTRIED_KIND_WAIT_MS = 7 * 24 * 60 * 60_000;
/** Rows read at once while looking for a due detail. */
const PAGE_ROWS = 100;

/** A pending detail as its store returns it. */
export interface RecoverableDetail extends RecoveryGapRow {
  readonly created_at?: string | null;
  readonly gap_id?: string | null;
}

/** What the source's last run for left-over details says about the next one. */
export interface RecoveryTurn {
  readonly endedAt: number;
  /** Runs for left-over details in a row that did not succeed. */
  readonly failures: number;
  readonly startedAt: number;
  /** The kinds (streams) of detail it tried or brought home; null when that is not known. */
  readonly streams: ReadonlySet<string> | null;
}

/** The last run for left-over details among the source's newest runs, newest first; null when there is none. */
export function lastRecoveryTurn(runs: readonly HistoryImportRun[]): RecoveryTurn | null {
  const turns = runs.filter((run) => run.recoveryOnly && run.completedAt !== null && !wasCutShort(run));
  const [newest] = turns;
  const endedAt = Date.parse(newest?.completedAt ?? "");
  if (!newest || !Number.isFinite(endedAt)) {
    return null;
  }
  const firstSuccess = turns.findIndex((run) => run.status === "succeeded");
  const failures = firstSuccess === -1 ? turns.length : firstSuccess;
  const startedAt = Date.parse(newest.startedAt ?? "");
  return {
    endedAt,
    failures,
    startedAt: Number.isFinite(startedAt) ? startedAt : endedAt,
    // A run that failed may have stopped before it came to a kind.
    streams: failures === 0 && newest.recoveryStreams ? new Set(newest.recoveryStreams) : null,
  };
}

/** The wait after the nth try in a row: one hour, doubling, at most a day. */
function waitAfter(tries: number): number {
  return Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(tries - 1, 10));
}

/** When a detail is worth a run of its own (ms since the epoch); null when it waits for something else than time. */
function dueAt(row: RecoverableDetail, lastRecovery: RecoveryTurn | null, nowMs: number): number | null {
  const kind = classifyRecoveryGap(row);
  const admission = resolveRecoveryAdmission(row, { nowMs });
  // The detail's own floor (a Retry-After, say). Any other refusal is not a matter of time.
  const floor = admission.ok ? 0 : Date.parse(admission.nextEligibleAt ?? "");
  if (!(kind.isNonPressureRecovery && Number.isFinite(floor))) {
    return null;
  }
  if (kind.attemptCount === 0) {
    const isNew = !lastRecovery || Date.parse(row.created_at ?? "") > lastRecovery.startedAt;
    const served = isNew || lastRecovery.streams === null || lastRecovery.streams.has(row.stream ?? "");
    return served ? floor : Math.max(floor, lastRecovery.endedAt + UNTRIED_KIND_WAIT_MS);
  }
  // Any run may have made the last try: a detail that ordinary runs already retry at every slot needs none of its own.
  const triedAt = Date.parse(row.last_attempt_at ?? "");
  return Math.max(floor, (Number.isFinite(triedAt) ? triedAt : (lastRecovery?.endedAt ?? 0)) + waitAfter(kind.attemptCount));
}

/** The store's pages could not be walked to the end, so whether a detail is due is unknown. Not the same as "none". */
export class DetailScanError extends Error {
  override readonly name = "DetailScanError";
}

/** One page of a source's pending, recoverable details in the stable order (`created_at`, `gap_id`). */
export type ReadDetailPage = (page: {
  readonly after?: { readonly createdAt: string; readonly gapId: string };
  readonly limit: number;
}) => Promise<readonly RecoverableDetail[]> | readonly RecoverableDetail[];

/**
 * When a run for left-over details next has something to do (ms since the epoch): not later than `nowMs` when it has
 * now, null when nothing waits for one. No page of the oldest rows can tell, because they may all be waiting: the pages
 * are walked until a due detail is found or a short page ends them.
 */
export async function nextDetailTurnAt(
  readPage: ReadDetailPage,
  { lastRecovery, nowMs }: { readonly lastRecovery: RecoveryTurn | null; readonly nowMs: number }
): Promise<number | null> {
  // The last such runs failed as a whole: wait for the source, whatever the details say.
  if (lastRecovery && lastRecovery.failures > 0) {
    const retryAt = lastRecovery.endedAt + waitAfter(lastRecovery.failures);
    if (nowMs < retryAt) {
      return retryAt;
    }
  }
  let next: number | null = null;
  let after: { createdAt: string; gapId: string } | undefined;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: each page depends on the previous cursor.
    const page = await readPage({ limit: PAGE_ROWS, ...(after ? { after } : {}) });
    for (const row of page) {
      const at = dueAt(row, lastRecovery, nowMs);
      if (at !== null && at <= nowMs) {
        return at;
      }
      next = at === null ? next : Math.min(next ?? at, at);
    }
    if (page.length < PAGE_ROWS) {
      return next;
    }
    const last = page.at(-1);
    if (!(last?.created_at && last.gap_id)) {
      throw new DetailScanError("a full page carried no created_at/gap_id cursor");
    }
    const cursor = { createdAt: last.created_at, gapId: last.gap_id };
    const advances =
      !after || (cursor.createdAt === after.createdAt ? cursor.gapId > after.gapId : cursor.createdAt > after.createdAt);
    if (!advances) {
      throw new DetailScanError(
        "the page cursor did not strictly advance (the store ignored `after`, repeated or went backwards)"
      );
    }
    after = cursor;
  }
}
