// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type CompiledFilter, type Schema, nonNullSchemaTypes, parseInstantParts } from "./record-filters.ts";
import { declaredRecordEventTimeField } from "./semantic-time-coercion.ts";

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const DAY_MS = 86_400_000;

type Stream = { schema?: { properties?: Record<string, Schema> } };

export function indexedEventDayField(stream: Stream | null | undefined): string | null {
  const field = declaredRecordEventTimeField(stream);
  if (!field || !FIELD_NAME.test(field)) return null;
  const schema = stream?.schema?.properties?.[field];
  return schema && isDateSchema(schema) ? field : null;
}

function isDateSchema(schema: Schema): boolean {
  const types = nonNullSchemaTypes(schema);
  return types.size === 1 && types.has("string") && (schema.format === "date" || schema.format === "date-time");
}

function dayAt(ms: number, offset: number): string | null {
  const day = new Date(ms + offset * DAY_MS).toISOString();
  return day.length === 24 ? day.slice(0, 10) : null;
}

export interface EventDayRange {
  readonly field: string;
  readonly from: string | null;
  readonly before: string | null;
}

/**
 * A filter's instant and its written calendar day can differ by one day in either direction. Include that
 * whole day, in either direction, and let the original predicate settle offset, fractions, leap seconds,
 * operators and invalid dates. All accepted stored values begin with a four-digit day after ASCII trimming.
 */
export function recordEventDayRange(stream: Stream | null | undefined, filters: readonly CompiledFilter[]): EventDayRange | null {
  const field = indexedEventDayField(stream);
  // Keep paths that can raise a non-date SQL cast error on their original predicates.
  if (!field || filters.some((filter) => filter.kind === "range" && !isDateSchema(filter.fieldSchema))) return null;
  let from: string | null = null;
  let before: string | null = null;
  for (const filter of filters) {
    if (filter.field !== field || filter.kind === "exact") continue;
    const operands = filter.kind === "client"
      ? (filter.operator && (filter.type === "date" || filter.type === "date-time")
        ? [[filter.operator, filter.value] as const] : [])
      : (isDateSchema(filter.fieldSchema) ? Object.entries(filter.typedOperators ?? {}) : []);
    for (const [operator, operand] of operands) {
      const instant = parseInstantParts(operand);
      if (!instant) continue;
      if (operator === "gte" || operator === "gt") {
        const day = dayAt(instant.ms, -1);
        if (day && (!from || day > from)) from = day;
      }
      if (operator === "lte" || operator === "lt") {
        const day = dayAt(instant.ms, 2);
        if (day && (!before || day < before)) before = day;
      }
    }
  }
  return from || before ? { field, from, before } : null;
}
