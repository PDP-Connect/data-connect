// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a source's older history is still coming in, read from its newest runs.
 *
 * A source with a long history is read in parts: a connector stops a run at its limit and says so with a typed
 * SKIP_RESULT continuation, and the runtime writes what that run left and gained on the run's terminal record
 * (`history_continuation`). The scheduler starts the next part from the answer here and the source page words the same
 * answer, so the two never disagree. Everything is derived from stored runs: a restart or a run a person starts needs
 * no extra state.
 *
 * Pure: no I/O, no clock.
 */

/** The terminal fact of one succeeded forward run that left history to read. */
export interface HistoryContinuationFact {
	/** Records this run stored that were new or different; null when the server did not say what each save did. */
	readonly applied: number | null;
	/** The saved position of at least one unfinished stream differs from the one the run started at. */
	readonly moved: boolean;
	/** The source limited how fast this run could read, on any stream: the next part is not started early. */
	readonly slowedDown: boolean;
	/** The streams with more to read, as the connector named them; empty when it named none. */
	readonly streams: readonly string[];
}

/** One run as this decision needs it. Rows come newest first, every trigger and every try, running rows included. */
export interface HistoryImportRun {
	readonly completedAt: string | null;
	readonly continuation: HistoryContinuationFact | null;
	/** The run only fetched details an earlier run left; it says nothing about how far the history has come. */
	readonly recoveryOnly: boolean;
	readonly status: string;
	readonly terminalReason: string | null;
}

export interface HistoryImport {
	/**
	 * DataConnect went down under this source's last runs, so the runs themselves may be the cause. No part starts early,
	 * and the schedule counts from the last of them, until a run ends by itself.
	 */
	readonly cutShortAgain: boolean;
	/** When the newest finished run of any kind ended (ms since the epoch). */
	readonly endedAt: number;
	/** The newest finished run only fetched left-over details. */
	readonly lastWasRecovery: boolean;
	/** A run is going now. */
	readonly running: boolean;
	/** The newest part was told to slow down: the schedule's next check starts the next one. */
	readonly slowedDown: boolean;
	/**
	 * `continuing`: the next part may start by itself. `stopped`: recent runs said there was more but got no further, so
	 * only the ordinary schedule or a person starts the next one; the first run that gets further continues again.
	 */
	readonly state: "continuing" | "stopped";
}

/** Runs in a row that said "more to come" from the same position before the import counts as stopped. */
export const HISTORY_SAME_POSITION_RUNS = 3;
/**
 * Runs in a row whose position moved but that stored nothing new before the import counts as stopped. Larger than the
 * limit above because a real history can hold a long empty or already stored stretch.
 */
export const HISTORY_NOTHING_NEW_RUNS = 10;
/** Runs in a row cut short by a restart before the schedule sets the pace: one is chance, a second may be the cause. */
export const HISTORY_CUT_SHORT_RUNS = 2;
/** The tries one run may take, each its own row: the scheduler's default of two retries. */
const TRIES_PER_RUN = 3;
/**
 * Rows a reader must supply: the longest streak above with a detail run between every two parts, all with every try.
 * Rows of ticks that started nothing (`skipped`) are not runs and must not be among them.
 */
export const HISTORY_IMPORT_ROWS = 2 * TRIES_PER_RUN * HISTORY_NOTHING_NEW_RUNS;

/** The pause between two parts when the source's manifest names no minimum of its own. */
export const HISTORY_DEFAULT_PAUSE_MS = 15 * 60_000;
/** No part starts sooner than this after the last run ended, whatever a manifest says. */
const HISTORY_MINIMUM_PAUSE_MS = 60_000;

/** Sources whose sign-in is likely to ask a person for something: nobody expects that between two scheduled checks. */
const NEEDS_PERSON_POSTURES: ReadonlySet<unknown> = new Set([
	"manual_action_likely",
	"otp_likely",
]);

/**
 * How long to wait after a run before the next part: the source's own minimum interval, or a cautious default. Null
 * when no part may start early, because the source is likely to need a person.
 */
export function historyPauseMs(refreshPolicy: unknown): number | null {
	const { interaction_posture: posture, minimum_interval_seconds: seconds } = (
		refreshPolicy && typeof refreshPolicy === "object" ? refreshPolicy : {}
	) as { interaction_posture?: unknown; minimum_interval_seconds?: unknown };
	if (NEEDS_PERSON_POSTURES.has(posture)) {
		return null;
	}
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
		? Math.max(HISTORY_MINIMUM_PAUSE_MS, seconds * 1000)
		: HISTORY_DEFAULT_PAUSE_MS;
}

/** The stored fact, or null when it is absent or not in this shape. */
export function readHistoryContinuation(
	value: unknown,
): HistoryContinuationFact | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const { applied, moved, slowedDown, streams } = value as {
		applied?: unknown;
		moved?: unknown;
		slowedDown?: unknown;
		streams?: unknown;
	};
	if (typeof moved !== "boolean" || !Array.isArray(streams)) {
		return null;
	}
	return {
		applied:
			typeof applied === "number" &&
			Number.isSafeInteger(applied) &&
			applied >= 0
				? applied
				: null,
		moved,
		slowedDown: slowedDown === true,
		streams: streams.filter(
			(stream): stream is string => typeof stream === "string",
		),
	};
}

/** The reasons restart reconciliation writes on a run whose process died under it; none says anything about the source. */
const CUT_SHORT_REASONS: ReadonlySet<string> = new Set([
	"controller_restarted",
	"controller_terminated_before_run_finished",
	"orphaned_started_run",
]);

function cutShort(run: HistoryImportRun): boolean {
	return (
		run.status === "abandoned" ||
		CUT_SHORT_REASONS.has(run.terminalReason ?? "")
	);
}

/** Whether the newest `count` parts all fail `gotFurther`. Fewer than `count` parts is no evidence yet. */
function noneOfTheLast(
	parts: readonly HistoryContinuationFact[],
	count: number,
	gotFurther: (part: HistoryContinuationFact) => boolean,
): boolean {
	return parts.length >= count && !parts.slice(0, count).some(gotFurther);
}

/**
 * The import a source's newest runs describe, or null when none is under way: nothing is left, or the newest run
 * failed or was stopped by a person, and then its own words and the schedule's back-off apply.
 *
 * Runs DataConnect cut short by closing say nothing about how far the history has come and are passed over; two in a
 * row only slow the pace (`cutShortAgain`).
 */
export function historyImport(
	runs: readonly HistoryImportRun[],
): HistoryImport | null {
	const finished = runs.filter(
		(run) => run.status !== "running" && run.status !== "skipped",
	);
	const newest = finished[0];
	const endedAt = Date.parse(newest?.completedAt ?? "");
	if (!newest || !Number.isFinite(endedAt)) {
		return null;
	}
	const whole = finished.filter((run) => !cutShort(run));
	const running = runs.some((run) => run.status === "running");
	if (whole.length === 0 && finished.length >= HISTORY_IMPORT_ROWS) {
		// The crashes fill all that was read, and what was waiting before them is out of sight. Null would let the
		// schedule start the next run at once.
		return {
			cutShortAgain: true,
			endedAt,
			lastWasRecovery: false,
			running,
			slowedDown: false,
			state: "stopped",
		};
	}
	if (whole[0]?.status !== "succeeded") {
		return null;
	}
	// A run that only fetched left-over details ending well does not show that the next part will.
	const forward = finished.filter((run) => cutShort(run) || !run.recoveryOnly);
	const cutShortInARow = forward.findIndex((run) => !cutShort(run));
	const parts: HistoryContinuationFact[] = [];
	for (const run of whole) {
		if (run.recoveryOnly) {
			continue;
		}
		if (run.status !== "succeeded") {
			// A failure newer than every part is the schedule's to handle. An older one is a try that a later run made
			// good; it must not hide the parts before it, or an import that gets no further would never be seen to stop.
			if (parts.length === 0) {
				return null;
			}
			continue;
		}
		if (!run.continuation) {
			break;
		}
		parts.push(run.continuation);
	}
	const [latest] = parts;
	if (!latest) {
		return null;
	}
	const stopped =
		noneOfTheLast(parts, HISTORY_SAME_POSITION_RUNS, (part) => part.moved) ||
		noneOfTheLast(
			parts,
			HISTORY_NOTHING_NEW_RUNS,
			(part) => part.moved && part.applied !== 0,
		);
	return {
		cutShortAgain: cutShortInARow >= HISTORY_CUT_SHORT_RUNS,
		endedAt,
		lastWasRecovery: newest.recoveryOnly,
		running,
		slowedDown: latest.slowedDown,
		state: stopped ? "stopped" : "continuing",
	};
}
