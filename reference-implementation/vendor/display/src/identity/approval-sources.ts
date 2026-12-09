// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords } from "../text/plain-words.ts";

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
  empty: "You have no data sources yet, so there is nothing to share.",
  /** A search that leaves nothing: the person's words go between the two halves. */
  noMatch: { after: "”. Clear the search to see everything.", before: "No data sources match “" },
} as const;

/** "Library 2" sorts before "Library 10". */
export function compareApprovalNames(a: string, b: string): number {
  return a.localeCompare(b, "en-US", { numeric: true });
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

/**
 * "2 of 5 types of data": ticked of offered, for one data source.
 *
 * Self-contained on purpose, like {@link approvalBarPinned}: the server-drawn page puts this function's source into
 * its script, so it names nothing outside itself.
 */
export function approvalTypeCount(selected: number, offered: number, language = "en-US"): string {
  // No inner named function: a build step that names functions would put a helper call in this source that the page does not have.
  const number = new Intl.NumberFormat(language);
  return `${number.format(selected)} of ${number.format(offered)} ${offered === 1 ? "type" : "types"} of data`;
}

/** "3 data sources": how many one service or one request offers. */
export function approvalSourceCount(count: number, language = "en-US"): string {
  return countWords(count, { one: "data source", other: "data sources" }, language);
}

/** "2 of 34 data sources match": what a search leaves showing. Self-contained for the same reason as {@link approvalTypeCount}. */
export function approvalSourceMatches(shown: number, offered: number, language = "en-US"): string {
  const number = new Intl.NumberFormat(language);
  return `${number.format(shown)} of ${number.format(offered)} data sources match`;
}

export function approvalSourceSearchFrom(reviewing: boolean): number {
  return reviewing ? APPROVAL_REVIEW_SOURCE_SEARCH_FROM : APPROVAL_SOURCE_SEARCH_FROM;
}
