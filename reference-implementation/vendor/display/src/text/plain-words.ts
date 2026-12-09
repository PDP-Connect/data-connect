// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Keep the runtime's existing number format when a caller has no reader locale. */
export const COUNT_LANGUAGE = new Intl.NumberFormat().resolvedOptions().locale;

export function formatCount(count: number, language: string): string {
  return new Intl.NumberFormat(language).format(count);
}

interface CountForms {
  readonly one: string;
  readonly other: string;
}

/** Select a form without displaying a number. The words default to English. */
export function countForm(count: number, forms: CountForms, formsLanguage = "en"): string {
  // Exact one preserves established English wording, even when a fraction rounds to 1.
  const singular = formsLanguage === "en"
    ? count === 1
    : count >= 0 && new Intl.PluralRules(formsLanguage).select(count) === "one";
  return singular ? forms.one : forms.other;
}

/** The displayed number uses the reader's language; the noun forms default to English. */
export function countWords(
  count: number,
  forms: CountForms,
  language: string,
  formsLanguage = "en",
): string {
  const form = countForm(count, forms, formsLanguage);
  return `${formatCount(count, language)} ${form}`;
}

/**
 * "2 of 5 types": part of a whole, the noun agreeing with the whole. The number uses the reader's language.
 *
 * Self-contained on purpose: the server-drawn approval page puts this function's source into its script, so it names nothing
 * outside itself. No inner named function: a build step that names functions would put a helper call in this source that the page does not have.
 */
export function countOfWords(
  part: number,
  whole: number,
  forms: { readonly one: string; readonly other: string },
  language: string,
  tail = "",
): string {
  const number = new Intl.NumberFormat(language);
  return `${number.format(part)} of ${number.format(whole)} ${whole === 1 ? forms.one : forms.other}${tail}`;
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

/** Like `joinList`, but without the comma before the last conjunction ("A, B and C") where the language puts one. */
export function joinListWithoutSerialComma(items: readonly string[], language: string): string {
  const parts = new Intl.ListFormat(language, { type: "conjunction" }).formatToParts(
    items.filter(item => item.trim() !== ""),
  );
  const lastSeparator = parts.findLastIndex(part => part.type === "literal");
  return parts.map((part, index) => index === lastSeparator ? part.value.replace(/^,(?=\s)/u, "") : part.value).join("");
}
