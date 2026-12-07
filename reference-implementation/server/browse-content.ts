// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  declaredRecordContentFields,
  RECORD_TEXT_SPACE,
} from "../vendor/display/src/record/contentless-record.ts";

export { declaredRecordContentFields };

export const BROWSE_TEXT_HEADER = "x-dc-browse-text";
export const BROWSE_TEXT_INTERNAL = Symbol("console browse text");

export function browseTextRequested(params: object): boolean {
  return Object.getOwnPropertyDescriptor(params, BROWSE_TEXT_INTERNAL)?.value === true;
}

/** Bind declaration data as data, never as SQL syntax or interpolated JSON paths. */
export function appendSqliteBrowsePredicate(where: string[], binds: Pick<string[], "push">, stream: unknown): void {
  appendSqliteBrowseFields(where, binds, declaredRecordContentFields(stream));
}

export function appendSqliteBrowseFields(where: string[], binds: Pick<string[], "push">, fields: readonly string[]): void {
  if (fields.length === 0) return;
  where.push(`EXISTS (SELECT 1 FROM json_each(record_json) AS content
    WHERE content.key IN (SELECT value FROM json_each(?))
      AND CASE content.type
        WHEN 'null' THEN 0 WHEN 'false' THEN 0
        WHEN 'text' THEN trim(content.atom, ?) <> ''
        WHEN 'array' THEN json_array_length(content.value) > 0
        WHEN 'object' THEN EXISTS (SELECT 1 FROM json_each(content.value))
        ELSE 1 END)`);
  binds.push(JSON.stringify(fields), RECORD_TEXT_SPACE);
}

export function appendPostgresBrowsePredicate(where: string[], binds: unknown[], stream: unknown): void {
  appendPostgresBrowseFields(where, binds, declaredRecordContentFields(stream));
}

export function appendPostgresBrowseFields(where: string[], binds: unknown[], fields: readonly string[]): void {
  if (fields.length === 0) return;
  binds.push(fields, RECORD_TEXT_SPACE);
  where.push(`EXISTS (SELECT 1 FROM jsonb_each(record_json) AS content(key, value)
    WHERE content.key = ANY($${binds.length - 1}::text[]) AND CASE jsonb_typeof(content.value)
      WHEN 'null' THEN FALSE
      WHEN 'boolean' THEN content.value = 'true'::jsonb
      WHEN 'string' THEN btrim(content.value #>> '{}', $${binds.length}::text) <> ''
      WHEN 'array' THEN content.value <> '[]'::jsonb
      WHEN 'object' THEN content.value <> '{}'::jsonb
      ELSE TRUE END)`);
}
