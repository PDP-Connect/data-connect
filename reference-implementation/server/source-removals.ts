// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a source removes most of a list, the owner is told and can bring the records back.
 *
 * A removal hides the records at once, and nothing here delays it. The notice is worked out each time it is read. What
 * was removed is listed for 30 days, also when it is too little for a notice, and can be brought back in the same way.
 */

import type { PersonScope } from "./person-scope.ts";
import { decodeKey, saveRemovedRecords } from "./records.ts";
import {
	countNewByDay,
	countThereBefore,
	listRemovalAnswers,
	listRemovalMoments,
	listSyncTimes,
	pruneSourceRemovals,
	type RemovalMoment,
	type RemovedRecord,
	readRemovedRecords,
	REMOVAL_WRITES,
	saveRemovalAnswer,
	type SyncTimes,
} from "./stores/source-removal-store.ts";

const DAY_MS = 86_400_000;
const NOTICE_WINDOW_MS = 7 * DAY_MS;
const KEPT_MS = 30 * DAY_MS;
/** A notice needs more removals than this. */
const NOTICE_MINIMUM = 5;
/** The most records that are brought back in one transaction, so that a sync never waits for more. */
export const BRING_BACK_BATCH = 100;

/** What the page says. It fills in the names in braces from the fields beside them, and `{source}` itself. */
const NOTICE_SENTENCE = "{source} removed {removed} of your {total} {list} on {day}.";
const REMOVAL_SENTENCE = "{source} removed {removed} {list} on {day}.";
const STAY_SENTENCE = "Records you bring back stay, also if {source} no longer has them.";
const NEW_IDS_SENTENCE =
	"{source} also sent {new_records} new ones that day. If they are the same ones, you will see them twice.";

interface Removal {
	/** The UTC day on which most of these records were removed. */
	readonly day: string;
	/** The first and the last removal, both included. Send them back unchanged to bring exactly these records back. */
	readonly from: string;
	readonly list: string;
	/** Records of the same list that are there now and were first copied on `day`. */
	readonly new_records: number;
	readonly removed: number;
	readonly to: string;
}

interface RemovalSentences {
	/** Null when too few new records came that day to be the same ones under new ids. */
	readonly new_ids: string | null;
	readonly removed: string;
	readonly stay: string;
}

export interface RemovalNotice extends Removal {
	readonly sentences: RemovalSentences;
	readonly total: number;
}

export interface ListedRemoval extends Removal {
	/** Whether the owner has said "That's right" since. */
	readonly answered: boolean;
	readonly sentences: RemovalSentences;
}

export interface SourceRemovals {
	readonly notices: RemovalNotice[];
	readonly removals: ListedRemoval[];
}

export interface RemovalWindow {
	readonly from: string;
	readonly moments: readonly RemovalMoment[];
	readonly removed: number;
	readonly to: string;
}

const dayOf = (instant: string): string => instant.slice(0, 10);
const earlier = (instant: string, ms: number): string => new Date(Date.parse(instant) - ms).toISOString();
const keptSince = (now: string): string => earlier(now, KEPT_MS);

function windowOf(moments: readonly RemovalMoment[]): RemovalWindow {
	const first = moments[0] as RemovalMoment;
	const last = moments.at(-1) as RemovalMoment;
	return {
		from: first.at,
		moments,
		removed: moments.reduce((sum, moment) => sum + moment.count, 0),
		to: last.at,
	};
}

/** Moments `start` up to `end`, not included, of a list's removals. */
export interface NoticeSpan {
	readonly end: number;
	readonly removed: number;
	readonly start: number;
}

/**
 * The spans of 7 days that could give a notice, most removals first. A span that lies inside another is left out: it
 * has fewer removals and no fewer records from before it. A source that removes steadily has as many spans as moments,
 * so a span holds no copy of its moments.
 */
export function noticeSpans(moments: readonly RemovalMoment[]): NoticeSpan[] {
	const times = moments.map((moment) => Date.parse(moment.at));
	const spans: NoticeSpan[] = [];
	let end = 0;
	let removed = 0;
	let coveredTo = 0;
	for (const [start, first] of moments.entries()) {
		const limit = (times[start] as number) + NOTICE_WINDOW_MS;
		while (end < moments.length && (times[end] as number) < limit) {
			removed += (moments[end] as RemovalMoment).count;
			end += 1;
		}
		if (end > coveredTo && removed > NOTICE_MINIMUM) {
			spans.push({ end, removed, start });
		}
		coveredTo = Math.max(coveredTo, end);
		removed -= first.count;
	}
	return spans.sort((a, b) => b.removed - a.removed || a.start - b.start);
}

/** When the sync that was going on at `at` began, no more than a day before; null when no sync is known. */
export function syncStartAt(syncs: readonly SyncTimes[], at: string): string | null {
	const since = earlier(at, DAY_MS);
	let low = 0;
	let high = syncs.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if ((syncs[middle] as SyncTimes).startedAt > at) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}
	for (let index = low; index < syncs.length; index += 1) {
		const { completedAt, startedAt } = syncs[index] as SyncTimes;
		if (startedAt < since) {
			return null;
		}
		if (completedAt === null || completedAt >= at) {
			return startedAt;
		}
	}
	return null;
}

/** One entry for each UTC day, and never one across the owner's last "That's right". */
export function removalsByDay(moments: readonly RemovalMoment[], answeredAt: string): RemovalWindow[] {
	const groups = new Map<string, RemovalMoment[]>();
	for (const moment of moments) {
		const key = `${dayOf(moment.at)} ${moment.at <= answeredAt}`;
		const group = groups.get(key);
		if (group) {
			group.push(moment);
		} else {
			groups.set(key, [moment]);
		}
	}
	return [...groups.values()].map(windowOf);
}

/** The day with the most removals, and how many records it lost. */
function busiestDay(moments: readonly RemovalMoment[]): { day: string; removed: number } {
	const days = new Map<string, number>();
	for (const { at, count } of moments) {
		days.set(dayOf(at), (days.get(dayOf(at)) ?? 0) + count);
	}
	const [[day, removed]] = [...days].sort((a, b) => b[1] - a[1]) as [[string, number]];
	return { day, removed };
}

interface List {
	readonly connectorInstanceId: string;
	readonly stream: string;
}

/**
 * The window with a notice, and how many records are there now from before it. A list has a notice when the removals
 * are more than half of them and those records together, which is when they outnumber those records.
 */
async function findNotice(
	scope: PersonScope,
	list: List,
	moments: readonly RemovalMoment[],
	syncs: readonly SyncTimes[],
): Promise<{ there: number; window: RemovalWindow } | null> {
	const spans = noticeSpans(moments);
	const most = spans[0]?.removed;
	if (most === undefined) {
		return null;
	}
	const startOf = (span: NoticeSpan) => (moments[span.start] as RemovalMoment).at;
	// Records from before every span are there for each of them. In a large list they rule out most spans at once.
	const always = await countThereBefore(scope, list, earlier((moments[0] as RemovalMoment).at, DAY_MS), most);
	let ruledOutFrom: string | null = null;
	for (const span of spans) {
		if (always >= span.removed) {
			return null; // The spans that follow have no more removals.
		}
		// A sync can save new records before it removes the old ones, so "before" is before that sync began.
		const before = syncStartAt(syncs, startOf(span)) ?? startOf(span);
		if (ruledOutFrom !== null && before >= ruledOutFrom) {
			continue; // Fewer removals than in a span already ruled out, and no fewer records from before.
		}
		// biome-ignore lint/performance/noAwaitInLoops: most spans are ruled out by the one before, without a question.
		const there = await countThereBefore(scope, list, before, span.removed);
		if (there < span.removed) {
			return { there, window: windowOf(moments.slice(span.start, span.end)) };
		}
		ruledOutFrom = before;
	}
	return null;
}

function describe(
	stream: string,
	window: RemovalWindow,
	newByDay: ReadonlyMap<string, number>,
	removedSentence: string,
): Removal & { readonly sentences: RemovalSentences } {
	const busiest = busiestDay(window.moments);
	const newRecords = newByDay.get(busiest.day) ?? 0;
	return {
		day: busiest.day,
		from: window.from,
		list: stream,
		new_records: newRecords,
		removed: window.removed,
		sentences: {
			new_ids: newRecords > 0 && newRecords * 2 >= busiest.removed ? NEW_IDS_SENTENCE : null,
			removed: removedSentence,
			stay: STAY_SENTENCE,
		},
		to: window.to,
	};
}

/** The notices of one source and everything it removed in the last 30 days that is still removed. */
export async function readSourceRemovals(
	scope: PersonScope,
	connectorInstanceId: string,
	now: string,
): Promise<SourceRemovals> {
	const since = keptSince(now);
	const [lists, answers, syncs] = await Promise.all([
		listRemovalMoments(scope, connectorInstanceId, since),
		listRemovalAnswers(scope, connectorInstanceId),
		listSyncTimes(scope, connectorInstanceId, earlier(since, DAY_MS)),
	]);
	const notices: RemovalNotice[] = [];
	const removals: ListedRemoval[] = [];
	for (const [stream, moments] of lists) {
		const list = { connectorInstanceId, stream };
		const answeredAt = answers.get(stream) ?? "";
		// biome-ignore lint/performance/noAwaitInLoops: one list at a time, so that a source with many never floods the database.
		const newByDay = await countNewByDay(scope, list, since);
		const notice = await findNotice(
			scope,
			list,
			moments.filter((moment) => moment.at > answeredAt),
			syncs,
		);
		if (notice) {
			notices.push({
				...describe(stream, notice.window, newByDay, NOTICE_SENTENCE),
				total: notice.window.removed + notice.there,
			});
		}
		for (const window of removalsByDay(moments, answeredAt)) {
			removals.push({
				...describe(stream, window, newByDay, REMOVAL_SENTENCE),
				answered: window.to <= answeredAt,
			});
		}
	}
	return { notices, removals };
}

type BringBackPhase = "after-read" | "after-batch";
let phaseHook: ((phase: BringBackPhase) => Promise<void> | void) | null = null;

/** Test-only: runs between reading a batch and saving it, and after each saved batch. */
export function __setBringBackPhaseHookForTest(hook: typeof phaseHook): void {
	phaseHook = hook;
}

/**
 * Bring back what a source removed from one list from `from` to `to`, both included. When the range reaches past the
 * owner's last "That's right", nothing from before it is brought back. Each batch is one transaction, so after a crash
 * the rest is still listed and the next press finishes it. Returns how many records came back.
 */
export async function bringBackRemovals(
	scope: PersonScope,
	target: { readonly connector_id: string; readonly connector_instance_id: string },
	{ from, stream, to }: { readonly from: string; readonly stream: string; readonly to: string },
	now: string,
): Promise<number> {
	const connectorInstanceId = target.connector_instance_id;
	const answeredAt = (await listRemovalAnswers(scope, connectorInstanceId)).get(stream) ?? "";
	const since = keptSince(now);
	const range = {
		after: to > answeredAt ? answeredAt : "",
		connectorInstanceId,
		from: from > since ? from : since,
		stream,
		to,
	};
	let broughtBack = 0;
	let last: RemovedRecord | null = null;
	for (;;) {
		// biome-ignore lint/performance/noAwaitInLoops: each batch commits before the next one is read.
		const batch: RemovedRecord[] = await readRemovedRecords(scope, range, last, BRING_BACK_BATCH);
		if (batch.length === 0) {
			return broughtBack;
		}
		await phaseHook?.("after-read");
		broughtBack += await saveRemovedRecords(
			target,
			batch.map(({ data, emittedAt, recordKey, version }) => ({
				record: { data, emitted_at: emittedAt, key: decodeKey(recordKey), stream },
				version,
			})),
		);
		await phaseHook?.("after-batch");
		last = batch.at(-1) ?? null;
	}
}

/** "That's right": what this list lost up to `to`, included, gives no notice any more. It stays listed and can be brought back. */
export function confirmRemovals(scope: PersonScope, list: List, to: string): Promise<void> {
	return saveRemovalAnswer(scope, list, to);
}

/** Drop what is older than 30 days. The maintenance sweep calls it. */
export function pruneOldSourceRemovals(now: string): Promise<void> {
	return pruneSourceRemovals(REMOVAL_WRITES, keptSince(now));
}
