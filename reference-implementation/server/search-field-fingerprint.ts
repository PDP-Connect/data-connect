// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Index membership (not a protocol field-set fingerprint). Bump when the content value policy changes.
 * `contentFields` is declaredRecordContentFields(stream, manifest streams): empty when the stream has no
 * declaration or has readable children, so a rule change that empties a stream's list changes the fingerprint.
 */
export function fingerprintIndexedSearchFields(declaredFields: readonly string[], contentFields: readonly string[]): string {
  const content = [...contentFields].sort();
  const search = fingerprintSearchFields(declaredFields);
  return content.length ? JSON.stringify(["index-nonempty-content-v1", search, content]) : search;
}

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
