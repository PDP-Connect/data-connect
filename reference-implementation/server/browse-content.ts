// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  declaredRecordContentFields,
  hasRecordContentValue,
  RECORD_TEXT_SPACE,
} from "../vendor/display/src/record/contentless-record.ts";

export { declaredRecordContentFields, RECORD_TEXT_SPACE };

/** A cached field list lets each page/record use the same display predicate without re-walking its schema. */
export function isIndexableRecordContent(fields: readonly string[], record: unknown): boolean {
  if (!fields.length) return true;
  if (record === null || typeof record !== "object" || Array.isArray(record)) return false;
  const values = record as Record<string, unknown>;
  return fields.some((field) => Object.hasOwn(values, field) && hasRecordContentValue(values[field]));
}

export const BROWSE_TEXT_HEADER = "x-dc-browse-text";
export const BROWSE_TEXT_INTERNAL = Symbol("console browse text");

/**
 * The console's bounded read of a record's children: only records whose key is the parent's key or starts
 * with it plus ':'. Internal like BROWSE_TEXT_INTERNAL (owner token of the console only), not a public query
 * parameter, so the read contract's vocabulary is unchanged. The key is URL-encoded in the header.
 *
 * Limit: a child whose key does not begin with its parent's key is not found by this read. The foreign key
 * (an ordinary `filter[...]` on the same request) stays as a residual check, so a key coincidence never counts.
 */
export const KEY_PREFIX_HEADER = "x-dc-key-prefix";
export const KEY_PREFIX_INTERNAL = Symbol("console record key prefix");

export function keyPrefixFromHeader(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded === "" ? null : decoded;
  } catch {
    return null;
  }
}

export function requestedKeyPrefix(params: object): string | null {
  const value = Object.getOwnPropertyDescriptor(params, KEY_PREFIX_INTERNAL)?.value;
  return typeof value === "string" && value !== "" ? value : null;
}

/** record_key = k OR k:… (range [k':', k';') on the lookup index); values are bound, never interpolated. */
export function appendSqliteKeyRange(where: string[], binds: Pick<unknown[], "push">, key: string): void {
  where.push("(record_key = ? OR (record_key >= ? AND record_key < ?))");
  binds.push(key, `${key}:`, `${key};`);
}

/**
 * As the SQLite range, compared bytewise: in a locale collation (en_US) punctuation is ignored at first, so
 * 'm1:a1' sorts outside ['m1:', 'm1;') and a plain range would silently miss children. The default-collation
 * lookup index still serves connector_instance_id and stream; the bytewise bounds then filter its rows.
 */
export function appendPostgresKeyRange(where: string[], binds: unknown[], key: string): void {
  binds.push(key, `${key}:`, `${key};`);
  const [exact, lower, upper] = [binds.length - 2, binds.length - 1, binds.length];
  where.push(`(record_key COLLATE "C" = $${exact} OR (record_key COLLATE "C" >= $${lower} AND record_key COLLATE "C" < $${upper}))`);
}

export function browseTextRequested(params: object): boolean {
  return Object.getOwnPropertyDescriptor(params, BROWSE_TEXT_INTERNAL)?.value === true;
}

/** Bind declaration data as data, never as SQL syntax or interpolated JSON paths. */
export function appendSqliteBrowsePredicate(where: string[], binds: Pick<string[], "push">, stream: unknown, streams: readonly unknown[]): void {
  appendSqliteBrowseFields(where, binds, declaredRecordContentFields(stream, streams));
}

export function appendSqliteBrowseFields(where: string[], binds: Pick<string[], "push">, fields: readonly string[]): void {
  if (fields.length === 0) return;
  where.push(sqliteDeclaredContentSql("bound"));
  binds.push(JSON.stringify(fields), RECORD_TEXT_SPACE);
}

export function appendPostgresBrowsePredicate(where: string[], binds: unknown[], stream: unknown, streams: readonly unknown[]): void {
  appendPostgresBrowseFields(where, binds, declaredRecordContentFields(stream, streams));
}

export function appendPostgresBrowseFields(where: string[], binds: unknown[], fields: readonly string[]): void {
  if (fields.length === 0) return;
  binds.push(fields, RECORD_TEXT_SPACE);
  where.push(postgresDeclaredContentSql("bound", binds.length - 1, binds.length));
}

// Column references are fixed, not derived from a connector or request.
export function sqliteDeclaredContentSql(source: "bound" | "declarations"): string {
  const fields = source === "bound" ? "?" : "declarations.content_fields";
  return `EXISTS (SELECT 1 FROM json_each(record_json) AS content
    WHERE content.key IN (SELECT value FROM json_each(${fields}))
      AND CASE content.type
        WHEN 'null' THEN 0 WHEN 'false' THEN 0
        WHEN 'text' THEN trim(content.atom, ?) <> ''
        WHEN 'array' THEN json_array_length(content.value) > 0
        WHEN 'object' THEN EXISTS (SELECT 1 FROM json_each(content.value))
        ELSE 1 END)`;
}

export function postgresDeclaredContentSql(source: "bound" | "declarations", fieldsParam: number, spaceParam: number): string {
  const membership = source === "bound"
    ? `content.k = ANY($${fieldsParam}::text[])`
    : "content.k IN (SELECT jsonb_array_elements_text(declarations.content_fields))";
  return `EXISTS (SELECT 1 FROM jsonb_each(record_json) AS content(k, value)
    WHERE ${membership} AND CASE jsonb_typeof(content.value)
      WHEN 'null' THEN FALSE
      WHEN 'boolean' THEN content.value = 'true'::jsonb
      WHEN 'string' THEN btrim(content.value #>> '{}', $${spaceParam}::text) <> ''
      WHEN 'array' THEN content.value <> '[]'::jsonb
      WHEN 'object' THEN content.value <> '{}'::jsonb
      ELSE TRUE END)`;
}
