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
/** Most days listed per kind in Details; the rest are counted. */
const DAYS_LISTED_PER_KIND = 5;

type Words = { readonly streams?: readonly StreamManifestEntry[]; readonly serviceName?: string };
const DAY_MS = 86_400_000;
const n = (count: number) => count.toLocaleString("en-US");

function missingItems(entry: RefCollectionReportEntry): { waiting: number; permanent: number } {
  return { waiting: entry.pending_detail_gaps ?? 0, permanent: entry.permanent_items ?? entry.set_aside_items ?? 0 };
}

/** A count that came from a bounded read is a floor. */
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
  /** Kinds with more than 1 in 100 missing: the missing count (a floor when `floor`), and held plus missing. */
  readonly share: readonly { readonly stream: string; readonly missing: number; readonly total: number; readonly floor: boolean }[];
}

/**
 * The kinds whose gap is big enough for the main line: none of it held (a measured zero, never an unknown count),
 * or missing / (held + missing) over 1 in 100. A kind whose held count is unknown makes no claim.
 */
export function mainLineKinds(source: RefConnectorSummary): MainKinds {
  const whole: string[] = [];
  const share: { stream: string; missing: number; total: number; floor: boolean }[] = [];
  for (const entry of source.collection_report ?? []) {
    if (!GAP_CONDITIONS.includes(entry.coverage_condition)) continue;
    const { count: held } = sourceKindLine(source, entry.stream);
    if (held === null) continue;
    if (held === 0) { whole.push(entry.stream); continue; }
    const { waiting, permanent } = missingItems(entry);
    const missing = waiting + permanent;
    if (missing > 0 && missing / (held + missing) > REAL_SHARE) share.push({ stream: entry.stream, missing, total: held + missing, floor: isFloor(entry) });
  }
  return { whole: [...new Set(whole)], share };
}

export function allGapKinds(source: RefConnectorSummary): string[] {
  return [...new Set((source.collection_report ?? []).filter(entry => GAP_CONDITIONS.includes(entry.coverage_condition)).map(entry => entry.stream))];
}

/**
 * "About 1,200 of your 11,400 attachments are not copied yet." A missing count from a bounded read is a floor, and
 * the total with it, so the sentence says "At least" and gives no total.
 */
export function shareSentence({ stream, missing, total, floor }: MainKinds["share"][number], words: Words): string {
  const label = sourceRecordLabel(stream, words.streams);
  const owner = /^your\s/i.test(label) ? "your" : "the";
  const noun = countNoun(stream, 2, words);
  const verb = missing === 1 ? "is" : "are";
  return floor
    ? `At least ${n(missing)} of ${owner} ${noun} ${verb} not copied yet.`
    : `${roughly(missing)} of ${owner} ${n(total)} ${noun} ${verb} not copied yet.`;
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
 * Permanent first (one sentence per recorded reason), then waiting with no recorded try (oldest local day first),
 * then still being tried, then tried for over 30 days. Days are the owner's (`zone`); a count from a bounded
 * read says "At least".
 */
export function gapDetailSentences(source: RefConnectorSummary, words: Words & { readonly now: Date; readonly zone: PersonZone }): string[] {
  const service = words.serviceName ?? "The service";
  const onMainLine = new Set(mainLineKinds(source).share.map(item => item.stream));
  const entries = [...(source.collection_report ?? [])].sort((a, b) => a.stream.localeCompare(b.stream));
  const permanent: string[] = [];
  const untried: { at: string; text: string }[] = [];
  const tried: { count: number; noun: (count: number) => string }[] = [];
  const stale: string[] = [];
  const more: string[] = [];
  const thisYear = personDay(words.now.getTime(), words.zone).slice(0, 4);
  const date = (at: string) => personDate(at, words.zone, personDay(at, words.zone).slice(0, 4) !== thisYear);
  for (const entry of entries) {
    const noun = (count: number) => countNoun(entry.stream, count, words);
    const lost = missingItems(entry).permanent;
    if (lost > 0) {
      const buckets = entry.permanent_reasons ?? [{ reason: null, count: lost }];
      const worded = buckets.filter(({ reason }) => permanentReasonWords(reason, service, 2) !== null);
      const unknown = buckets.filter(bucket => !worded.includes(bucket)).reduce((sum, { count }) => sum + count, 0);
      const lead = (count: number) => `${entry.permanent_items_is_floor === true ? "At least " : ""}${n(count)} ${noun(count)}`;
      for (const { reason, count } of worded) permanent.push(`${lead(count)} could not be copied. ${permanentReasonWords(reason, service, count)}`);
      if (unknown > 0) permanent.push(`${lead(unknown)} could not be copied.`);
    }
    const now = words.now.getTime();
    const days = new Map<string, { first: string; count: number }>();
    const staleRows: { first: string; recentTry: boolean }[] = [];
    let triedCount = 0;
    const rows = entry.waiting_items ?? [];
    for (const row of rows) {
      const age = now - Date.parse(row.first_failed_at);
      if (row.tried === true && age > STALE_DAYS * DAY_MS) {
        staleRows.push({ first: row.first_failed_at, recentTry: row.last_attempt_at !== null && now - Date.parse(row.last_attempt_at) <= STALE_DAYS * DAY_MS });
      } else if (row.tried === true) {
        triedCount += 1;
      } else {
        const day = personDay(row.first_failed_at, words.zone);
        const group = days.get(day) ?? { first: row.first_failed_at, count: 0 };
        group.count += 1;
        days.set(day, group);
      }
    }
    const listed = [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [, { first, count }] of listed.slice(0, DAYS_LISTED_PER_KIND)) {
      untried.push({ at: first, text: `${n(count)} ${noun(count)} ${count === 1 ? "was" : "were"} not copied on ${date(first)}.` });
    }
    const overflow = listed.slice(DAYS_LISTED_PER_KIND).reduce((sum, [, { count }]) => sum + count, 0);
    if (overflow > 0) untried.push({ at: listed[DAYS_LISTED_PER_KIND]![1].first, text: `${n(overflow)} more ${noun(overflow)} ${overflow === 1 ? "was" : "were"} not copied on later days.` });
    if (triedCount > 0) tried.push({ count: triedCount, noun });
    if (staleRows.length > 0) {
      const since = staleRows.reduce((oldest, row) => (row.first < oldest ? row.first : oldest), staleRows[0]!.first);
      const promise = staleRows.some(row => row.recentTry) ? " DataConnect still tries now and then." : "";
      stale.push(`${n(staleRows.length)} ${noun(staleRows.length)} ${staleRows.length === 1 ? "has" : "have"} not copied since ${date(since)}.${promise}`);
    }
    // Rows read are a bounded sample; the kind's own count may be larger. Say so rather than state the sample as the whole.
    const unlisted = (entry.pending_detail_gaps ?? 0) - rows.length;
    if (unlisted > 0 && rows.length > 0 && !onMainLine.has(entry.stream)) {
      more.push(`${isFloor(entry) ? "At least " : ""}${n(unlisted)} more ${noun(unlisted)} ${unlisted === 1 ? "is" : "are"} not copied yet.`);
    }
  }
  const beingTried = tried.length > 0
    ? [`${joinHuman(tried.map(({ count, noun }) => `${n(count)} ${noun(count)}`))} ${tried.reduce((sum, { count }) => sum + count, 0) === 1 ? "is" : "are"} still being tried.`]
    : [];
  return [...permanent, ...untried.sort((a, b) => a.at.localeCompare(b.at)).map(({ text }) => text), ...beingTried, ...stale, ...more];
}
