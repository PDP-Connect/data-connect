// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import {
  type ClientFilter,
  compileClientRequestFilters,
  type FilterField,
  parseFilterRecordJson,
  passesClientFilter,
} from "./client-request-filters.ts";

export interface Schema {
  format?: string;
  type?: string | string[];
  [key: string]: unknown;
}
type JsonObject = Record<string, unknown>;
interface StreamGrant {
  filter_fields?: Record<string, FilterField>;
  fields?: string[] | null;
  resources?: string[];
  time_constraint?: TimeConstraint | null;
}
interface ManifestStream {
  consent_time_field?: string;
  name?: string;
  query?: {
    range_filters?: Record<string, string[]>;
    search?: { lexical_fields?: string[]; semantic_fields?: string[] };
  };
  schema?: { properties?: Record<string, Schema> };
}
export type CompiledFilter =
  | (ClientFilter & { fieldSchema?: never; operators?: never })
  | { field: string; kind: "exact"; value: string }
  | { field: string; kind: "range"; fieldSchema: Schema; operators: Record<string, number | string>; typedOperators?: Record<string, string> };
export interface CompiledFilterInput {
  type?: FilterField["type"];
  operator?: string | null;
  field: string;
  fieldSchema?: Schema;
  kind?: string;
  operators?: Record<string, number | string | null>;
  typedOperators?: Record<string, string>;
  value?: string;
}
interface SearchPlanEntry {
  connectorInstanceId?: string;
  searchableFields: string[];
  streamName: string;
}
interface SearchPlan {
  connectorId?: string;
  planEntries: SearchPlanEntry[];
}
interface RecordRow {
  record_json?: string | null;
  record_key: string;
}

class QueryError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export interface TimeConstraint {
  field: string;
  since?: string;
  type?: "date" | "date-time";
  until?: string;
}

interface TimeRange {
  since?: string;
  until?: string;
}

class GrantConstraintError extends Error {
  readonly code = "grant_invalid";
}

const SUPPORTED_RANGE_OPERATORS = new Set(["gte", "gt", "lte", "lt"]);

export function invalidQueryError(message: string, code = "invalid_request"): Error & { code: string } {
  return new QueryError(message, code);
}

/**
 * Only list and aggregate reads pass a stream's frozen filter capability.
 * Other client endpoints continue rejecting filters. Expansion is unsupported
 * for all client grants. Keep these checks independent of current metadata.
 */
export function rejectUnsupportedClientQuery(
  tokenKind: string | null | undefined,
  requestParams: unknown,
  streamGrant?: StreamGrant
): void {
  if (tokenKind !== "client" || !requestParams || typeof requestParams !== "object" || Array.isArray(requestParams)) {
    return;
  }
  const params = requestParams as Record<string, unknown>;
  const unsupported = [
    { keys: ["expand", "expand[]"], message: "expand[]", param: "expand" },
    { keys: ["expand_limit", "expand_limit[]"], message: "expand_limit[...]", param: "expand_limit" },
    ...(streamGrant?.filter_fields ? [] : [{ keys: ["filter"], message: "filter[...]", param: "filter" }]),
  ].find(({ keys }) => keys.some((key) => Object.hasOwn(params, key)));
  if (!unsupported) {
    return;
  }
  const error = invalidQueryError(`${unsupported.message} is not supported for client-token reads in PDPP v0.1`);
  Object.assign(error, { param: unsupported.param });
  throw error;
}

export function getFieldSchema(manifestStream: ManifestStream | null | undefined, field: string): Schema | null {
  return manifestStream?.schema?.properties?.[field] || null;
}

function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

export function nonNullSchemaTypes(schema: Schema | null | undefined): Set<string> {
  const raw = schema?.type;
  if (isNullish(raw)) {
    return new Set();
  }
  const list = Array.isArray(raw) ? raw : [raw];
  return new Set(list.filter((type): type is string => typeof type === "string" && type !== "null"));
}

const SCALAR_SCHEMA_TYPES = new Set(["boolean", "integer", "number", "string"]);

function isScalarFieldSchema(fieldSchema: Schema): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  if (types.size !== 1) {
    return false;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const only = [...types][0];
  return only !== undefined && SCALAR_SCHEMA_TYPES.has(only);
}

function isRangeQueryableSchema(fieldSchema: Schema): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  if (types.size !== 1) {
    return false;
  }
  if (types.has("integer") || types.has("number")) {
    return true;
  }
  if (types.has("string")) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    return fieldSchema?.format === "date" || fieldSchema?.format === "date-time";
  }
  return false;
}

function parseIntegerValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  // biome-ignore lint/performance/useTopLevelRegex: This parser-local expression intentionally avoids shared regular-expression state.
  if (typeof value !== "string" || !/^-?\d+$/.test(value.trim())) {
    return null;
  }
  return Number.parseInt(value.trim(), 10);
}

function parseNumberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// The one reading of a stored date or date-time that every backend must agree on. A value is withheld unless it is an
// ISO 8601 calendar date, or a date-time with a time of day, that names a day that exists. Surrounding ASCII
// whitespace is ignored. A date is the UTC midnight of that day. A time of day with no zone is UTC. A zone is "Z" or
// an offset of at most 15:59. Fractions of a second are cut to milliseconds. `postgresInstantExpr` in
// postgres-records.ts decides the same way in SQL; test/records-time-constraint-session-zone.test.ts holds them equal.
const ASCII_EDGE_SPACE = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d|60)(?:\.(\d+))?)?(?:(Z|z)|([+-])(0\d|1[0-5])(?::?([0-5]\d))?)?)?$/;

/**
 * UTC days that ended with an inserted leap second (23:59:60), from the IERS table (RFC 3339 Section 5.7). Core: a
 * `:60` is valid only on one of these days, after normalising to UTC. The PostgreSQL helper builds its list from this.
 */
export const LEAP_SECOND_DAYS: readonly string[] = [
  "1972-06-30", "1972-12-31", "1973-12-31", "1974-12-31", "1975-12-31", "1976-12-31", "1977-12-31", "1978-12-31",
  "1979-12-31", "1981-06-30", "1982-06-30", "1983-06-30", "1985-06-30", "1987-12-31", "1989-12-31", "1990-12-31",
  "1992-06-30", "1993-06-30", "1994-06-30", "1995-12-31", "1997-06-30", "1998-12-31", "2005-12-31", "2008-12-31",
  "2012-06-30", "2015-06-30", "2016-12-31",
];

/** A key is `ms * KEY_SCALE`; a leap second takes one of the KEY_SCALE - 1 slots between `:59.999` and the next minute. */
export const INSTANT_KEY_SCALE = 1001;

// Calendar order of an instant as an integer key, or null when the text is not a valid value. A leap second
// (23:59:60.fff UTC on a day in LEAP_SECOND_DAYS) orders after 23:59:59.999 and before 00:00:00 of the next day, which
// whole milliseconds cannot express; the key scales milliseconds by INSTANT_KEY_SCALE and puts it in the gap.
// `type` is the frozen `time_constraint.type` of a stored value: a `date` value must be a full-date, a `date-time`
// value must carry a time of day. Without a type any ISO date or date-time reads.
export function parseInstantKey(value: unknown, type?: "date" | "date-time"): number | null {
  const parts = parseInstantParts(value, type);
  return parts === null ? null : parts.ms * INSTANT_KEY_SCALE + parts.slot;
}

/**
 * The key as two exact integers, `ms * INSTANT_KEY_SCALE + slot`, for a database that must compare the key exactly
 * (a JS number is not exact above 2^53, which year 2255 reaches). Digits below a millisecond are cut here and are what
 * {@link subMillisecondDigits} returns; two instants with the same key are ordered by them.
 */
export function parseInstantParts(value: unknown, type?: "date" | "date-time"): { ms: number; slot: number } | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = ISO_INSTANT.exec(value.replace(ASCII_EDGE_SPACE, ""));
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, fraction, , sign, offsetHour, offsetMinute] = match;
  if ((type === "date" && hour !== undefined) || (type === "date-time" && hour === undefined)) {
    return null;
  }
  const at = new Date(0);
  at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (Number(year) < 1 || at.getUTCMonth() !== Number(month) - 1 || at.getUTCDate() !== Number(day)) {
    return null;
  }
  const leap = second === "60";
  const fractionMs = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, "0"));
  at.setUTCHours(Number(hour ?? 0), Number(minute ?? 0), leap ? 0 : Number(second ?? 0), leap ? 0 : fractionMs);
  const offsetMinutes =
    sign === undefined ? 0 : (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute ?? 0));
  const instant = at.getTime() - offsetMinutes * 60_000;
  if (!Number.isFinite(instant)) {
    return null;
  }
  if (!leap) {
    return { ms: instant, slot: 0 };
  }
  // `instant` is the start of the minute that holds the leap second, in UTC.
  const next = instant + 60_000;
  if (next % 86_400_000 !== 0 || !LEAP_SECOND_DAYS.includes(new Date(instant).toISOString().slice(0, 10))) {
    return null;
  }
  // The leap second takes slots 1..1000 after `:59.999`; slot 1001 is the next minute.
  return { ms: next - 1, slot: fractionMs + 1 };
}

const BELOW_MILLISECOND = /:\d{2}\.\d{3}(\d+)/;

/**
 * The digits of a second that an instant key leaves out, without trailing zeros. As text they order as the fractions
 * do, at any length. Core compares fractional seconds exactly and never rounds.
 */
export function subMillisecondDigits(value: unknown): string {
  return typeof value === "string" ? (BELOW_MILLISECOND.exec(value)?.[1] ?? "").replace(/0+$/u, "") : "";
}

/** Milliseconds since the epoch of a valid value; a leap second has no millisecond and reads as null here. */
export function parseDateValue(value: unknown): number | null {
  const key = parseInstantKey(value);
  return key === null || key % INSTANT_KEY_SCALE !== 0 ? null : key / INSTANT_KEY_SCALE;
}

// A record's time field may hold a number instead of ISO text: epoch seconds
// below 1e12, epoch milliseconds at or above it — the same reading ingest
// gives a numeric semantic time (semantic-time-coercion.ts), so a grant range
// sees the instant the rest of the system sees. A value within a day of the
// epoch is the providers' "no date" sentinel, not a moment, and a number is
// an instant, never a `date` full-date, so it reads as nothing under that type.
const NUMERIC_EPOCH_MS_THRESHOLD = 1e12;
const EPOCH_SENTINEL_WINDOW_MS = 24 * 60 * 60 * 1000;
// A wholly-numeric string is the same epoch as the number would be, as at ingest (semantic-time-coercion.ts).
const NUMERIC_STRING_PATTERN = /^[+-]?\d+(\.\d+)?$/;

export function numericInstantMs(value: unknown, type?: "date" | "date-time"): number | null {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && NUMERIC_STRING_PATTERN.test(value.trim())
        ? Number(value.trim())
        : null;
  if (type === "date" || numeric === null || !Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const ms = Math.trunc(numeric >= NUMERIC_EPOCH_MS_THRESHOLD ? numeric : numeric * 1000);
  return ms <= EPOCH_SENTINEL_WINDOW_MS ? null : ms;
}

/** A stored record value (ISO text or a numeric epoch) as exact instant-key parts; bounds stay text-only. */
export function parseRecordInstantParts(
  value: unknown,
  type?: "date" | "date-time"
): { ms: number; slot: number } | null {
  const ms = numericInstantMs(value, type);
  if (ms !== null) {
    return { ms, slot: 0 };
  }
  return parseInstantParts(value, type);
}

/** The instant key as a BigInt, exact where a JS number key is not (above 2^53, from year 2255). */
export function instantKeyBigInt(parts: { ms: number; slot: number }): bigint {
  return BigInt(parts.ms) * BigInt(INSTANT_KEY_SCALE) + BigInt(parts.slot);
}

export function parseRecordInstantKeyBigInt(value: unknown, type?: "date" | "date-time"): bigint | null {
  const parts = parseRecordInstantParts(value, type);
  return parts === null ? null : instantKeyBigInt(parts);
}

/** A grant bound, read once here for every backend: its key, and the digits that decide between equal keys. */
export function parseTimeBound(bound: string | null): { key: bigint; digits: string } | null {
  const parts = parseInstantParts(bound);
  return parts === null ? null : { key: instantKeyBigInt(parts), digits: subMillisecondDigits(bound) };
}

// RFC 3339 `date-time` and `full-date`: the two forms a grant's bound may take (Core, "Time range bounds").
const RFC3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const FULL_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A grant bound of the field's own type, as an instant key (`parseInstantKey`), or null when the text is not one: a `date` bound is a real
 * full-date, a `date-time` bound is an RFC 3339 date-time with a zone and a real day. Nothing is converted or rounded.
 * A bound that fails here is refused when the grant is made; on a grant already stored, the read refuses it too.
 */
export function readBoundOfType(bound: unknown, type: "date" | "date-time"): number | null {
  if (typeof bound !== "string") {
    return null;
  }
  const shape = type === "date" ? FULL_DATE_ONLY : RFC3339_DATE_TIME;
  return shape.test(bound) ? parseInstantKey(bound) : null;
}

/** Compare validated calendar dates or exact RFC 3339 instants without changing their wire spelling. */
export function compareRecordBounds(left: string, right: string, type: "date" | "date-time"): -1 | 0 | 1 | null {
  const shape = type === "date" ? FULL_DATE_ONLY : RFC3339_DATE_TIME;
  if (!(shape.test(left) && shape.test(right))) return null;
  const a = parseInstantParts(left, type);
  const b = parseInstantParts(right, type);
  if (!a || !b) return null;
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
  if (a.slot !== b.slot) return a.slot < b.slot ? -1 : 1;
  // Milliseconds decide only the prefix; compare all remaining decimal digits exactly.
  const aTail = subMillisecondDigits(left);
  const bTail = subMillisecondDigits(right);
  return aTail < bTail ? -1 : aTail > bTail ? 1 : 0;
}

export function requireTimeConstraint(value: unknown): TimeConstraint | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new GrantConstraintError("Grant time_constraint must be an object");
  }
  const constraint = value as Record<string, unknown>;
  const unsupported = Object.keys(constraint).filter((key) => !["field", "since", "type", "until"].includes(key));
  const field = typeof constraint.field === "string" ? constraint.field : "";
  const { since, until } = constraint;
  const sinceMs = since === undefined ? null : parseInstantKey(since);
  const untilMs = until === undefined ? null : parseInstantKey(until);
  const typeUnknown = constraint.type !== undefined && constraint.type !== "date" && constraint.type !== "date-time";
  if (
    typeUnknown ||
    unsupported.length > 0 ||
    !field ||
    (since === undefined && until === undefined) ||
    (since !== undefined && sinceMs === null) ||
    (until !== undefined && untilMs === null) ||
    (sinceMs !== null && untilMs !== null && sinceMs > untilMs)
  ) {
    throw new GrantConstraintError("Grant time_constraint is malformed");
  }
  return {
    field,
    ...(typeof since === "string" ? { since } : {}),
    ...(typeof until === "string" ? { until } : {}),
    ...(constraint.type === "date" || constraint.type === "date-time" ? { type: constraint.type } : {}),
  };
}

const LEADING_CALENDAR_DAY = /^\s*(\d{4}-\d{2}-\d{2})/;

/**
 * False when a value starts with a YYYY-MM-DD day that does not exist.
 * Date.parse rolls such a day into the next month ("2023-02-29" parses as
 * 1 March), so a range filter on it would silently match the wrong window.
 */
function hasRealCalendarDay(value: unknown): boolean {
  const day = typeof value === "string" ? LEADING_CALENDAR_DAY.exec(value)?.[1] : undefined;
  if (day === undefined) {
    return true;
  }
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(day);
}

export function coerceComparableValue(
  value: unknown,
  fieldSchema: Schema | null | undefined,
  { strict = false }: { strict?: boolean } = {}
): string | number | null {
  if (isNullish(value)) {
    return null;
  }

  const types = nonNullSchemaTypes(fieldSchema);
  const only = types.size === 1 ? [...types][0] : null;

  if (only === "integer") {
    const parsed = parseIntegerValue(value);
    if (parsed === null && strict) {
      throw invalidQueryError(`Invalid integer value for '${String(value)}'`);
    }
    return parsed;
  }

  if (only === "number") {
    const parsed = parseNumberValue(value);
    if (parsed === null && strict) {
      throw invalidQueryError(`Invalid number value for '${String(value)}'`);
    }
    return parsed;
  }

  if (only === "string" && (fieldSchema?.format === "date" || fieldSchema?.format === "date-time")) {
    // A stored value of a date field must be a full date. A bound may also be a date-time: a grant's time range is one.
    const wrongDateShape =
      !strict && fieldSchema.format === "date" && (typeof value !== "string" || !FULL_DATE_ONLY.test(value));
    const parsed =
      wrongDateShape || (strict && !hasRealCalendarDay(value)) ? null : parseDateValue(value);
    if (parsed === null && strict) {
      throw invalidQueryError(`Invalid date value for '${String(value)}'`);
    }
    return parsed;
  }

  return String(value);
}

function normalizeExactFilterValue(value: unknown, field: string): string {
  if (value !== null && typeof value === "object") {
    throw invalidQueryError(`Exact filter on '${field}' must use a scalar value`);
  }
  return String(value);
}

function compileRangeFilter(
  field: string,
  rawValue: Record<string, unknown>,
  fieldSchema: Schema,
  manifestStream: ManifestStream
): CompiledFilter {
  const operatorEntries = Object.entries(rawValue);
  if (!operatorEntries.length) {
    throw invalidQueryError(`Range filter on '${field}' must include at least one operator`);
  }
  if (!isRangeQueryableSchema(fieldSchema)) {
    throw invalidQueryError(`Range filters are not supported on '${field}'`);
  }

  const declaredOperators = manifestStream.query?.range_filters?.[field];
  if (!(Array.isArray(declaredOperators) && declaredOperators.length)) {
    throw invalidQueryError(`Range filters are not declared for '${field}'`);
  }
  const declaredOperatorSet = new Set(declaredOperators);
  const operators: Record<string, number | string> = {};
  const typedOperators: Record<string, string> = {};
  const format = fieldSchema.format === "date" || fieldSchema.format === "date-time" ? fieldSchema.format : undefined;

  for (const [operator, operand] of operatorEntries) {
    if (!SUPPORTED_RANGE_OPERATORS.has(operator)) {
      throw invalidQueryError(`Unsupported range operator '${operator}' on '${field}'`);
    }
    if (!declaredOperatorSet.has(operator)) {
      throw invalidQueryError(`Range operator '${operator}' is not declared for '${field}'`);
    }
    // Core 8: a bound has the field's own form. A date field takes a full date, a date-time field takes a date-time.
    const isFullDate = typeof operand === "string" && FULL_DATE_ONLY.test(operand);
    if ((fieldSchema.format === "date" && !isFullDate) || (fieldSchema.format === "date-time" && isFullDate)) {
      throw invalidQueryError(`Invalid range value for '${field}': a ${fieldSchema.format} field takes a ${fieldSchema.format}`);
    }
    if (format !== undefined) {
      if (typeof operand !== "string" || compareRecordBounds(operand, operand, format) === null) {
        throw invalidQueryError(`Invalid range value for '${field}'`);
      }
      typedOperators[operator] = operand;
    }
    const comparable = coerceComparableValue(operand, fieldSchema, { strict: true });
    if (comparable === null) {
      throw invalidQueryError(`Invalid range value for '${field}'`);
    }
    operators[operator] = comparable;
  }

  return { field, fieldSchema, kind: "range", operators, ...(Object.keys(typedOperators).length ? { typedOperators } : {}) };
}

export function compileRequestFilters(
  filter: unknown,
  streamGrant: StreamGrant,
  manifestStream: ManifestStream
): CompiledFilter[] {
  if (streamGrant.filter_fields) {
    return compileClientRequestFilters(filter, streamGrant);
  }
  if (isNullish(filter)) {
    return [];
  }
  if (typeof filter !== "object" || Array.isArray(filter)) {
    throw invalidQueryError("filter must use filter[field]=value or filter[field][op]=value");
  }

  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  const compiled = [];
  for (const [field, rawValue] of Object.entries(filter)) {
    if (streamGrant.fields && !streamGrant.fields.includes(field)) {
      throw invalidQueryError(`Filter on field '${field}' not in grant`, "field_not_granted");
    }

    const fieldSchema = getFieldSchema(manifestStream, field);
    if (!fieldSchema) {
      // Per-stream schema miss: field exists in the request but not this
      // stream's manifest schema. Code 'filter_field_not_in_schema' lets
      // fan-out owner-mode paths skip inapplicable connectors without
      // suppressing hard per-field errors (undeclared range, unsupported op).
      throw invalidQueryError(`Unknown field: ${field}`, "filter_field_not_in_schema");
    }

    if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
      compiled.push(compileRangeFilter(field, rawValue, fieldSchema, manifestStream));
      continue;
    }

    if (!isScalarFieldSchema(fieldSchema)) {
      throw invalidQueryError(`Exact filters are supported only on top-level scalar fields; '${field}' is not scalar`);
    }

    compiled.push({
      field,
      kind: "exact",
      value: normalizeExactFilterValue(rawValue, field),
    } satisfies CompiledFilter);
  }

  return compiled;
}

/**
 * Owner filters retain their existing changes-feed rejection. Client filters
 * use the frozen visibility rules, including tombstones for membership exits.
 */
export function rejectFiltersWithChangesFeed(filters: readonly CompiledFilter[]): void {
  if (filters.some((filter) => filter.kind !== "client")) {
    throw filteredChangesFeedError();
  }
}

export function filteredChangesFeedError(): Error {
  return invalidQueryError(
    "filter is not supported with changes_since: a filtered feed cannot report records that leave the filter. " +
      "Re-read the filtered set in full, or use changes_since without filter"
  );
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
export function passesRequestFilters(
  data: JsonObject | null,
  filters: readonly CompiledFilterInput[] | null | undefined
): boolean {
  if (!filters?.length) {
    return true;
  }

  for (const filter of filters) {
    if (filter.kind === "client") {
      if (!passesClientFilter(data, filter as ClientFilter)) {
        return false;
      }
      continue;
    }
    const value = data?.[filter.field];

    if (filter.kind === "exact") {
      if (String(value) !== filter.value) {
        return false;
      }
      continue;
    }

    // Compare to the last digit. A stored value in an older loose form (no zone, a space for the T) has no exact
    // reading, so it keeps the comparison below, the same one the SQL paths make.
    const format = filter.fieldSchema?.format;
    if (filter.typedOperators && typeof value === "string" && (format === "date" || format === "date-time") && compareRecordBounds(value, value, format) !== null) {
      for (const [operator, bound] of Object.entries(filter.typedOperators)) {
        const comparison = compareRecordBounds(value, bound, format);
        if (comparison === null ||
          (operator === "gte" && comparison < 0) ||
          (operator === "gt" && comparison <= 0) ||
          (operator === "lte" && comparison > 0) ||
          (operator === "lt" && comparison >= 0)) return false;
      }
      continue;
    }

    const comparable = coerceComparableValue(value, filter.fieldSchema);
    if (comparable === null) {
      return false;
    }
    const { gte, gt, lte, lt } = filter.operators ?? {};
    if (gte !== null && gte !== undefined && comparable < gte) {
      return false;
    }
    if (gt !== null && gt !== undefined && comparable <= gt) {
      return false;
    }
    if (lte !== null && lte !== undefined && comparable > lte) {
      return false;
    }
    if (lt !== null && lt !== undefined && comparable >= lt) {
      return false;
    }
  }

  return true;
}

export function passesTimeRange(
  data: JsonObject | null,
  timeRange: TimeRange | null | undefined,
  consentTimeField: string | null | undefined
): boolean {
  if (!(timeRange && consentTimeField)) {
    return true;
  }
  const val = data?.[consentTimeField];
  if (!val) {
    return false;
  }
  const t = numericInstantMs(val) ?? parseDateValue(typeof val === "string" ? val : String(val));
  if (t === null) {
    return false;
  }
  for (const [bound, isUntil] of [[timeRange.since, false], [timeRange.until, true]] as const) {
    if (!bound) {
      continue;
    }
    const b = parseDateValue(bound);
    if (b === null || (isUntil ? t >= b : t < b)) {
      return false;
    }
  }
  return true;
}

export function passesTimeConstraint(data: JsonObject | null, value: unknown): boolean {
  const constraint = requireTimeConstraint(value);
  if (!constraint) {
    return true;
  }
  const recordTime = parseRecordInstantKeyBigInt(data?.[constraint.field], constraint.type);
  if (recordTime === null) {
    return false;
  }
  const digits = subMillisecondDigits(data?.[constraint.field]);
  const before = (bound: { key: bigint; digits: string }) =>
    recordTime < bound.key || (recordTime === bound.key && digits < bound.digits);
  const since = constraint.since === undefined ? null : parseTimeBound(constraint.since);
  const until = constraint.until === undefined ? null : parseTimeBound(constraint.until);
  // A bound the reader cannot read is never "no bound": the record is withheld. (`requireTimeConstraint` above already
  // refuses such a grant; this keeps the comparison closed on its own.)
  if ((constraint.since !== undefined && since === null) || (constraint.until !== undefined && until === null)) {
    return false;
  }
  return !((since !== null && before(since)) || (until !== null && !before(until)));
}

export function passesGrantRecordConstraints(
  data: JsonObject | null,
  recordKey: string,
  streamGrant: StreamGrant | null | undefined,
  _manifestStream: ManifestStream
): boolean {
  if (streamGrant?.resources?.length && !streamGrant.resources.includes(recordKey)) {
    return false;
  }
  return passesTimeConstraint(data, streamGrant?.time_constraint);
}

export function compileSingleStreamSearchFilter({
  manifest,
  grant,
  streamName,
  filter,
}: {
  manifest?: { streams?: ManifestStream[] } | null;
  grant?: { streams?: (StreamGrant & { name: string })[] } | null;
  streamName?: string | null;
  filter?: unknown;
}): { streamName: string; filters: CompiledFilter[] } | null {
  if (!streamName) {
    return null;
  }
  const manifestStream = (manifest?.streams || []).find((s) => s.name === streamName);
  if (!manifestStream) {
    return null;
  }
  const streamGrant = (grant?.streams || []).find((s) => s.name === streamName);
  if (!streamGrant) {
    return null;
  }
  return {
    filters: compileRequestFilters(filter, streamGrant, manifestStream),
    streamName,
  };
}

export function fingerprintDeclaredFields(declaredFields: string[]): string {
  const unique = Array.from(new Set(declaredFields));
  unique.sort();
  return JSON.stringify(unique);
}

export function jsonPathForTopLevelField(field: unknown): string {
  return `$."${String(field).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function generateSnapshotId() {
  return `snap_${randomBytes(8).toString("hex")}`;
}

export function hashSearchPlanSummary({
  perConnectorPlans,
  isOwner,
}: {
  perConnectorPlans: SearchPlan[];
  isOwner: boolean;
}): string {
  const summary = perConnectorPlans
    .map((p) => ({
      c: p.connectorId,
      e: p.planEntries
        .map((pe) => ({
          f: pe.searchableFields.slice().sort(),
          i: pe.connectorInstanceId || null,
          s: pe.streamName,
        }))
        .sort((a, b) => {
          const ia = a.i || "";
          const ib = b.i || "";
          if (ia !== ib) {
            return ia < ib ? -1 : 1;
          }
          // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
          return a.s < b.s ? -1 : a.s > b.s ? 1 : 0;
        }),
    }))
    // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
    .sort((a, b) => ((a.c || "") < (b.c || "") ? -1 : (a.c || "") > (b.c || "") ? 1 : 0));
  return JSON.stringify({ isOwner, summary });
}

export function hasGrantRecordConstraints(streamGrant: StreamGrant | null | undefined): boolean {
  return !!(
    streamGrant?.time_constraint ||
    (Array.isArray(streamGrant?.resources) && streamGrant.resources.length > 0)
  );
}

export function needsCandidateRecordScan(
  streamGrant: StreamGrant | null,
  compiledFilters: readonly CompiledFilterInput[] | null | undefined
): boolean {
  return !!(compiledFilters?.length || hasGrantRecordConstraints(streamGrant));
}

export function allowedCandidateRecordKeysFromRows(
  rows: RecordRow[],
  {
    streamGrant,
    manifestStream,
    compiledFilters,
  }: {
    streamGrant: StreamGrant;
    manifestStream: ManifestStream;
    compiledFilters: readonly CompiledFilterInput[];
  }
): string[] {
  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  const allowed = [];
  for (const row of rows) {
    // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
    // biome-ignore lint/suspicious/noImplicitAnyLet: This runtime value is intentionally narrowed after assignment.
    let data;
    try {
      data = row.record_json ? parseFilterRecordJson(row.record_json) : null;
    } catch {
      continue;
    }
    if (!passesGrantRecordConstraints(data, row.record_key, streamGrant, manifestStream)) {
      continue;
    }
    if (!passesRequestFilters(data, compiledFilters)) {
      continue;
    }
    allowed.push(row.record_key);
  }
  return allowed;
}
