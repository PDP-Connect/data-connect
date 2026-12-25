// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { POSTGRES_WORDS_VERSION } from "./search-words.ts";

/**
 * Stable fingerprint of a declared search field set (`lexical_fields` or
 * `semantic_fields`): JSON of the sorted, unique field names. Field names are
 * plain ASCII identifiers from the schema, so the encoding is stable and
 * collision-free. The lexical and semantic indexes store it to recognize a
 * manifest change that swaps field membership without changing the count
 * (['title'] -> ['selftext']); a manifest publication uses the same value to
 * tell whether a stream's search inputs changed at all.
 */
export function fingerprintSearchFields(declaredFields: readonly string[]): string {
  return JSON.stringify(Array.from(new Set(declaredFields)).sort());
}

/**
 * The fingerprint `lexical_search_meta` stores: the declared fields and, on
 * PostgreSQL, how their text was split into words, because there the server
 * writes the words. SQLite's index splits the text itself, so nothing is added.
 */
export function lexicalIndexFingerprint(declaredFields: readonly string[]): string {
  const fields = fingerprintSearchFields(declaredFields);
  return isPostgresStorageBackend() ? `${fields} ${POSTGRES_WORDS_VERSION}` : fields;
}
