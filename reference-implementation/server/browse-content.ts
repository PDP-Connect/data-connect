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
  const fields = declaredRecordContentFields(stream);
  if (fields.length === 0) return;
  where.push(`EXISTS (SELECT 1 FROM json_each(record_json) AS content
    WHERE content.key IN (SELECT value FROM json_each(?)) AND content.type <> 'null'
      AND (content.type <> 'text' OR trim(content.atom, ?) <> ''))`);
  binds.push(JSON.stringify(fields), RECORD_TEXT_SPACE);
}

export function appendPostgresBrowsePredicate(where: string[], binds: unknown[], stream: unknown): void {
  const fields = declaredRecordContentFields(stream);
  if (fields.length === 0) return;
  binds.push(fields, RECORD_TEXT_SPACE);
  where.push(`EXISTS (SELECT 1 FROM jsonb_each(record_json) AS content(key, value)
    WHERE content.key = ANY($${binds.length - 1}::text[]) AND content.value <> 'null'::jsonb
      AND (jsonb_typeof(content.value) <> 'string' OR btrim(content.value #>> '{}', $${binds.length}::text) <> ''))`);
}
