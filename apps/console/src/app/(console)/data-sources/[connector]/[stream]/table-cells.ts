// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type DeclaredFieldTypes, formatRecordFieldValue, formatStructuredCell, parseTimestampValue } from "@pdpp/display";
import { type StreamRecord, stringifyCell } from "../../../lib/rs-client.ts";

/**
 * One record's value for one selected table column, formatted once. The
 * narrow card and the wide table both read it; each still makes its own
 * display decisions (the card skips empty text and truncates, the table
 * keeps its record link even for an empty cell).
 */
export interface PreparedTableCell {
  column: string;
  /** An ISO-like timestamp string to show with the timestamp component, or null. */
  dateValue: string | null;
  /** Fuller text for a structured (array/object) value, shown as a hover title. */
  detail: string | undefined;
  /** The formatted cell text; "" for an absent value. */
  text: string;
}

interface TableCellContext {
  declaredFieldTypes: DeclaredFieldTypes;
  fieldSchemaTypes: Readonly<Record<string, string>>;
  language: string;
}

function isDateValue(value: unknown): value is string {
  return typeof value === "string" && parseTimestampValue(value) !== null;
}

/**
 * Declared-type formatting first (currency minor units read as money), then a
 * readable array/object rendering (a `cc` array of `{name,email}` reads as
 * names), then plain stringification, which gives "" for absent values.
 */
export function prepareTableCells(
  record: StreamRecord,
  columns: readonly string[],
  { declaredFieldTypes, fieldSchemaTypes, language }: TableCellContext
): PreparedTableCell[] {
  return columns.map((column) => {
    const raw = record.data?.[column];
    const formatted = formatRecordFieldValue(raw, column, declaredFieldTypes[column], fieldSchemaTypes[column], record.data, language);
    if (formatted) {
      return { column, dateValue: isDateValue(raw) ? raw : null, detail: undefined, text: formatted.text };
    }
    const structured = formatStructuredCell(raw);
    return {
      column,
      dateValue: isDateValue(raw) ? raw : null,
      detail: structured?.detail,
      text: structured ? structured.text : stringifyCell(raw),
    };
  });
}
