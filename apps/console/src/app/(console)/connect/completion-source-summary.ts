// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount, joinList } from "@pdpp/display/plain-words";

/** The completion row names up to three readable sources; when there are more, name the first two. */
export function completionSourceSummary(sources: readonly string[], language: string): string {
  const names = sources.filter((name) => name.trim() !== "");
  if (names.length > 3) names.splice(2, names.length - 2, `${formatCount(names.length - 2, language)} more`);
  if (names.length < 3) return joinList(names, language);

  // Keep the locale's conjunction and leave punctuation in source names alone.
  const parts = new Intl.ListFormat(language, { type: "conjunction" }).formatToParts(names);
  const lastSeparator = parts.findLastIndex((part) => part.type === "literal");
  return parts.map((part, index) => index === lastSeparator ? part.value.replace(/^,(?=\s)/u, "") : part.value).join("");
}
