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

/**
 * The types a closed chooser row names, as a list of labels separated by " · " (not a sentence):
 * up to four, then "1 more" / "N more".
 * An opened row shows the count alone, because the types are listed beneath it, so
 * callers draw this only while the row is closed.
 */
export function approvalTypePreview(labels: readonly string[], language = "en-US"): string {
  const named = labels.map(label => label.trim()).filter(Boolean);
  if (named.length <= 4) return named.join(" · ");
  return [...named.slice(0, 4), `${formatCount(named.length - 4, language)} more`].join(" · ");
}

export interface DataSourceIcon {
  readonly svg: string;
  readonly kind?: string | null | undefined;
  readonly color?: string | null | undefined;
  readonly backgroundColor?: string | null | undefined;
}

/**
 * The one data-source icon both approval pages draw: the source's own declared
 * glyph, however the caller received it (a manifest icon object on the console,
 * a bare svg string on the server-drawn pages). Null means the source declared
 * no icon and the caller draws its letter tile.
 */
export function dataSourceIcon(input: {
  readonly icon?: { readonly svg?: string | null | undefined; readonly kind?: string | null | undefined; readonly color?: string | null | undefined; readonly backgroundColor?: string | null | undefined } | null | undefined;
  readonly iconSvg?: string | null | undefined;
}): DataSourceIcon | null {
  const svg = (typeof input.icon?.svg === "string" && input.icon.svg.trim() ? input.icon.svg : null)
    ?? (typeof input.iconSvg === "string" && input.iconSvg.trim() ? input.iconSvg : null);
  if (!svg) return null;
  return { svg, kind: input.icon?.kind, color: input.icon?.color, backgroundColor: input.icon?.backgroundColor };
}

export function approvalSourceSearchFrom(reviewing: boolean): number {
  return reviewing ? APPROVAL_REVIEW_SOURCE_SEARCH_FROM : APPROVAL_SOURCE_SEARCH_FROM;
}
