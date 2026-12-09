// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Keep the runtime's existing number format when a caller has no reader locale. */
export const COUNT_LANGUAGE = new Intl.NumberFormat().resolvedOptions().locale;

export function formatCount(count: number, language: string): string {
  return new Intl.NumberFormat(language).format(count);
}

/** The displayed number uses the reader's language; the noun forms default to English. */
export function countWords(
  count: number,
  forms: { readonly one: string; readonly other: string },
  language: string,
  formsLanguage = "en",
): string {
  // Exact one preserves established English wording, even when a fraction rounds to 1.
  const singular = formsLanguage === "en"
    ? count === 1
    : count >= 0 && new Intl.PluralRules(formsLanguage).select(count) === "one";
  return `${formatCount(count, language)} ${singular ? forms.one : forms.other}`;
}

export function joinList(items: readonly string[], language: string): string {
  return new Intl.ListFormat(language, { type: "conjunction" }).format(items.filter(item => item.trim() !== ""));
}

const nameCollator = new Intl.Collator("en", { numeric: true, sensitivity: "accent" });

/**
 * The one order for a list of names a person reads: "Library 2" before "Library 10", and "alpha" beside "Alpha".
 * Names that differ only by case keep a fixed order (code units), so the result never depends on the input order.
 * Use it for visible names only. Keys, ids and digests keep their own byte order.
 */
export function compareNames(left: string, right: string): number {
  return nameCollator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}
