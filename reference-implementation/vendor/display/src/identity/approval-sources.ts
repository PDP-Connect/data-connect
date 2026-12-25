// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countOfWords, countWords, formatCount } from "../text/plain-words.ts";

/**
 * How the two approval pages (the one the server draws and the one the console
 * draws) order, group and count the data sources they offer. Both call this one
 * module, so a change here moves both pages together.
 *
 * It decides how the same offered choices are presented. It never decides which
 * choices are offered: the caller passes in the eligible rows.
 */

/** A search box appears once more sources than this are offered. */
export const APPROVAL_SOURCE_SEARCH_FROM = 8;
/** An approval already decided shows a longer list before it needs a search box. */
export const APPROVAL_REVIEW_SOURCE_SEARCH_FROM = 12;

/**
 * A type of data whose copied-record count was read and is zero. It stays selectable and counts in "N of M types".
 * A count that was not read gets no note: it is not a zero.
 */
export const approvalNothingCopied = "Nothing copied yet";

export const approvalSourceWords = {
  find: "Find a data source",
  empty: "You have no data sources yet, so there is nothing to allow. Add one, then come back to this page.",
  /** A search that leaves nothing: the person's words go between the two halves. */
  noMatch: { after: "”. Clear the search to see everything.", before: "No data sources match “" },
} as const;

/** "Library 2" sorts before "Library 10". */
export function compareApprovalNames(a: string, b: string): number {
  return a.localeCompare(b, "en-US", { numeric: true });
}

/** Rows can share a connector without sharing a display name, for example an unnamed removed source. */
export function approvalServiceGroupKey(connectorId: string, serviceName: string): string {
  return JSON.stringify([connectorId, serviceName]);
}

/** Service name first, then the person's name for the account. */
export function compareApprovalSources(
  a: { readonly serviceName: string; readonly accountName?: string | null },
  b: { readonly serviceName: string; readonly accountName?: string | null },
): number {
  return compareApprovalNames(a.serviceName, b.serviceName) || compareApprovalNames(a.accountName ?? "", b.accountName ?? "");
}

/** Groups keep the order of their first member; members keep the order they came in. */
export function groupApprovalSources<T>(sources: readonly T[], serviceKey: (source: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const source of sources) {
    const key = serviceKey(source);
    const group = groups.get(key);
    if (group) {
      group.push(source);
    } else {
      groups.set(key, [source]);
    }
  }
  return [...groups.values()];
}

/** The words of "2 of 5 types of data". The server-drawn page reads these too, so both pages say the same thing. */
export const approvalTypeCountWords = { forms: { one: "type", other: "types" }, tail: " of data" } as const;

/** "2 of 5 types of data": ticked of offered, for one data source. */
export function approvalTypeCount(selected: number, offered: number, language = "en-US"): string {
  return countOfWords(selected, offered, approvalTypeCountWords.forms, language, approvalTypeCountWords.tail);
}

/** "3 data sources": how many one service or one request offers. */
export function approvalSourceCount(count: number, language = "en-US"): string {
  return countWords(count, { one: "data source", other: "data sources" }, language);
}

/** The words of "2 of 34 data sources match". */
export const approvalSourceMatchWords = { forms: { one: "data source matches", other: "data sources match" }, tail: "" } as const;

/** "2 of 34 data sources match": what a search leaves showing. */
export function approvalSourceMatches(shown: number, offered: number, language = "en-US"): string {
  return countOfWords(shown, offered, approvalSourceMatchWords.forms, language, approvalSourceMatchWords.tail);
}

/** Say “more” only when the search still shows a ticked source. Used in the hosted picker script too. */
export function approvalHiddenTickedSummary(hiddenCount: number, shownCount: number): string {
  if (hiddenCount === 0) return "";
  const more = shownCount > 0 ? " more" : "";
  return `${hiddenCount}${more} ticked, not shown.`;
}

/**
 * The types a closed chooser row names, as a list of labels separated by " · " (not a sentence):
 * up to four, then "1 more" / "N more".
 * An opened row shows the count alone, because the types are listed beneath it, so
 * callers draw this only while the row is closed.
 */
export function approvalTypePreviewParts(labels: readonly string[], language = "en-US"): string[] {
  const named = labels.map(label => label.trim()).filter(Boolean);
  const preview = named.length <= 4 ? named : [...named.slice(0, 4), `${formatCount(named.length - 4, language)}\u00a0more`];
  return preview.map((label, index) => index < preview.length - 1 ? `${label}\u00a0·` : label);
}

export function approvalTypePreview(labels: readonly string[], language = "en-US"): string {
  return approvalTypePreviewParts(labels, language).join(" ");
}

/**
 * The account each row shows. Two accounts of one service always read differently: an account that states no name of
 * its own reads "Account", and labels that would still match are numbered. A service with one account keeps its label
 * as it is, which may be none.
 */
export function approvalRowAccounts(rows: readonly { readonly key: string; readonly service: string; readonly account: string }[]): Map<string, string> {
  const result = new Map(rows.map(row => [row.key, row.account.trim()]));
  for (const group of groupApprovalSources(rows, row => row.service)) {
    if (group.length < 2) continue;
    const labels = group.map(row => result.get(row.key) || "Account");
    const taken = new Set(labels);
    group.forEach((row, index) => {
      const label = labels[index]!;
      if (labels.indexOf(label) === labels.lastIndexOf(label)) {
        result.set(row.key, label);
        return;
      }
      let number = 1;
      let numbered: string;
      do numbered = label === "Account" ? `Account ${number++}` : `${label} · Account ${number++}`;
      while (taken.has(numbered));
      taken.add(numbered);
      result.set(row.key, numbered);
    });
  }
  return result;
}

/** A chooser row uses its account label within a service group, where there is one. */
export function approvalAccountRowName(serviceName: string, grouped: boolean, accountLabel?: string | null): string {
  return grouped ? accountLabel?.trim() || "Account" : serviceName;
}

export function approvalSourceSearchFrom(reviewing: boolean): number {
  return reviewing ? APPROVAL_REVIEW_SOURCE_SEARCH_FROM : APPROVAL_SOURCE_SEARCH_FROM;
}

/**
 * The type names a closed source row lists. The row already says whose they are, so a leading "Your " goes, and so does
 * the source's own name where more words follow it (at the end of a label it stays: "Files shared in Slack"). Two names
 * that would then read the same are both given in full. The opened list always shows the full labels.
 */
export function approvalShortTypeNames(sourceName: string, labels: readonly string[]): string[] {
  const name = sourceName.trim().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const own = name ? new RegExp(`(?<![\\p{L}\\p{N}-])${name}\\s+(?=\\S)`, "giu") : null;
  const short = labels.map((label) => {
    const rest = label.replace(/^Your\s+(?=\S)/u, "");
    const words = (own ? rest.replace(own, "") : rest).trim();
    return words.replace(/^\p{Ll}/u, (first) => first.toUpperCase());
  });
  const read = short.map((words) => words.toLowerCase());
  return short.map((words, index) => (read.indexOf(read[index]!) === read.lastIndexOf(read[index]!) ? words : labels[index]!));
}
