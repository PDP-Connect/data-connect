// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How far a running sync is, from the numbers its connector already reports (`run.progress_reported` with `count` and
 * `total`). A connector that reports no numbers gives null, and the page says what it says without them.
 */

import { countWords, formatCount } from "@pdpp/display/plain-words";
import type { SpineEvent } from "./ref-client.ts";

export interface RunProgress {
  readonly count: number;
  readonly total: number;
  /** An estimate from this run's own pace, or null while there is too little to judge it by. */
  readonly minutesLeft: number | null;
}

const PROGRESS_EVENT = "run.progress_reported";
/** Too few items, or too short a time, says nothing about the pace. */
const MIN_ITEMS_FOR_PACE = 10;
const MIN_MS_FOR_PACE = 60_000;
/** Longer than this between two reports, the computer slept or the sync waited for the person: not time spent copying. */
const LONGEST_WORKING_GAP_MS = 10 * 60_000;

/** A progress report about the sync itself, not about the connector's own debug trace. */
export function isUserFacingProgressEvent(event: SpineEvent): boolean {
  const message = typeof event.data.message === "string" ? event.data.message : "";
  return !(
    message.startsWith("tracing enabled;") ||
    message.startsWith("trace written to ") ||
    message.startsWith("failed to write trace:")
  );
}

function numbersOf(event: SpineEvent): { count: number; total: number } | null {
  const { count, total } = event.data;
  return typeof count === "number" && typeof total === "number" && Number.isSafeInteger(count) && Number.isSafeInteger(total) &&
    count >= 0 && total > 0
    ? { count, total }
    : null;
}

/**
 * The newest numbers, while they still describe what the sync is doing: not once that part has reached its total, and
 * not once the sync has moved on to another kind of record. Only a complete timeline counts: a cut-off one can lack the
 * reports from which the pace is judged.
 */
export function getRunProgress(events: readonly SpineEvent[], complete: boolean, now: number): RunProgress | null {
  if (!complete) return null;
  const reports = events.filter((event) => event.event_type === PROGRESS_EVENT && isUserFacingProgressEvent(event));
  const lastIndex = reports.findLastIndex((event) => numbersOf(event) !== null);
  const last = reports[lastIndex];
  const numbers = last ? numbersOf(last) : null;
  if (!(last && numbers) || numbers.count >= numbers.total) return null;
  // A report with no words is the server's own wait for storage, not a new part of the sync.
  const movedOn = reports.slice(lastIndex + 1).some((event) => typeof event.data.message === "string" && event.stream_id !== last.stream_id);
  if (movedOn) return null;

  // The same part goes on without numbers: the last count is old, so a time worked out from it would only grow.
  const countIsOld = reports.slice(lastIndex + 1).some((event) => typeof event.data.message === "string");

  // The pace is read only from the unbroken run of reports about this same part: same kind, same total, never counting
  // down. A long gap counts neither as time nor for the items reported at its end, nor does one in which the clock was
  // set back.
  let later = { at: Date.parse(last.occurred_at), count: numbers.count };
  const sinceLast = Math.max(0, now - later.at);
  let elapsed = sinceLast;
  let done = 0;
  let leftOut = 0;
  for (const event of reports.slice(0, lastIndex).reverse()) {
    const earlier = numbersOf(event);
    if (!earlier) continue;
    if (event.stream_id !== last.stream_id || earlier.total !== numbers.total || earlier.count > later.count) break;
    const at = Date.parse(event.occurred_at);
    const gap = later.at - at;
    const items = later.count - earlier.count;
    if (gap >= 0 && gap <= LONGEST_WORKING_GAP_MS) {
      elapsed += gap;
      done += items;
    } else if (gap > 0) {
      leftOut += items;
    }
    later = { at, count: earlier.count };
  }
  // When half as many came at the ends of long gaps as between the others, long gaps are how this sync works, not a pause.
  const paceIsKnown = !countIsOld && sinceLast <= LONGEST_WORKING_GAP_MS && leftOut * 2 < done &&
    done >= MIN_ITEMS_FOR_PACE && elapsed >= MIN_MS_FOR_PACE;
  const minutesLeft = paceIsKnown
    ? Math.round(((numbers.total - numbers.count) * elapsed) / done / 60_000)
    : null;
  return { ...numbers, minutesLeft };
}

function timeLeft(minutes: number, language: string): string {
  if (minutes < 1) return "less than a minute left";
  // An estimate this long is not good to the minute.
  const words = minutes < 90
    ? countWords(minutes, { one: "minute", other: "minutes" }, language)
    : countWords(Math.round(minutes / 60), { one: "hour", other: "hours" }, language);
  return `about ${words} left`;
}

/** "240 of 1,300, about 18 minutes left." */
export function runProgressSentence({ count, total, minutesLeft }: RunProgress, language = "en-US"): string {
  const done = `${formatCount(count, language)} of ${formatCount(total, language)}`;
  return minutesLeft === null ? `${done}.` : `${done}, ${timeLeft(minutesLeft, language)}.`;
}

/** What storage has accepted so far. Only a complete timeline counts; a cut-off one would understate. */
export function getArrivedSoFar(events: readonly SpineEvent[], complete: boolean): { count: number; kind: string }[] | null {
  if (!complete) {
    return null;
  }
  const byStream = new Map<string, number>();
  for (const event of events) {
    if (event.event_type !== "run.batch_ingested") {
      continue;
    }
    const count = event.data.records_accepted ?? event.data.records_flushed;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || !event.stream_id) {
      return null;
    }
    byStream.set(event.stream_id, (byStream.get(event.stream_id) ?? 0) + count);
  }
  const kinds = [...byStream].filter(([, count]) => count > 0).map(([kind, count]) => ({ count, kind }));
  return kinds.length ? kinds : null;
}
