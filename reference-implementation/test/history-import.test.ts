// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A source with years of history is read in parts. While its newest run says more is waiting, the next part starts by
// itself after the source's own minimum interval; without this it waited for the schedule's next check, often a day.
//
// The decision (`historyImport`) and the scheduler call that acts on it (`evaluateBackoffDispatch`), without a server.
// history-import-end-to-end.test.ts runs the same path with a connector process, the runtime and the scheduler.

import assert from "node:assert/strict";
import test from "node:test";
import {
	HISTORY_CUT_SHORT_RUNS,
	HISTORY_DEFAULT_PAUSE_MS,
	HISTORY_IMPORT_ROWS,
	HISTORY_NOTHING_NEW_RUNS,
	HISTORY_SAME_POSITION_RUNS,
	type HistoryImportRun,
	historyImport,
	historyPauseMs,
	readHistoryContinuation,
} from "../lib/history-import.ts";
import {
	createDispatchGovernor,
	type DispatchGovernorDeps,
} from "../runtime/scheduler/dispatch-governor.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = 100 * DAY;

const PART = {
	applied: 100,
	moved: true,
	slowedDown: false,
	streams: ["items"],
};

function run(over: Partial<HistoryImportRun> = {}): HistoryImportRun {
	return {
		completedAt: new Date(NOW - 20 * MIN).toISOString(),
		continuation: PART,
		recoveryOnly: false,
		status: "succeeded",
		terminalReason: null,
		...over,
	};
}
const times = (count: number, over: Partial<HistoryImportRun>) =>
	Array.from({ length: count }, () => run(over));
const complete = run({ continuation: null });
const details = run({ continuation: null, recoveryOnly: true });
const state = (...runs: HistoryImportRun[]) =>
	historyImport(runs)?.state ?? null;

test("an import is under way only while the newest telling run left more to read", () => {
	assert.equal(state(), null);
	assert.equal(state(run()), "continuing");
	assert.equal(state(complete, run()), null, "the last part was read");
	assert.equal(
		state(details, run()),
		"continuing",
		"a run that only fetched left-over details says nothing about the history",
	);
	assert.equal(
		state(run({ status: "skipped", continuation: null }), run()),
		"continuing",
		"a tick that started nothing",
	);
	assert.equal(
		state(run({ status: "failed", continuation: null }), run()),
		null,
		"a failure is left to the schedule's back-off",
	);
	assert.equal(
		state(run({ status: "cancelled", continuation: null }), run()),
		null,
		"a person who stops it is not overruled",
	);
});

test("a run going now is reported and does not hide the import", () => {
	const found = historyImport([
		run({ status: "running", completedAt: null, continuation: null }),
		run(),
	]);
	assert.deepEqual([found?.state, found?.running], ["continuing", true]);
});

/** A run DataConnect went down under. */
const cut = {
	continuation: null,
	status: "failed",
	terminalReason: "controller_restarted",
};

test("a run DataConnect cut short by closing is no sign of too little progress, however often it happens", () => {
	assert.equal(state(run(cut), run()), "continuing");
	assert.equal(
		state(run({ continuation: null, status: "abandoned" }), run()),
		"continuing",
	);
	assert.equal(
		state(...times(8, cut), run()),
		"continuing",
		"restarts say nothing about the source",
	);
	assert.equal(
		state(run(cut), complete),
		null,
		"nothing was waiting before it",
	);
});

test("a second run cut short in a row sets the schedule's pace, and a run that ends by itself clears it", () => {
	const again = (...runs: HistoryImportRun[]) =>
		historyImport(runs)?.cutShortAgain;
	const died = run({ continuation: null, status: "abandoned" });
	assert.equal(again(run(cut), run()), false);
	assert.equal(HISTORY_CUT_SHORT_RUNS, 2);
	assert.equal(again(run(cut), died, run()), true);
	assert.equal(again(run(), run(cut), died, run()), false);
	assert.equal(again(run(cut), run(), run(cut), run()), false, "not in a row");
	assert.equal(
		again(details, run(cut), details, run(cut), run()),
		true,
		"a run for left-over details says nothing about the part",
	);
	const all = historyImport(times(HISTORY_IMPORT_ROWS, cut));
	assert.deepEqual(
		[all?.cutShortAgain, all?.state],
		[true, "stopped"],
		"nothing else in sight",
	);
	assert.equal(
		historyImport(times(2, cut)),
		null,
		"no history is known to be waiting",
	);
});

test("more to come from the same place stops the import, and one part that gets further continues it", () => {
	const stuck = {
		continuation: { ...PART, applied: 5, moved: false },
	};
	assert.equal(
		state(...times(HISTORY_SAME_POSITION_RUNS - 1, stuck), run()),
		"continuing",
	);
	assert.equal(state(...times(HISTORY_SAME_POSITION_RUNS, stuck)), "stopped");
	assert.equal(
		state(run(), ...times(HISTORY_SAME_POSITION_RUNS, stuck)),
		"continuing",
	);
});

test("a first attempt that crashes before each good retry does not hide an import that gets no further", () => {
	const stuck = run({
		continuation: { ...PART, applied: 0, moved: false },
	});
	const crashed = run({
		continuation: null,
		status: "failed",
		terminalReason: "connector_exit_without_done",
	});
	const rounds = (count: number) =>
		Array.from({ length: count }, () => [stuck, crashed]).flat();
	assert.equal(
		state(...rounds(HISTORY_SAME_POSITION_RUNS - 1), run()),
		"continuing",
	);
	assert.equal(state(...rounds(8)), "stopped");
	assert.equal(
		state(crashed, ...rounds(8)),
		null,
		"while the newest run failed, the schedule's back-off holds",
	);
});

test("the rows a reader supplies hold the longest streak, with every try and every detail run in between", () => {
	const failed = run({ continuation: null, status: "failed" });
	const failedDetails = run({
		continuation: null,
		recoveryOnly: true,
		status: "failed",
	});
	const empty = run({ continuation: { ...PART, applied: 0 } });
	// Three tries a run, the last one good, newest first.
	const round = [empty, failed, failed, details, failedDetails, failedDetails];
	const rows = Array.from({ length: 50 }, () => round).flat();
	assert.equal(state(...rows.slice(0, HISTORY_IMPORT_ROWS)), "stopped");
});

test("a detail run that needed a second try leaves the import going, and one after a failed part does not revive it", () => {
	const failed = { continuation: null, status: "failed" };
	assert.equal(
		state(details, run({ ...failed, recoveryOnly: true }), run()),
		"continuing",
	);
	assert.equal(state(details, run(failed), run()), null);
});

test("a tick that started nothing does not move the end of the last run", () => {
	const skipped = run({
		completedAt: new Date(NOW).toISOString(),
		continuation: null,
		status: "skipped",
	});
	assert.equal(historyImport([skipped, run()])?.endedAt, NOW - 20 * MIN);
});

test("a place that moves while nothing new is saved stops later, because a long history can hold an empty stretch", () => {
	const empty = (applied: number | null) => ({
		continuation: { ...PART, applied },
	});
	assert.equal(
		state(...times(HISTORY_NOTHING_NEW_RUNS - 1, empty(0)), run()),
		"continuing",
	);
	assert.equal(state(...times(HISTORY_NOTHING_NEW_RUNS, empty(0))), "stopped");
	assert.equal(
		state(...times(HISTORY_NOTHING_NEW_RUNS, empty(null))),
		"continuing",
		"not told what was new is not nothing new",
	);
});

test("the pause is the source's own minimum interval, never under a minute, and 15 minutes when it names none", () => {
	assert.equal(historyPauseMs({ minimum_interval_seconds: 3600 }), 60 * MIN);
	assert.equal(historyPauseMs({ minimum_interval_seconds: 1 }), MIN);
	for (const none of [
		undefined,
		null,
		{},
		{ minimum_interval_seconds: "60" },
		{ minimum_interval_seconds: 0 },
	]) {
		assert.equal(historyPauseMs(none), HISTORY_DEFAULT_PAUSE_MS);
	}
});

test("a stored fact in another shape is no fact", () => {
	assert.deepEqual(
		readHistoryContinuation({ applied: 3, moved: true, streams: ["a", 1] }),
		{ applied: 3, moved: true, slowedDown: false, streams: ["a"] },
	);
	assert.equal(
		readHistoryContinuation({ moved: true, slowedDown: true, streams: [] })
			?.slowedDown,
		true,
	);
	assert.equal(
		readHistoryContinuation({ applied: -1, moved: true, streams: [] })?.applied,
		null,
	);
	for (const bad of [
		null,
		"x",
		[],
		{},
		{ moved: "yes", streams: [] },
		{ moved: true },
	]) {
		assert.equal(readHistoryContinuation(bad), null);
	}
});

const SOURCE = "long-history";
const MINIMUM = 30 * MIN;
const schedule = {
	connectorId: SOURCE,
	connectorInstanceId: SOURCE,
	connectorPath: "/unused",
	intervalMs: DAY,
	ownerSubjectId: "owner_local",
	ownerToken: "owner-token",
};

function dispatch(
	ago: number,
	over: Partial<DispatchGovernorDeps> = {},
	runs?: HistoryImportRun[],
	refreshPolicy: Record<string, unknown> = {},
) {
	const completedAt = new Date(NOW - ago).toISOString();
	return createDispatchGovernor({
		getForwardEvidenceDebt: () => false,
		getHistoryImport: () => historyImport(runs ?? [run({ completedAt })]),
		getLastSuccessfulRunAt: () => null,
		getNonPressureRecoverableCount: () => 0,
		getSourcePressureGaps: () => [],
		onHumanRequiredStateEscalation: () => undefined,
		runtime: {
			announcedBackoffClass: new Map(),
			announcedBlockedClass: new Map(),
			history: [],
			lastRunTime: new Map([[SOURCE, NOW - ago]]),
			notifiedCooldownIdentity: new Map(),
		},
		...over,
	}).evaluateBackoffDispatch(
		{
			...schedule,
			manifest: {
				capabilities: {
					refresh_policy: {
						minimum_interval_seconds: MINIMUM / 1000,
						...refreshPolicy,
					},
				},
			},
		},
		NOW,
	);
}

test("the next part starts after the source's minimum interval though the schedule is a day away, and not before", async () => {
	assert.equal((await dispatch(MINIMUM - 1)).eligible, false);
	const due = await dispatch(MINIMUM);
	assert.deepEqual([due.eligible, due.recoveryOnly ?? false], [true, false]);
	assert.equal(
		(await dispatch(MINIMUM, { getHistoryImport: () => null })).eligible,
		false,
		"with nothing waiting the schedule holds",
	);
});

test("nothing starts early while a run is going, after a failure, once the import has stopped, or when the look-up fails", async () => {
	const at = new Date(NOW - 2 * MINIMUM).toISOString();
	const running = run({
		status: "running",
		completedAt: null,
		continuation: null,
	});
	const part = run({ completedAt: at });
	const failed = run({ status: "failed", completedAt: at, continuation: null });
	const stuck = times(HISTORY_SAME_POSITION_RUNS, {
		completedAt: at,
		continuation: { ...PART, applied: 0, moved: false },
	});
	for (const runs of [[running, part], [failed, part], stuck]) {
		assert.equal((await dispatch(2 * MINIMUM, {}, runs)).eligible, false);
	}
	const unreadable = await dispatch(2 * MINIMUM, {
		getHistoryImport: () => {
			throw new Error("store unreadable");
		},
	});
	assert.equal(unreadable.eligible, false);
});

test("a source that asked DataConnect to slow down is left alone, whatever history is waiting", async () => {
	const pressure = {
		attemptCount: 0,
		lastPressureAt: new Date(NOW - 2 * MINIMUM).toISOString(),
		nextAttemptAfter: new Date(NOW + 6 * 60 * MIN).toISOString(),
		reason: "rate_limited",
	};
	assert.equal(
		(await dispatch(2 * MINIMUM, { getSourcePressureGaps: () => [pressure] }))
			.eligible,
		false,
	);
});

test("a part that was told to slow down is followed at the next scheduled check, not early", async () => {
	const completedAt = new Date(NOW - 2 * MINIMUM).toISOString();
	const slowed = run({
		completedAt,
		continuation: { ...PART, slowedDown: true },
	});
	assert.equal((await dispatch(2 * MINIMUM, {}, [slowed])).eligible, false);
	assert.equal(
		(await dispatch(2 * MINIMUM, {}, [run({ completedAt }), slowed])).eligible,
		true,
		"only the newest part decides",
	);
	assert.equal((await dispatch(DAY, {}, [slowed])).eligible, true);
});

test("after two runs cut short the schedule sets the pace, counted from the last of them", async () => {
	const went = (ago: number, over: Partial<HistoryImportRun> = {}) =>
		run({ completedAt: new Date(NOW - ago).toISOString(), ...over });
	const good = went(3 * DAY);
	// The last run that ended by itself is three days old, so the daily check is long due.
	const eligible = async (...runs: HistoryImportRun[]) =>
		(await dispatch(3 * DAY, {}, runs)).eligible;
	assert.equal(await eligible(went(MIN, cut), good), true, "one is chance");
	const twice = [went(DAY - MIN, cut), went(DAY, cut), good];
	assert.equal(await eligible(...twice), false);
	assert.equal(
		await eligible(went(DAY, cut), went(DAY + MIN, cut), good),
		true,
		"a day after the last one",
	);
	assert.equal(
		await eligible(...times(HISTORY_IMPORT_ROWS, { ...cut, completedAt: went(MIN).completedAt })),
		false,
		"nor when nothing but such runs is in sight",
	);
});

test("a source that is likely to need a person gets no early start, whatever else it says", async () => {
	for (const interaction_posture of ["otp_likely", "manual_action_likely"]) {
		const policy = { background_safe: true, interaction_posture };
		assert.equal(
			(await dispatch(2 * MINIMUM, {}, undefined, policy)).eligible,
			false,
			interaction_posture,
		);
		assert.equal((await dispatch(DAY, {}, undefined, policy)).eligible, true);
	}
	const { eligible } = await dispatch(2 * MINIMUM, {}, undefined, {
		interaction_posture: "credentials",
	});
	assert.equal(eligible, true, "a saved sign-in needs nobody");
});

test("left-over details take every second run, so neither they nor the history starve", async () => {
	const waiting = { getNonPressureRecoverableCount: () => 4 };
	const at = new Date(NOW - MINIMUM).toISOString();
	const first = await dispatch(MINIMUM, waiting);
	assert.deepEqual([first.eligible, first.recoveryOnly], [true, true]);
	const second = await dispatch(MINIMUM, waiting, [
		run({ completedAt: at, continuation: null, recoveryOnly: true }),
		run(),
	]);
	assert.deepEqual(
		[second.eligible, second.recoveryOnly ?? false],
		[true, false],
	);
});
