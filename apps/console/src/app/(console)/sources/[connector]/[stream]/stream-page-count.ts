// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount } from "@pdpp/display/plain-words";

/**
 * The count line over a records table. One page that holds everything reads "2 records";
 * a page number only appears when there is more than one page to tell apart.
 */
export function formatStreamPageCount(input: {
  filtered: boolean;
  hasMore: boolean;
  matchingCount: number | null;
  pageNumber: number;
  shown: number;
  totalHeld: number | null;
}, language = "en-US"): string | null {
  const onlyPage = input.pageNumber === 1 && !input.hasMore;
  if (onlyPage && !input.filtered) return null;
  if (onlyPage) {
    return countWords(input.shown, { one: "matching record", other: "matching records" }, language);
  }
  const pagePrefix = `Page ${formatCount(input.pageNumber, language)} · ${formatCount(input.shown, language)}`;
  if (input.filtered) {
    if (input.matchingCount !== null) {
      const matchingPrefix = `${pagePrefix} of ${countWords(input.matchingCount, { one: "matching record", other: "matching records" }, language)}`;
      return input.totalHeld === null
        ? matchingPrefix
        : `${matchingPrefix} · ${formatCount(input.totalHeld, language)} total held`;
    }
    const filteredPrefix = `${pagePrefix} for current filters`;
    return input.totalHeld === null
      ? `${filteredPrefix}${input.hasMore ? " · more available" : ""}`
      : `${filteredPrefix} · ${formatCount(input.totalHeld, language)} total held`;
  }
  return input.totalHeld === null
    ? `${pagePrefix}${input.hasMore ? " · more available" : ""}`
    : `${pagePrefix} of ${formatCount(input.totalHeld, language)}`;
}
