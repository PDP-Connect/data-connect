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

import {
	CUT_WHILE_ASKING_REASON,
	RESTART_TERMINAL_REASONS,
} from "./restart-reasons.ts";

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
	/** The run asked a person for something, whether or not anybody answered. */
	readonly askedPerson: boolean;
	readonly completedAt: string | null;
	readonly continuation: HistoryContinuationFact | null;
	/** The run only fetched details an earlier run left; it says nothing about how far the history has come. */
	readonly recoveryOnly: boolean;
	/** The streams whose details such a run tried or brought home; absent on other runs and on runs stored before it was kept. */
	readonly recoveryStreams?: readonly string[] | null;
	readonly startedAt?: string | null;
	readonly status: string;
	readonly terminalReason: string | null;
}

/** What a source's newest runs say about starting another one before the schedule's next check. */
export interface NewestRun {
	/** The newest run that read the source, or a run for left-over details or one cut short since, asked a person for something. */
	readonly askedPerson: boolean;
	/** When the newest finished run of any kind ended (ms since the epoch). */
	readonly endedAt: number;
	/** The newest finished run only fetched left-over details. */
	readonly lastWasRecovery: boolean;
	/** A run is going now. */
	readonly running: boolean;
	/** The newest run that DataConnect's own end did not cut short succeeded. */
	readonly succeeded: boolean;
}

export interface HistoryImport extends NewestRun {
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

/** How long to wait after a run before the next part: the source's own minimum interval, or a cautious default. */
export function historyPauseMs(refreshPolicy: unknown): number {
	const { minimum_interval_seconds: seconds } = (
		refreshPolicy && typeof refreshPolicy === "object" ? refreshPolicy : {}
	) as { minimum_interval_seconds?: unknown };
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

/** DataConnect's process ended under this run. It says nothing about the source, nor how far its history has come. */
export function wasCutShort(run: HistoryImportRun): boolean {
	return (
		run.status === "abandoned" ||
		RESTART_TERMINAL_REASONS.has(run.terminalReason ?? "")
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

function finishedRuns(
	runs: readonly HistoryImportRun[],
): readonly HistoryImportRun[] {
	return runs.filter(
		(run) => run.status !== "running" && run.status !== "skipped",
	);
}

/** The newest finished run and what may follow it; null when the source has none. Rows newest first, as above. */
export function newestRun(runs: readonly HistoryImportRun[]): NewestRun | null {
	const finished = finishedRuns(runs);
	const newest = finished[0];
	const endedAt = Date.parse(newest?.completedAt ?? "");
	if (!newest || !Number.isFinite(endedAt)) {
		return null;
	}
	const lastReading = finished.findIndex(
		(run) => !(run.recoveryOnly || wasCutShort(run)),
	);
	return {
		askedPerson: finished
			// No reading among them: a question in any of them still counts.
			.slice(0, lastReading === -1 ? undefined : lastReading + 1)
			.some(
				(run) =>
					run.askedPerson || run.terminalReason === CUT_WHILE_ASKING_REASON,
			),
		endedAt,
		lastWasRecovery: newest.recoveryOnly,
		running: runs.some((run) => run.status === "running"),
		succeeded:
			finished.find((run) => !wasCutShort(run))?.status === "succeeded",
	};
}

/** When the source was last read with success (ms since the epoch), whoever started that run; null when not known. */
export function lastSuccessfulReadingAt(
	runs: readonly HistoryImportRun[],
): number | null {
	const at = Date.parse(
		runs.find((run) => run.status === "succeeded" && !run.recoveryOnly)
			?.completedAt ?? "",
	);
	return Number.isFinite(at) ? at : null;
}

/**
 * The import a source's newest runs describe, or null when none is under way: nothing is left, or the newest run
 * failed or was stopped by a person, and then its own words and the schedule's back-off apply.
 *
 * Runs DataConnect's own end cut short say nothing about how far the history has come and are passed over; when they
 * hold the source back is `sourceHold`'s to say (lib/source-hold.ts).
 */
export function historyImport(
	runs: readonly HistoryImportRun[],
): HistoryImport | null {
	const newest = newestRun(runs);
	if (!newest?.succeeded) {
		return null;
	}
	const whole = finishedRuns(runs).filter((run) => !wasCutShort(run));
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
		...newest,
		slowedDown: latest.slowedDown,
		state: stopped ? "stopped" : "continuing",
	};
}
