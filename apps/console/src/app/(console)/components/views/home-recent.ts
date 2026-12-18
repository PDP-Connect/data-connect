// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When something started needing the person, from facts the console already reads, and whether that
 * is recent enough to lead Home. The date is the closest stored fact for each kind of need, and a need
 * whose date is not known is treated as recent.
 */

import type { NeedKind } from "../../lib/need-groups.ts";
import type { PendingApproval, RefConnectorSummary } from "../../lib/ref-client.ts";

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
 * - A collector that could not copy from a device (`collector`): unknown (null), shown. The summary
 *   carries only the latest heartbeat (`local_device_progress.last_heartbeat_at` and its status), not
 *   when the blocked state began: a device heartbeating daily while blocked for a month would move
 *   the date to today on every heartbeat and never fold, and a healthy heartbeat from a month ago
 *   would date a need that arose yesterday as month-old. The last successful sync only says when
 *   copying last worked, so it cannot date the need either. Until a stored blocked-since fact exists,
 *   no stored fact says when copying stopped.
 *   Known regression (tracked, not yet fixable in the console): because the date is
 *   unknown, a collector blocked for months never folds out of Home's Needs you and
 *   keeps one of its few slots. The summary and ref-client types carry no
 *   blocked-since/first-blocked fact to read (only the latest heartbeat), so the fix
 *   is a stored blocked-since fact on the summary; needingSince then returns it and
 *   isRecentNeed folds the need after RECENT_NEED_MS like any other old need. The
 *   standing-view-model test "a collector need has no date to fold by until a stored
 *   blocked-since fact exists" pins that intended expiry and must be updated to the
 *   real fact when it lands. Do not date the need by heartbeat or last sync.
 * - A failure behind a scheduled streak of two or more: the reference says when the streak began, the `started_at` of the
 *   first failed scheduled run after the last success (`scheduled_failure_streak_since`), and sends it only
 *   when the newest settled run is that streak's own last failure. A source that sat idle for a month and
 *   then failed twice today began needing the person today.
 * - The reference sent `null`: the streak is not behind the current state (a later manual run succeeded or
 *   failed on its own). The current run is authoritative: the end of the newest settled run
 *   (`owner_state.evidence_as_of`, else `last_run`).
 * - Two or more failures from a reference that does not report the field at all: unknown (null). The latest
 *   failure only moves with every retry and the last success may be a month before the first failure. An
 *   unknown date is shown, never folded.
 * - Any other failure (one failure, no streak): the failed run's end, as above.
 */
export function needingSince(source: RefConnectorSummary, kind: NeedKind): string | null {
  const run = source.last_run;
  if (kind === "waiting") return run?.started_at ?? source.owner_state?.evidence_as_of ?? null;
  if (kind === "collector") return null;
  const streak = source.scheduled_failure_streak ?? 0;
  if (streak >= 2) {
    if (time(source.scheduled_failure_streak_since) !== null) return source.scheduled_failure_streak_since ?? null;
    if (source.scheduled_failure_streak_since === undefined) return null;
  }
  return source.owner_state?.evidence_as_of ?? run?.last_at ?? run?.finished_at ?? run?.started_at ?? null;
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
