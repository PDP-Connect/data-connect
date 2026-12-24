// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One language choice for every page and record that shows a declaration's display text (Core Section 6, Display
 * language), so the page, the review and the retained evidence never disagree about which version was shown.
 *
 * A display value is a plain string or a language map keyed by BCP 47 tag. The priority list is the parseable
 * `ui_locales` tags of the request, in order; this server has no language setting of its own, and a browser's
 * Accept-Language is not one, so nothing else joins the list. RFC 4647 section 3.4 Lookup picks the version, and
 * `display.default_language` decides when nothing matches.
 */

export type DisplayValue = string | Readonly<Record<string, string>>;

export interface ShownDisplayText {
  /** The map key the text came from, `default_language` for a plain string, or null when the declaration states none. */
  readonly languageTag: string | null;
  /** The exact text shown to the owner. */
  readonly text: string;
}

const LANGUAGE_TAG = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;

export function isValidLanguageTag(tag: unknown): tag is string {
  return typeof tag === "string" && LANGUAGE_TAG.test(tag);
}

/** An app supplies the list and every display text is looked up in it, so a request may not make it arbitrarily long. */
const MAX_UI_LOCALES = 20;
const MAX_REQUESTED_TAG_LENGTH = 64;

/** Parse an OAuth `ui_locales` value: space-separated tags, invalid ones dropped, order kept, the first 20 used. */
export function parseUiLocales(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of value.split(/\s+/)) {
    if (tags.length === MAX_UI_LOCALES) break;
    if (tag.length > MAX_REQUESTED_TAG_LENGTH || !isValidLanguageTag(tag)) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/** `display.default_language` of a declaration, or undefined when it states none. */
export function displayDefaultLanguage(declaration: unknown): string | undefined {
  const display = (declaration as { display?: { default_language?: unknown } } | null | undefined)?.display;
  return isValidLanguageTag(display?.default_language) ? display.default_language : undefined;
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
 * The version of a display value to show. Returns null when the value is neither a string nor a language map with an
 * entry for a wanted or the default language, so callers keep their own fallback (for example a humanized name).
 */
export function lookupDisplayText(
  value: unknown,
  languages: readonly string[],
  defaultLanguage?: string
): ShownDisplayText | null {
  if (typeof value === "string") {
    return { languageTag: defaultLanguage ?? null, text: value };
  }
  if (!isLanguageMap(value)) {
    return null;
  }
  const byLowerTag = new Map(Object.entries(value).map(([languageTag, text]) => [languageTag.toLowerCase(), { languageTag, text }]));
  for (const language of languages) {
    let candidate = language.toLowerCase();
    while (candidate) {
      const hit = byLowerTag.get(candidate);
      if (hit) {
        return hit;
      }
      // RFC 4647 section 3.4: a single-letter subtag left at the end goes with the one after it.
      candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf("-"))).replace(/(?:^|-)[a-z0-9]$/, "");
    }
  }
  // The contract requires a version in `default_language`. A map that never passed it is not guessed at.
  return byLowerTag.get(defaultLanguage?.toLowerCase() ?? "") ?? null;
}

/** A stream's `display` as declared: each value a string or a language map. */
export interface DeclaredStreamDisplay {
  readonly detail?: unknown;
  readonly fields?: Readonly<Record<string, { readonly label?: unknown; readonly meaning?: unknown }>>;
  readonly label?: unknown;
}

/** The same `display` with one language version chosen for every value. */
export interface ShownStreamDisplay {
  detail?: string;
  fields?: Record<string, { label?: string; meaning?: string }>;
  label?: string;
}

export function displayInLanguage(
  display: DeclaredStreamDisplay | null | undefined,
  languages: readonly string[],
  defaultLanguage?: string
): ShownStreamDisplay | undefined {
  if (!display) {
    return;
  }
  const only = <Key extends string>(key: Key, value: unknown): { [K in Key]?: string } => {
    const text = lookupDisplayText(value, languages, defaultLanguage)?.text;
    return (text === undefined ? {} : { [key]: text }) as { [K in Key]?: string };
  };
  return {
    ...only("label", display.label),
    ...only("detail", display.detail),
    ...(display.fields
      ? {
          fields: Object.fromEntries(
            Object.entries(display.fields).map(([name, field]) => [
              name,
              { ...only("label", field?.label), ...only("meaning", field?.meaning) },
            ])
          ),
        }
      : {}),
  };
}
