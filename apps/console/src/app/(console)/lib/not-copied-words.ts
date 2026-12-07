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

export type Words = { readonly brands?: readonly string[]; readonly connectorKey?: string; readonly streams?: readonly StreamManifestEntry[]; readonly serviceName?: string };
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

/** Every name: the service's own name plus every connector's brand name (`words.brands`). */
function namePhrases(words: Words): readonly string[] {
  return [...(words.serviceName ? [words.serviceName] : []), ...(words.brands ?? [])].filter(name => name.trim().length > 0);
}

/** True when the label ends with one of `phrases` whole, at two words or more, with at least one word before the phrase once "Your" or "The" is dropped ("... for Whole Foods"). A label that is nothing but the article plus the name itself ("Your Google contacts") does not qualify: its end is the plural to singularize. */
function endsInNamePhrase(label: string, phrases: readonly string[]): boolean {
  const words = label.toLowerCase().replace(/^(?:your|the)\s+/u, "").split(/\s+/u);
  return phrases.some((phrase) => {
    const name = phrase.toLowerCase().split(/\s+/u);
    return name.length > 1 && name.length < words.length && name.every((word, index) => words[words.length - name.length + index] === word);
  });
}

/**
 * The declared singular of one stream's label: the manifest's own `singular_label`, else the display
 * helper's singular of the label. A label that ends in a whole brand or service name ("... for Whole
 * Foods") is not a plural at its end, so its end is never adjusted.
 */
function declaredSingular(entry: StreamManifestEntry, names: readonly string[]): string | null {
  const authored = entry.singular_label?.trim();
  if (authored) return authored;
  const label = entry.display?.label?.trim();
  if (!label) return null;
  if (endsInNamePhrase(label, names)) return label;
  return streamSingularLabel(entry) ?? null;
}

/**
 * The kind as a noun after a number. One item: the stream's declared singular label, else the display helper's
 * singular of its label, with "Your" or "The" dropped and the first word lowered (the service's own name, a
 * whole brand name at the start (`words.brands`), a brand word that is a proper noun on its own, and an
 * all-caps acronym keep their case).
 * Several: the plural label the same way.
 */
export function countNoun(name: string, count: number, words: Words): string {
  const service = words.serviceName ? { displayName: words.serviceName } : undefined;
  const entry = words.streams?.find(stream => stream.name === name);
  if (count === 1 && entry) {
    const singular = midSentenceKind(declaredSingular(entry, namePhrases(words)) ?? null, service, words.brands);
    if (singular) {
      // The shipped Whole Foods profile describes the Amazon account used for Whole Foods orders.
      // Qualify only its default singleton label; a manifest-authored singular still wins.
      return words.connectorKey === "wholefoods" && name === "profile" && !entry.singular_label?.trim()
        && entry.display?.label?.trim() === "Your Amazon account"
        ? `${singular} for Whole Foods`
        : singular;
    }
  }
  const plural = midSentenceKind(sourceRecordLabel(name, words.streams), service, words.brands) ?? name;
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
  words: Words & { readonly now: Date; readonly zone: PersonZone; readonly said?: ReadonlySet<string> }
): string[] {
  const service = words.serviceName ?? "The service";
  const said = words.said ?? new Set(mainLineKinds(source).share.map(item => item.stream));
  const entries = [...(source.collection_report ?? [])].sort((a, b) => a.stream.localeCompare(b.stream));
  const permanent: string[] = [];
  const neutral: { at: string; text: string }[] = [];
  const tried: { count: number; noun: (count: number) => string }[] = [];
  const stale: string[] = [];
  const thisYear = personDay(words.now.getTime(), words.zone).slice(0, 4);
  const date = (at: string) => personDate(at, words.zone, personDay(at, words.zone).slice(0, 4) !== thisYear);
  const now = words.now.getTime();
  const recent = (at: string | null | undefined) => isTime(at) && now - Date.parse(at) <= STALE_DAYS * DAY_MS;
  for (const entry of entries) {
    const noun = (count: number) => countNoun(entry.stream, count, words);
    const lines: Said[] = [];
    const lost = missingItems(entry).permanent;
    const waiting = entry.pending_detail_gaps ?? 0;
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
    if (waiting > 0 && entry.pending_detail_gaps_is_floor !== true) {
      const rows = entry.waiting_items ?? [];
      if (rows.length < waiting) {
        // The rows read do not cover every waiting item, so they cannot say how many were tried or on which days.
        neutralLines.push({ at: "", line: { adds: false, text: `${n(waiting)} ${noun(waiting)} ${waiting === 1 ? "was" : "were"} not copied.` } });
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
          neutralLines.push({ at: sorted[0] ?? "", line: { adds: when !== "", text: `${n(unknownCount)} ${noun(unknownCount)} ${unknownCount === 1 ? "was" : "were"} not copied${when}.` } });
        }
        if (beingTried > 0) triedNow.push(beingTried);
        for (const [group, promise] of [[staleGroups.quiet, ""], [staleGroups.retried, " DataConnect still tries now and then."]] as const) {
          if (group.length === 0) continue;
          const since = [...group].sort()[0]!;
          staleLines.push({ adds: true, text: `${n(group.length)} ${noun(group.length)} ${group.length === 1 ? "has" : "have"} not copied since ${date(since)}.${promise}` });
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
  const beingTried = tried.length > 0
    ? [`${joinHuman(tried.map(({ count, noun }) => `${n(count)} ${noun(count)}`))} ${tried.reduce((sum, { count }) => sum + count, 0) === 1 ? "is" : "are"} still being tried.`]
    : [];
  return [...permanent, ...neutral.sort((a, b) => a.at.localeCompare(b.at)).map(({ text }) => text), ...beingTried, ...stale];
}
