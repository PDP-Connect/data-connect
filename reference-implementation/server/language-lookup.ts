// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One language resolution for every consent surface: the page, the review
 * JSON, and the retained approval evidence all resolve a declaration's
 * display value through here so they can never disagree about which text
 * was shown or in which language.
 *
 * A display value is either a plain string (shown as-is, no language tag)
 * or a language map: an object whose keys are BCP 47 language tags and
 * whose values are the text in that language. Maps are resolved with the
 * RFC 4647 section 3.4 "Lookup" algorithm over a priority list: the
 * owner's own language first, then the valid tags from the request's
 * `ui_locales` in order. Lookup truncates each priority tag one subtag at
 * a time (es-MX -> es) and matches map keys case-insensitively.
 *
 * When no priority tag matches, the fallback is the map's "und" entry if
 * it has one, otherwise its first declared entry. The returned
 * `languageTag` is the map key exactly as declared, so evidence records
 * the tag that was actually shown.
 */

import { personLanguage } from "@pdpp/display/date-words";

export type DisplayValue = string | Readonly<Record<string, string>>;

export interface ShownDisplayText {
  /** The declaration value as declared (string or language map). */
  readonly value: DisplayValue;
  /** The exact text shown to the owner. */
  readonly text: string;
  /** The declared map key the text came from, or null for a plain string. */
  readonly languageTag: string | null;
}

const LANGUAGE_TAG = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;

export function isValidLanguageTag(tag: unknown): tag is string {
  return typeof tag === "string" && LANGUAGE_TAG.test(tag);
}

/** Parse an OAuth `ui_locales` value: space-separated tags, invalid ones dropped, order kept. */
export function parseUiLocales(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of value.split(/\s+/)) {
    if (!isValidLanguageTag(tag)) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/** The owner's language setting: the request's Accept-Language. No header means no setting, so `ui_locales` decides. */
export function ownerLanguageFromRequest(req: {
  readonly headers?: Readonly<Record<string, string | string[] | undefined>> | undefined;
}): string | undefined {
  const header = req.headers?.["accept-language"];
  const value = Array.isArray(header) ? header.join(",") : header;
  return value?.trim() ? personLanguage(value) : undefined;
}

/** Priority list for Lookup: the owner's own language first, then valid `ui_locales`. */
export function languagePriorityList(ownerLanguage: unknown, uiLocales: unknown): string[] {
  const list = parseUiLocales(uiLocales);
  if (isValidLanguageTag(ownerLanguage)) {
    const owner = ownerLanguage.toLowerCase();
    return [ownerLanguage, ...list.filter((tag) => tag.toLowerCase() !== owner)];
  }
  return list;
}

function isLanguageMap(value: unknown): value is Readonly<Record<string, string>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

/**
 * Resolve a display value against a language priority list (see
 * `languagePriorityList`). Returns null when the value is neither a string
 * nor a language map with at least one entry, so callers keep their
 * existing fallback (e.g. a humanized name).
 */
export function lookupDisplayText(value: unknown, languages: readonly string[]): ShownDisplayText | null {
  if (typeof value === "string") return { value, text: value, languageTag: null };
  if (!isLanguageMap(value)) return null;
  const entries = Object.entries(value).filter(([tag]) => isValidLanguageTag(tag));
  const byLowerTag = new Map(entries.map(([tag, text]) => [tag.toLowerCase(), { tag, text }]));
  for (const language of languages) {
    if (!isValidLanguageTag(language)) continue;
    let candidate = language.toLowerCase();
    for (;;) {
      const hit = byLowerTag.get(candidate);
      if (hit) return { value, text: hit.text, languageTag: hit.tag };
      const cut = candidate.lastIndexOf("-");
      if (cut < 0) break;
      // RFC 4647 section 3.4: a single-letter subtag left at the end goes with the one after it.
      candidate = candidate.slice(0, cut).replace(/-[a-z0-9]$/, "");
    }
  }
  const fallback = byLowerTag.get("und") ?? byLowerTag.values().next().value;
  return fallback ? { value, text: fallback.text, languageTag: fallback.tag } : null;
}
