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
 * not once the sync has moved on to another kind of record. Only a complete timeline counts: a cut-off one holds the
 * oldest events, so its last number is old.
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

  // The pace is read only from the unbroken run of reports about this same part: same kind, same total, never counting down.
  let first = { at: Date.parse(last.occurred_at), count: numbers.count };
  for (const event of reports.slice(0, lastIndex).reverse()) {
    const earlier = numbersOf(event);
    if (!earlier) continue;
    if (event.stream_id !== last.stream_id || earlier.total !== numbers.total || earlier.count > first.count) break;
    first = { at: Date.parse(event.occurred_at), count: earlier.count };
  }
  const done = numbers.count - first.count;
  const elapsed = now - first.at;
  const minutesLeft = done >= MIN_ITEMS_FOR_PACE && elapsed >= MIN_MS_FOR_PACE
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
