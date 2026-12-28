// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_LANGUAGE, personDate, personDay, type PersonZone } from "../history/day-cut.ts";
import type { StreamManifestEntry } from "@pdpp/display";
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import type { RefCollectionReportEntry, RefConnectorSummary } from "./ref-client.ts";
import { sourceKindLine } from "./source-kind-line.ts";
import { midSentenceKind, singularNoun, sourceRecordLabel } from "./source-record-label.ts";

/** A kind with nothing saved because it was not copied: "None" would say the service holds none. */
export const KIND_NOT_COPIED = "Not copied";

/** The kinds a source leaves out, on its page: the person's choice or how the source started. Never a fault. */
export const leftOutLine = (kinds: readonly string[]): string => `Not copied: ${joinList(kinds, DEFAULT_LANGUAGE)}. You can change this under “What to keep”.`;

/** The kinds a new source starts without, where it is added. */
export const offAtFirstLine = (kinds: readonly string[]): string =>
  `At first, this does not copy ${joinList(kinds, DEFAULT_LANGUAGE)}. You can turn that on under “What to keep” on the data source’s page. What is no longer at the source by then can’t be copied.`;

/** What switching kinds off does, before the person saves it. */
export const leavingOutLine = (kinds: readonly string[]): string =>
  `From the next sync on, ${joinList(kinds, DEFAULT_LANGUAGE)} will not be copied. What is already here stays. If you turn this on again later, only what is still at the source can be copied.`;

/** Coverage conditions that say some of a kind did not come. */
export const GAP_CONDITIONS = ["retryable_gap", "terminal_gap", "gaps", "partial"];

/** A kind is a real share missing when more than 1 in 100 of it is. */
const REAL_SHARE = 0.01;
/** A try that still has not worked after this long is "not copied since", not "being tried". */
const STALE_DAYS = 30;

type Words = { readonly streams?: readonly StreamManifestEntry[]; readonly serviceName?: string };
const DAY_MS = 86_400_000;
const n = (count: number) => formatCount(count, DEFAULT_LANGUAGE);

/** `uncounted`: no item is on record, but the sync's own counts say that this many did not come. */
function missingItems(entry: RefCollectionReportEntry): { waiting: number; permanent: number; uncounted: number } {
  const waiting = entry.pending_detail_gaps ?? 0;
  const permanent = entry.permanent_items ?? entry.set_aside_items ?? 0;
  const { considered, covered } = entry;
  const onlyInCounts = waiting + permanent === 0 && GAP_CONDITIONS.includes(entry.coverage_condition) && !isFloor(entry);
  const uncounted = onlyInCounts && typeof considered === "number" && typeof covered === "number" ? Math.max(considered - covered, 0) : 0;
  return { waiting, permanent, uncounted };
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
 * The kind as a noun after a number. One item: the display helper's
 * singular of its label, with "Your" dropped and the first word lowered (the service's own name keeps its case).
 * Several: the plural label the same way.
 */
export function countNoun(name: string, count: number, words: Words): string {
  const service = words.serviceName ? { displayName: words.serviceName } : undefined;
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
    const { held, copied } = sourceKindLine(source, entry.stream);
    // Only a measured held count can be a denominator; a receipt's tally of one attempt contradicting a measured zero makes no claim.
    if (held === null) continue;
    if (held === 0) { if (copied === 0) whole.push(entry.stream); continue; }
    const { waiting, permanent, uncounted } = missingItems(entry);
    const missing = waiting + permanent + uncounted;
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
  const oneItem = missing === 1;
  return `${roughly(missing)} of ${owner} ${n(total)} ${countNoun(stream, 2, words)} ${oneItem ? "is" : "are"} not copied yet.`;
}

/** Why an item could not be copied, only for a reason code whose meaning the gap store documents; anything else says nothing. */
function permanentReasonWords(reason: string | null, service: string, count: number): string | null {
  const oneItem = count === 1;
  const them = oneItem ? "it" : "them";
  switch (reason) {
    case "not_found":
    case "gone":
      return `${service} no longer has ${them}.`;
    case "permanent_forbidden":
      return `${service} does not let DataConnect copy ${them}.`;
    case "too_large":
      return `${oneItem ? "It is" : "They are"} too large to copy.`;
    default:
      return null;
  }
}

/** The kinds whose "About N of your M ..." sentence is in the text the page actually shows as its main line. */
export function shareKindsSaid(source: RefConnectorSummary, words: Words, mainLineTexts: readonly string[]): ReadonlySet<string> {
  const shown = mainLineTexts.join(" ");
  return new Set(mainLineKinds(source).share.filter(item => shown.includes(shareSentence(item, words))).map(item => item.stream));
}

/** One sentence about a kind, and whether it says something the main line did not: a reason, a date or a try. */
type Said = { readonly text: string; readonly adds: boolean };

const isTime = (at: string | null | undefined): at is string => typeof at === "string" && Number.isFinite(Date.parse(at));

/**
 * Everything about what did not copy that the main line did not say: one sentence per cause, with counts.
 * Each kind is worded once, here. When its "About N of M" sentence is on the main line (`said`), Details adds only
 * what that sentence left out (a reason, a date, a try, or the split between waiting and lost); a sentence that would
 * only repeat the count is dropped. When the main line did not say the kind, Details carries its count too.
 * Waiting items are grouped by what is known of them before any word is chosen: a try is promised only for a valid
 * last attempt within 30 days; unknown evidence gets the neutral sentence, with dates only when they are known.
 * Dates are the owner's days (`zone`). A count with no exact count behind it is not said.
 */
export function gapDetailSentences(
  source: RefConnectorSummary,
  words: Words & { readonly now: Date; readonly language?: string; readonly zone: PersonZone; readonly said?: ReadonlySet<string> }
): string[] {
  const service = words.serviceName ?? "The service";
  const said = words.said ?? new Set(mainLineKinds(source).share.map(item => item.stream));
  const entries = [...(source.collection_report ?? [])].sort((a, b) => a.stream.localeCompare(b.stream));
  const permanent: string[] = [];
  const neutral: { at: string; text: string }[] = [];
  const tried: { count: number; noun: (count: number) => string }[] = [];
  const stale: string[] = [];
  const date = (at: string) => personDate(at, words.zone, words.language ?? DEFAULT_LANGUAGE, words.now.getTime());
  const now = words.now.getTime();
  const recent = (at: string | null | undefined) => isTime(at) && now - Date.parse(at) <= STALE_DAYS * DAY_MS;
  for (const entry of entries) {
    const noun = (count: number) => countNoun(entry.stream, count, words);
    const notCopiedCount = (count: number) => countWords(count, { one: `${noun(1)} was`, other: `${noun(2)} were` }, DEFAULT_LANGUAGE);
    const lines: Said[] = [];
    const { permanent: lost, waiting, uncounted } = missingItems(entry);
    if (lost > 0 && entry.permanent_items_is_floor !== true) {
      const buckets = entry.permanent_reasons ?? [{ reason: null, count: lost }];
      const worded = buckets.filter(({ reason }) => permanentReasonWords(reason, service, 2) !== null);
      const unknown = buckets.filter(bucket => !worded.includes(bucket)).reduce((sum, { count }) => sum + count, 0);
      for (const { reason, count } of worded) lines.push({ adds: true, text: `${n(count)} ${noun(count)} could not be copied. ${permanentReasonWords(reason, service, count)}` });
      if (unknown > 0) lines.push({ adds: false, text: `${n(unknown)} ${noun(unknown)} could not be copied.` });
    }
    const neutralLines: { at: string; line: Said }[] = [];
    const triedNow: number[] = [];
    const staleLines: Said[] = [];
    if (uncounted > 0) neutralLines.push({ at: "", line: { adds: false, text: `${notCopiedCount(uncounted)} not copied.` } });
    if (waiting > 0 && entry.pending_detail_gaps_is_floor !== true) {
      const rows = entry.waiting_items ?? [];
      if (entry.waiting_items_complete !== true || rows.length !== waiting) {
        // Legacy or bounded rows cannot prove every distinct item is represented.
        neutralLines.push({ at: "", line: { adds: false, text: `${notCopiedCount(waiting)} not copied.` } });
      } else {
        const unknownEvidence: string[] = [];
        let unknownCount = 0;
        const staleGroups = { quiet: [] as string[], retried: [] as string[] };
        let beingTried = 0;
        for (const row of rows) {
          if (row.tried === true && recent(row.last_attempt_at)) {
            if (isTime(row.first_failed_at) && now - Date.parse(row.first_failed_at) > STALE_DAYS * DAY_MS) staleGroups.retried.push(row.first_failed_at);
            else beingTried += 1;
          } else if (row.tried === true && isTime(row.last_attempt_at)) {
            // A try is on record, but not lately: the item has not copied since it first failed.
            if (isTime(row.first_failed_at)) staleGroups.quiet.push(row.first_failed_at);
            else { unknownCount += 1; }
          } else {
            unknownCount += 1;
            if (isTime(row.first_failed_at)) unknownEvidence.push(row.first_failed_at);
          }
        }
        if (unknownCount > 0) {
          const sorted = [...unknownEvidence].sort();
          const dated = sorted.length === unknownCount && sorted.length > 0;
          const when = !dated ? "" : personDay(sorted[0]!, words.zone) === personDay(sorted[sorted.length - 1]!, words.zone)
            ? ` on ${date(sorted[0]!)}`
            : ` between ${date(sorted[0]!)} and ${date(sorted[sorted.length - 1]!)}`;
          neutralLines.push({ at: sorted[0] ?? "", line: { adds: when !== "", text: `${notCopiedCount(unknownCount)} not copied${when}.` } });
        }
        if (beingTried > 0) triedNow.push(beingTried);
        for (const [group, promise] of [[staleGroups.quiet, ""], [staleGroups.retried, " DataConnect still tries now and then."]] as const) {
          if (group.length === 0) continue;
          const since = [...group].sort()[0]!;
          const count = countWords(group.length, { one: `${noun(1)} has`, other: `${noun(2)} have` }, DEFAULT_LANGUAGE);
          staleLines.push({ adds: true, text: `${count} not copied since ${date(since)}.${promise}` });
        }
      }
    }
    const all = [...lines, ...neutralLines.map(({ line }) => line), ...(triedNow.length > 0 ? [{ adds: true, text: "" }] : []), ...staleLines];
    // On the main line already, and nothing here but the same count again: say nothing twice.
    if (said.has(entry.stream) && all.length === 1 && !all[0]!.adds) continue;
    permanent.push(...lines.map(({ text }) => text));
    for (const { at, line } of neutralLines) neutral.push({ at, text: line.text });
    if (triedNow.length > 0) tried.push({ count: triedNow[0]!, noun });
    stale.push(...staleLines.map(({ text }) => text));
  }
  const oneItemBeingTried = tried.length === 1 && tried[0]?.count === 1;
  const beingTried = tried.length > 0
    ? [`${joinList(tried.map(({ count, noun }) => `${n(count)} ${noun(count)}`), DEFAULT_LANGUAGE)} ${oneItemBeingTried ? "is" : "are"} still being tried.`]
    : [];
  return [...permanent, ...neutral.sort((a, b) => a.at.localeCompare(b.at)).map(({ text }) => text), ...beingTried, ...stale];
}
