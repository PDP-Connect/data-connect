// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a source may start by itself, read from its newest runs and its saved key.
 *
 * The scheduler asks this before every automatic start and the source page words the same answer, so the two never
 * disagree. Nothing stores the hold: a restart reads the same runs and gets the same answer. A sync a person starts is
 * never held; its result decides whether the hold ends.
 *
 * Pure: no I/O, no clock.
 */

import type { HistoryImportRun } from "./history-import.ts";
import { CUT_WHILE_ASKING_REASON, RESTART_TERMINAL_REASONS } from "./restart-reasons.ts";
import { isCertifiedStreamFailureWithCommittedSiblings } from "../runtime/scheduler-backoff.ts";
import { isSavedKey, isSignInFailureCode, PRIVATE_DISPLAY_UNAVAILABLE, resolveSyncCause } from "./sync-cause.ts";

/** One run as this decision needs it. Rows come in reverse insertion order, running rows included, ticks that started nothing not. */
export interface SourceRun extends HistoryImportRun {
  /** The run asked a person through structured assistance that ended with no answer. */
  readonly askedUnanswered: boolean;
  /** Whether the run saved its place in the source's streams. Absent on runs stored before it was kept. */
  readonly commitStatus?: string | null;
  /** The active key or sign-in was saved after this row. Absent for credentials saved before run order was recorded. */
  readonly savedSinceRun?: boolean;
  readonly connectorError: unknown;
  /** How DataConnect's process ended under this run, as the next start judged it; null for every other end. */
  readonly endedBy: "close" | "crash" | null;
  readonly failureReason: string | null;
  readonly knownGaps: readonly Record<string, unknown>[];
  readonly runId: string | null;
  readonly startedAt: string | null;
}

/** What the source has saved to sign in with. */
export interface SourceCredential {
  readonly kind: string | null;
  readonly savedAt?: string;
  /** False when the source cannot run without a saved secret and has none that is still good. */
  readonly usable: boolean;
}

export type PersonHoldReason =
  /** It asked for something and nobody answered. */
  | "asked"
  /** DataConnect restarted while it was asking. */
  | "asked_cut"
  /** DataConnect went down under it `CRASHES_BEFORE_PERSON` times in a row. */
  | "crashed"
  /** It opens a browser, and this computer has no private display for a background sync. */
  | "display_missing"
  | "key_missing"
  | "key_refused"
  | "sign_in_repair";

export type SourceHold =
  /** `marked`: it crashed DataConnect last time. At most one such source runs by itself at a time. */
  | { readonly marked: boolean; readonly start: "now" }
  | {
      /** When the wait ends (ms since the epoch). */
      readonly at: number;
      readonly crashes: number;
      readonly marked: true;
      readonly reason: "crashed";
      readonly runId: string | null;
      readonly start: "later";
    }
  | {
      readonly crashes: number;
      readonly reason: PersonHoldReason;
      /** The run that shows it, or null when no run does. */
      readonly runId: string | null;
      readonly start: "person";
    };

/** The wait after the first and after the second crash in a row. */
export const CRASH_WAITS_MS = [5 * 60_000, 30 * 60_000] as const;
/** The next crash in a row ends the tries: the desktop app starts its server again only three times in a short while. */
export const CRASHES_BEFORE_PERSON = CRASH_WAITS_MS.length + 1;

/** Refusals in a row before a saved key counts as refused: one may be chance. */
const KEY_REFUSALS = 2;
/** Refusals in a row that count although the display program is installed: it does not start. */
const DISPLAY_REFUSALS = 2;
const REPAIR_ACTIONS: ReadonlySet<unknown> = new Set(["manual_action_required", "refresh_credentials"]);

/** Whether this run's end says anything about the source: not a run still going, one a person stopped, or one a close cut. */
function tells(run: SourceRun): boolean {
  if (run.status === "running" || run.status === "skipped") {
    return false;
  }
  if (run.status === "cancelled") {
    return run.terminalReason === "connector_reported_cancelled";
  }
  const cut = run.status === "abandoned" || RESTART_TERMINAL_REASONS.has(run.terminalReason ?? "");
  return !cut || run.endedBy === "crash" || run.terminalReason === CUT_WHILE_ASKING_REASON;
}

/** The run started no browser, because there was no private display to show it on. */
export function refusedForDisplay(run: SourceRun): boolean {
  return run.failureReason === PRIVATE_DISPLAY_UNAVAILABLE || run.terminalReason === PRIVATE_DISPLAY_UNAVAILABLE;
}

/** A run that succeeded got what it needed, so a question nobody answered in it needs no answer now. */
function askedWithoutAnswer(run: SourceRun): boolean {
  if (run.status === "succeeded") {
    return false;
  }
  return (
    run.askedUnanswered ||
    run.terminalReason === "assistance_timed_out" ||
    // The runtime writes this gap only when the question got no answer.
    run.knownGaps.some((gap) => gap.kind === "interaction_required")
  );
}

/** Keep the original date comparison only for sign-ins saved before the upgrade. */
function savedSince(run: SourceRun, credential: SourceCredential | null): boolean {
  return run.savedSinceRun ?? (Date.parse(credential?.savedAt ?? "") > Date.parse(run.startedAt ?? ""));
}

function signInFailed(run: SourceRun, credential: SourceCredential | null): boolean {
  if (run.status !== "failed" || isSavedKey(credential?.kind ?? null)) return false;
  const code = (run.connectorError as { code?: unknown } | null)?.code;
  return isSignInFailureCode(code);
}

/** Typed gaps only: the words of a failure ("403") may say this of a source that needs nothing. */
function needsSignInRepair(run: SourceRun): boolean {
  return run.knownGaps.some((gap) => {
    const action = (gap.recovery_hint as { action?: unknown } | null | undefined)?.action;
    return REPAIR_ACTIONS.has(action);
  });
}

/** The run failed on some streams only and saved others, so the source did let it in. */
function gotIn(run: SourceRun): boolean {
  return (
    run.status === "failed" &&
    isCertifiedStreamFailureWithCommittedSiblings({
      checkpointSummary: { commit_status: run.commitStatus },
      connectorError: run.connectorError as Record<string, unknown> | null,
      status: run.status,
    })
  );
}

/** Only for a saved key. A sign-in source gives the same answer for a block or a rate limit, which needs no new sign-in. */
function keyRefused(runs: readonly SourceRun[], credential: SourceCredential | null): boolean {
  if (!(credential?.usable && isSavedKey(credential.kind)) || runs.length < KEY_REFUSALS) {
    return false;
  }
  return runs
    .slice(0, KEY_REFUSALS)
    .every(
      (run) =>
        run.status !== "succeeded" &&
        !savedSince(run, credential) &&
        resolveSyncCause({ connector_error: run.connectorError, reason: run.failureReason ?? run.terminalReason }, "", {
          credentialKind: credential.kind,
        }).credentialRejected === true
    );
}

/** Whether a background sync of this source needs a private display now. `missing`: it does, and this computer has none. */
export type DisplayNeed = "missing" | "needed" | "not_needed";

/** Refusals for want of a display count only while one is needed: one refusal when it is missing, else two in a row. */
export function sourceHold(
  runs: readonly SourceRun[],
  credential: SourceCredential | null,
  now: number,
  display: DisplayNeed = "needed"
): SourceHold {
  const hold = holdOfRuns(runs, credential, now, display !== "not_needed");
  // A sync the person starts shows its browser and needs no private display, so its success does not end this wait.
  const refused = display === "missing" ? runs.find(refusedForDisplay) : undefined;
  return refused && hold.start !== "person"
    ? { crashes: 0, reason: "display_missing", runId: refused.runId, start: "person" }
    : hold;
}

function holdOfRuns(
  runs: readonly SourceRun[],
  credential: SourceCredential | null,
  now: number,
  needsDisplay: boolean
): SourceHold {
  if (credential?.usable === false) {
    return { crashes: 0, reason: "key_missing", runId: null, start: "person" };
  }
  const waitForPerson = (reason: PersonHoldReason, evidence: string | null, crashes = 0): SourceHold => ({
    crashes,
    reason,
    runId: evidence,
    start: "person",
  });
  // A failed attempt to sync by hand does not answer an earlier request.
  const telling = runs.filter(tells);
  for (const run of telling) {
    if (run.status === "succeeded" || savedSince(run, credential)) break;
    if (run.terminalReason === CUT_WHILE_ASKING_REASON) return waitForPerson("asked_cut", run.runId);
    if (askedWithoutAnswer(run)) return waitForPerson("asked", run.runId);
    if (signInFailed(run, credential) || needsSignInRepair(run)) {
      return waitForPerson(run.askedPerson ? "asked" : "sign_in_repair", run.runId);
    }
    // Its own requests are judged above; an older one it got past needs no answer any more.
    if (gotIn(run)) break;
  }
  // Crash delays still use elapsed time. A clock reset must not strand a healthy source.
  const timed = telling.filter((run) => !(Date.parse(run.completedAt ?? "") > now));
  const [newest] = timed;
  if (newest?.endedBy === "crash" && telling[0]?.endedBy === "crash") {
    const { runId } = newest;
    const other = timed.findIndex((run) => run.endedBy !== "crash");
    const crashes = other === -1 ? timed.length : other;
    const waitMs = CRASH_WAITS_MS[crashes - 1];
    if (waitMs === undefined) {
      return waitForPerson("crashed", runId, crashes);
    }
    const at = Date.parse(newest.completedAt ?? "") + waitMs;
    return now < at
      ? { at, crashes, marked: true, reason: "crashed", runId, start: "later" }
      : { marked: true, start: "now" };
  }
  const runId = telling[0]?.runId ?? null;
  if (needsDisplay && telling.length >= DISPLAY_REFUSALS && telling.slice(0, DISPLAY_REFUSALS).every(refusedForDisplay)) {
    return waitForPerson("display_missing", runId);
  }
  return keyRefused(telling, credential) ? waitForPerson("key_refused", runId) : { marked: false, start: "now" };
}
