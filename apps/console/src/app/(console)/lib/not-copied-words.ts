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

function missingItems(entry: RefCollectionReportEntry): { waiting: number; permanent: number } {
  return { waiting: entry.pending_detail_gaps ?? 0, permanent: entry.permanent_items ?? entry.set_aside_items ?? 0 };
}

/** 1,243 -> "About 1,200"; a figure under 100 is exact. */
function roughly(count: number): string {
  if (count < 100) return count.toLocaleString("en-US");
  const digits = 10 ** (Math.floor(Math.log10(count)) - 1);
  const rounded = Math.round(count / digits) * digits;
  return `${rounded === count ? "" : "About "}${rounded.toLocaleString("en-US")}`;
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
  /** Kinds with none of their records copied. */
  readonly whole: readonly string[];
  /** Kinds with more than 1 in 100 missing: the kind, the missing count and the kind's own count. */
  readonly share: readonly { readonly stream: string; readonly missing: number; readonly total: number }[];
}

/** The kinds whose gap is big enough for the main line (the design rule: none of it, or more than 1 in 100). */
export function mainLineKinds(source: RefConnectorSummary): MainKinds {
  const whole: string[] = [];
  const share: { stream: string; missing: number; total: number }[] = [];
  for (const entry of source.collection_report ?? []) {
    if (!GAP_CONDITIONS.includes(entry.coverage_condition)) continue;
    const { count } = sourceKindLine(source, entry.stream);
    if ((count ?? 0) === 0) { whole.push(entry.stream); continue; }
    const { waiting, permanent } = missingItems(entry);
    const missing = Math.min(waiting + permanent, count ?? 0);
    if (count !== null && missing / count > REAL_SHARE) share.push({ stream: entry.stream, missing, total: count });
  }
  return { whole: [...new Set(whole)], share };
}

export function allGapKinds(source: RefConnectorSummary): string[] {
  return [...new Set((source.collection_report ?? []).filter(entry => GAP_CONDITIONS.includes(entry.coverage_condition)).map(entry => entry.stream))];
}

/** "About 1,200 of your 11,400 attachments are not copied yet." */
export function shareSentence({ stream, missing, total }: MainKinds["share"][number], words: Words): string {
  const label = sourceRecordLabel(stream, words.streams);
  return `${roughly(missing)} of ${/^your\s/i.test(label) ? "your " : "the "}${total.toLocaleString("en-US")} ${countNoun(stream, 2, words)} ${missing === 1 ? "is" : "are"} not copied yet.`;
}

/** Why an item could not be copied, only for a reason code whose meaning the gap store documents; anything else says nothing. */
function permanentReasonWords(reason: string | undefined, service: string, count: number): string | null {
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
 * Permanent first, then waiting with no try (oldest first), then still being tried, then tried for over 30 days.
 */
export function gapDetailSentences(source: RefConnectorSummary, words: Words & { readonly now: Date; readonly zone: PersonZone }): string[] {
  const service = words.serviceName ?? "The service";
  const entries = [...(source.collection_report ?? [])].sort((a, b) => a.stream.localeCompare(b.stream));
  const permanent: string[] = [];
  const untried: { at: string; text: string }[] = [];
  const tried: { count: number; noun: (count: number) => string }[] = [];
  const stale: string[] = [];
  // The source page's own date helper and year rule (see sourceDateLabel in sources/[connector]/source-dates.ts).
  const date = (at: string) => personDate(at, words.zone, personDay(at, words.zone).slice(0, 4) !== personDay(words.now.getTime(), words.zone).slice(0, 4));
  for (const entry of entries) {
    const { permanent: lost } = missingItems(entry);
    if (lost > 0) {
      const reason = permanentReasonWords(entry.permanent_reason, service, lost);
      permanent.push(`${lost.toLocaleString("en-US")} ${countNoun(entry.stream, lost, words)} could not be copied.${reason ? ` ${reason}` : ""}`);
    }
    let staleCount = 0;
    let staleSince: string | null = null;
    let triedCount = 0;
    for (const group of entry.waiting_items ?? []) {
      if (!group.tried) {
        untried.push({ at: group.first_failed_at, text: `${group.count.toLocaleString("en-US")} ${countNoun(entry.stream, group.count, words)} ${group.count === 1 ? "was" : "were"} not copied on ${date(group.first_failed_at)}.` });
      } else if (words.now.getTime() - Date.parse(group.first_failed_at) > STALE_DAYS * DAY_MS) {
        staleCount += group.count;
        if (staleSince === null || group.first_failed_at < staleSince) staleSince = group.first_failed_at;
      } else {
        triedCount += group.count;
      }
    }
    if (triedCount > 0) tried.push({ count: triedCount, noun: count => countNoun(entry.stream, count, words) });
    if (staleCount > 0 && staleSince) {
      stale.push(`${staleCount.toLocaleString("en-US")} ${countNoun(entry.stream, staleCount, words)} ${staleCount === 1 ? "has" : "have"} not copied since ${date(staleSince)}. DataConnect still tries now and then.`);
    }
  }
  const beingTried = tried.length > 0
    ? [`${joinHuman(tried.map(({ count, noun }) => `${count.toLocaleString("en-US")} ${noun(count)}`))} ${tried.reduce((sum, { count }) => sum + count, 0) === 1 ? "is" : "are"} still being tried.`]
    : [];
  return [...permanent, ...untried.sort((a, b) => a.at.localeCompare(b.at)).map(({ text }) => text), ...beingTried, ...stale];
}
