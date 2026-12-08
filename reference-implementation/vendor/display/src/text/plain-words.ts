// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function formatCount(count: number, language: string): string {
  return new Intl.NumberFormat(language).format(count);
}

export function countWords(count: number, forms: { readonly one: string; readonly other: string }, language: string): string {
  // A negative count is plural, as in "-1 records": the copies this replaces tested `count === 1`.
  const form = count >= 0 && new Intl.PluralRules(language).select(count) === "one" ? forms.one : forms.other;
  return `${formatCount(count, language)} ${form}`;
}

export function joinList(items: readonly string[], language: string): string {
  return new Intl.ListFormat(language, { type: "conjunction" }).format(items.filter(item => item.trim() !== ""));
}
