// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDate, personDay, type PersonZone } from "../history/day-cut.ts";
import { streamSingularLabel, type StreamManifestEntry } from "@pdpp/display";
import type { RefCollectionReportEntry, RefConnectorSummary } from "./ref-client.ts";
import { joinHuman } from "./join-human.ts";
import { sourceKindLine } from "./source-kind-line.ts";
import { midSentenceKind, singularNoun, sourceRecordLabel } from "./source-record-label.ts";

/** Coverage conditions that say some of a kind did not come. */
export const GAP_CONDITIONS = ["retryable_gap", "terminal_gap", "gaps", "partial"];

/** A kind is a real share missing when more than 1 in 100 of it is. */
const REAL_SHARE = 0.01;
/** A try that still has not worked after this long is "not copied since", not "being tried". */
const STALE_DAYS = 30;

type Words = { readonly streams?: readonly StreamManifestEntry[]; readonly serviceName?: string };
const DAY_MS = 86_400_000;
const n = (count: number) => count.toLocaleString("en-US");

function missingItems(entry: RefCollectionReportEntry): { waiting: number; permanent: number } {
  return { waiting: entry.pending_detail_gaps ?? 0, permanent: entry.permanent_items ?? entry.set_aside_items ?? 0 };
}

/** A count that came from a bounded read is a floor: it is not said, rather than said as if it were a count. */
function isFloor(entry: RefCollectionReportEntry): boolean {
  return entry.pending_detail_gaps_is_floor === true || entry.permanent_items_is_floor === true;
}

/** 1,243 -> "About 1,200"; a figure under 100 is exact. */
function roughly(count: number): string {
  if (count < 100) return n(count);
  const digits = 10 ** (Math.floor(Math.log10(count)) - 1);
  const rounded = Math.round(count / digits) * digits;
  return `${rounded === count ? "" : "About "}${n(rounded)}`;
}

/**
 * The kind as a noun after a number. One item: the stream's declared singular label, else the display helper's
 * singular of its label, with "Your" dropped and the first word lowered (the service's own name keeps its case).
 * Several: the plural label the same way.
 */
export function countNoun(name: string, count: number, words: Words): string {
  const service = words.serviceName ? { displayName: words.serviceName } : undefined;
  const entry = words.streams?.find(stream => stream.name === name);
  if (count === 1 && entry?.display?.label) {
    const singular = midSentenceKind(streamSingularLabel(entry) ?? null, service)?.replace(/^the\s+/i, "");
    if (singular) return singular;
  }
  const plural = (midSentenceKind(sourceRecordLabel(name, words.streams), service) ?? name).replace(/^the\s+/i, "");
  return count === 1 ? singularNoun(plural) ?? "item" : plural;
}

export interface MainKinds {
  /** Kinds proven empty: a held count of zero, with some of it not copied. */
  readonly whole: readonly string[];
  /** Kinds with more than 1 in 100 missing: the exact missing count, and held plus missing. */
  readonly share: readonly { readonly stream: string; readonly missing: number; readonly total: number }[];
}

/**
 * The kinds whose gap is big enough for the main line: none of it held (a measured zero, never an unknown count),
 * or missing / (held + missing) over 1 in 100. A kind whose held count is unknown makes no claim.
 */
export function mainLineKinds(source: RefConnectorSummary): MainKinds {
  const whole: string[] = [];
  const share: { stream: string; missing: number; total: number }[] = [];
  for (const entry of source.collection_report ?? []) {
    if (!GAP_CONDITIONS.includes(entry.coverage_condition)) continue;
    const { count: held } = sourceKindLine(source, entry.stream);
    if (held === null) continue;
    if (held === 0) { whole.push(entry.stream); continue; }
    const { waiting, permanent } = missingItems(entry);
    const missing = waiting + permanent;
    if (isFloor(entry)) continue;
    if (missing > 0 && missing / (held + missing) > REAL_SHARE) share.push({ stream: entry.stream, missing, total: held + missing });
  }
  return { whole: [...new Set(whole)], share };
}

export function allGapKinds(source: RefConnectorSummary): string[] {
  return [...new Set((source.collection_report ?? []).filter(entry => GAP_CONDITIONS.includes(entry.coverage_condition)).map(entry => entry.stream))];
}

/** "About 1,200 of your 12,643 attachments are not copied yet." Both numbers are exact counts; only the first is rounded. */
export function shareSentence({ stream, missing, total }: MainKinds["share"][number], words: Words): string {
  const label = sourceRecordLabel(stream, words.streams);
  const owner = /^your\s/i.test(label) ? "your" : "the";
  return `${roughly(missing)} of ${owner} ${n(total)} ${countNoun(stream, 2, words)} ${missing === 1 ? "is" : "are"} not copied yet.`;
}

/** Why an item could not be copied, only for a reason code whose meaning the gap store documents; anything else says nothing. */
function permanentReasonWords(reason: string | null, service: string, count: number): string | null {
  const them = count === 1 ? "it" : "them";
  switch (reason) {
    case "not_found":
    case "gone":
      return `${service} no longer has ${them}.`;
    case "permanent_forbidden":
      return `${service} does not let DataConnect copy ${them}.`;
    case "too_large":
      return `${count === 1 ? "It is" : "They are"} too large to copy.`;
    default:
      return null;
  }
}

/**
 * Everything about what did not copy that is not a main-line fact: one sentence per cause, with counts.
 * Permanent first (one sentence per recorded reason), then waiting with no recorded try (one sentence per kind),
 * then still being tried, then tried for over 30 days. Dates are the owner's days (`zone`). A count that came from a
 * bounded read with no exact count behind it is not said.
 */
export function gapDetailSentences(source: RefConnectorSummary, words: Words & { readonly now: Date; readonly zone: PersonZone }): string[] {
  const service = words.serviceName ?? "The service";
  const onMainLine = new Set(mainLineKinds(source).share.map(item => item.stream));
  const entries = [...(source.collection_report ?? [])].sort((a, b) => a.stream.localeCompare(b.stream));
  const permanent: string[] = [];
  const untried: { at: string; text: string }[] = [];
  const tried: { count: number; noun: (count: number) => string }[] = [];
  const stale: string[] = [];
  const thisYear = personDay(words.now.getTime(), words.zone).slice(0, 4);
  const date = (at: string) => personDate(at, words.zone, personDay(at, words.zone).slice(0, 4) !== thisYear);
  const now = words.now.getTime();
  for (const entry of entries) {
    const noun = (count: number) => countNoun(entry.stream, count, words);
    const lost = missingItems(entry).permanent;
    if (lost > 0 && entry.permanent_items_is_floor !== true) {
      const buckets = entry.permanent_reasons ?? [{ reason: null, count: lost }];
      const worded = buckets.filter(({ reason }) => permanentReasonWords(reason, service, 2) !== null);
      const unknown = buckets.filter(bucket => !worded.includes(bucket)).reduce((sum, { count }) => sum + count, 0);
      for (const { reason, count } of worded) permanent.push(`${n(count)} ${noun(count)} could not be copied. ${permanentReasonWords(reason, service, count)}`);
      if (unknown > 0) permanent.push(`${n(unknown)} ${noun(unknown)} could not be copied.`);
    }
    const waiting = entry.pending_detail_gaps ?? 0;
    if (waiting === 0 || entry.pending_detail_gaps_is_floor === true || onMainLine.has(entry.stream)) continue;
    const rows = entry.waiting_items ?? [];
    const first = rows[0]?.first_failed_at;
    if (rows.length < waiting) {
      // The rows read do not cover every waiting item, so they cannot say how many were tried or on which days.
      untried.push({ at: first ?? "", text: `${n(waiting)} ${noun(waiting)} ${waiting === 1 ? "was" : "were"} not copied.` });
      continue;
    }
    const never: string[] = [];
    const staleRows: { first: string; recentTry: boolean }[] = [];
    let triedCount = 0;
    for (const row of rows) {
      const age = now - Date.parse(row.first_failed_at);
      if (row.tried === true && age > STALE_DAYS * DAY_MS) {
        staleRows.push({ first: row.first_failed_at, recentTry: row.last_attempt_at !== null && now - Date.parse(row.last_attempt_at) <= STALE_DAYS * DAY_MS });
      } else if (row.tried === true) {
        triedCount += 1;
      } else {
        never.push(row.first_failed_at);
      }
    }
    if (never.length > 0) {
      const sorted = [...never].sort();
      const [from, to] = [sorted[0]!, sorted[sorted.length - 1]!];
      const when = personDay(from, words.zone) === personDay(to, words.zone) ? `on ${date(from)}` : `between ${date(from)} and ${date(to)}`;
      untried.push({ at: from, text: `${n(never.length)} ${noun(never.length)} ${never.length === 1 ? "was" : "were"} not copied ${when}.` });
    }
    if (triedCount > 0) tried.push({ count: triedCount, noun });
    if (staleRows.length > 0) {
      const since = staleRows.reduce((oldest, row) => (row.first < oldest ? row.first : oldest), staleRows[0]!.first);
      const promise = staleRows.some(row => row.recentTry) ? " DataConnect still tries now and then." : "";
      stale.push(`${n(staleRows.length)} ${noun(staleRows.length)} ${staleRows.length === 1 ? "has" : "have"} not copied since ${date(since)}.${promise}`);
    }
  }
  const beingTried = tried.length > 0
    ? [`${joinHuman(tried.map(({ count, noun }) => `${n(count)} ${noun(count)}`))} ${tried.reduce((sum, { count }) => sum + count, 0) === 1 ? "is" : "are"} still being tried.`]
    : [];
  return [...permanent, ...untried.sort((a, b) => a.at.localeCompare(b.at)).map(({ text }) => text), ...beingTried, ...stale];
}
