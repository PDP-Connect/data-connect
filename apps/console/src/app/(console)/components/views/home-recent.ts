// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When something started needing the person, from facts the console already reads, and whether that
 * is recent enough to lead Home. Nothing is stored as "needing since": the reference keeps the failure
 * streak as a count only (`scheduled_failure_streak`, reference-implementation/server/ref-control.ts),
 * so the date is chosen per case from the closest stored fact, and says which in each branch.
 */

import type { NeedKind } from "../../lib/need-groups.ts";
import type { PendingApproval, RefConnectorSummary } from "../../lib/ref-client.ts";
import { lastSuccessfulSync } from "../../lib/schedule-words.ts";

/** A need leads Home for this long after it began; after it, Home counts it in one quiet line. */
export const RECENT_NEED_MS = 7 * 86_400_000;

function time(value: string | null | undefined): number | null {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The instant a data source started needing the person, or null when no stored fact says.
 *
 * - A step to finish (`waiting`): the run that asked for it, `last_run.started_at`.
 * - A failure the scheduler stopped retrying (it waits for the person): the failed run is the first
 *   and only one, so its end (`owner_state.evidence_as_of`, else `last_run`) is when it began.
 * - A failure still retried (two or more failed scheduled runs in a row): the latest failure only says
 *   the need is at least that old, and every retry moves it. The need began between the last success
 *   and that failure; the date used is the last success (`lastSuccessfulSync`), the earliest it can
 *   have begun, or the day the connection was added when it never succeeded. For a scheduled source
 *   the first failure follows its last success by one interval, so this is close; for a source that
 *   sat idle before failing it dates the need early. Never the time of the latest attempt, which
 *   would make an old need look new on every retry.
 */
export function needingSince(source: RefConnectorSummary, kind: NeedKind): string | null {
  const run = source.last_run;
  if (kind === "waiting") return run?.started_at ?? source.owner_state?.evidence_as_of ?? null;
  const latestFailure = source.owner_state?.evidence_as_of ?? run?.last_at ?? run?.finished_at ?? run?.started_at ?? null;
  if ((source.scheduled_failure_streak ?? 0) < 2) return latestFailure;
  const before = [lastSuccessfulSync(source) ?? source.connection_added_at ?? null, latestFailure]
    .filter((value): value is string => time(value) !== null)
    .sort((left, right) => (time(left) as number) - (time(right) as number));
  return before[0] ?? null;
}

/** A request is dated by when it was made. */
export function approvalNeedingSince(approval: PendingApproval): string | null {
  return approval.created_at ?? null;
}

/** True unless the need began more than a week ago; a need with no date is shown, not folded away. */
export function isRecentNeed(since: string | null, now: number): boolean {
  const at = time(since);
  return at === null || now - at <= RECENT_NEED_MS;
}
