// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scope filtering helpers — shared across connectors so every connector
 * honors START.scope.streams[].resources and .time_range consistently.
 *
 * Also provides a tombstone emitter for mutable_state streams: given a prior
 * ID set and the set of IDs actually emitted, emit delete records for IDs
 * that vanished upstream.
 */

import type { AuthStrategyContext, Credentials } from "./auth.ts";
import type { EmittedMessage, InteractionRequest, InteractionResponse } from "./connector-runtime-protocol.ts";

export interface TimeRange {
  since?: string;
  until?: string;
}

export interface StreamRequest {
  resources?: readonly unknown[];
  time_range?: TimeRange;
}

const ISO_TIMESTAMP_PATTERN =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.(?<fraction>\d+))?(?<zone>Z|[+-]\d{2}:\d{2})$/u;
const TRAILING_ZEROS_PATTERN = /0+$/u;

interface ParsedTimestamp {
  epochSecond: number;
  fraction: string;
}

/**
 * Returns a Set of canonical-key strings if resources were requested, else
 * null (meaning "all records allowed").
 */
export function resourceSet(streamRequest: StreamRequest | null | undefined): Set<string> | null {
  if (!(streamRequest && Array.isArray(streamRequest.resources) && streamRequest.resources.length)) {
    return null;
  }
  const s = new Set<string>();
  for (const r of streamRequest.resources) {
    s.add(String(r));
  }
  return s;
}

/**
 * True if the record should be emitted given the stream's resources filter.
 *   null set = allow everything. Otherwise require exact primary-key match.
 * Primary key may be a string or an array; we normalize both to canonical
 * key-string form matching the core spec (minified JSON array for compound).
 */
export function passesResourceFilter(resSet: ReadonlySet<string> | null, primaryKey: unknown): boolean {
  if (!resSet) {
    return true;
  }
  const canonical = Array.isArray(primaryKey) ? JSON.stringify(primaryKey.map(String)) : String(primaryKey);
  return resSet.has(canonical);
}

/** Parse a timezone-qualified ISO 8601 timestamp without Date.parse leniency. */
function parseIsoTimestamp(value: unknown): ParsedTimestamp | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = value.match(ISO_TIMESTAMP_PATTERN);
  if (match === null) {
    return null;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = "", zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const daysInMonth = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[month - 1];
  if (
    month < 1 ||
    month > 12 ||
    maxDay === undefined ||
    day < 1 ||
    day > maxDay ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  if (zone && zone !== "Z") {
    const [offsetHourText, offsetMinuteText] = zone.slice(1).split(":");
    if (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59) {
      return null;
    }
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? { epochSecond: Math.floor(timestamp / 1000), fraction: fraction.replace(TRAILING_ZEROS_PATTERN, "") }
    : null;
}

function compareTimestamps(left: ParsedTimestamp, right: ParsedTimestamp): number {
  if (left.epochSecond !== right.epochSecond) {
    return left.epochSecond < right.epochSecond ? -1 : 1;
  }
  const length = Math.max(left.fraction.length, right.fraction.length);
  for (let index = 0; index < length; index += 1) {
    const leftDigit = left.fraction[index] ?? "0";
    const rightDigit = right.fraction[index] ?? "0";
    if (leftDigit !== rightDigit) {
      return leftDigit < rightDigit ? -1 : 1;
    }
  }
  return 0;
}

/** True only when a valid timestamp falls within the half-open time_range. */
export function passesTimeRange(isoValue: string | null | undefined, timeRange: TimeRange | null | undefined): boolean {
  if (!timeRange) {
    return true;
  }
  const timestamp = parseIsoTimestamp(isoValue);
  const since = timeRange.since === undefined ? undefined : parseIsoTimestamp(timeRange.since);
  const until = timeRange.until === undefined ? undefined : parseIsoTimestamp(timeRange.until);
  return (
    timestamp !== null &&
    (timeRange.since === undefined ||
      (since !== undefined && since !== null && compareTimestamps(timestamp, since) >= 0)) &&
    (timeRange.until === undefined ||
      (until !== undefined && until !== null && compareTimestamps(timestamp, until) < 0))
  );
}

export interface EmitGateRecord {
  [field: string]: unknown;
}

export interface EmitGate {
  emittedSet: () => Set<string>;
  (stream: string, data: EmitGateRecord, keyField?: string): boolean;
}

export interface MakeEmitGateOptions {
  consentTimeField?: string;
}

/**
 * Create a RECORD-emission gate for a stream. Usage:
 *   const gate = makeEmitGate(emitRecord, streamRequest, { consentTimeField });
 *   gate('transactions', recordObj, record.date);  // only emits if allowed
 *
 * Collects emitted IDs internally so you can use them for tombstone diffing.
 */
export function makeEmitGate(
  emitRecord: (stream: string, data: EmitGateRecord) => void,
  streamRequest: StreamRequest | null | undefined,
  { consentTimeField }: MakeEmitGateOptions = {}
): EmitGate {
  const resSet = resourceSet(streamRequest);
  const emitted = new Set<string>();

  const gate = ((stream: string, data: EmitGateRecord, keyField = "id"): boolean => {
    const key = data[keyField];
    if (key === null || key === undefined) {
      return false;
    }
    const canonical = Array.isArray(key) ? JSON.stringify(key.map(String)) : String(key);
    if (resSet && !resSet.has(canonical)) {
      return false;
    }
    if (consentTimeField && streamRequest?.time_range) {
      const v = data[consentTimeField];
      const iso = typeof v === "string" ? v : undefined;
      if (!passesTimeRange(iso, streamRequest.time_range)) {
        return false;
      }
    }
    emitted.add(canonical);
    emitRecord(stream, data);
    return true;
  }) as EmitGate;
  gate.emittedSet = (): Set<string> => emitted;
  return gate;
}

export interface EmitTombstonesArgs {
  currentIds: ReadonlySet<string>;
  emit: (msg: EmittedMessage) => unknown;
  emittedAt: string;
  priorIds: Iterable<string> | null | undefined;
  stream: string;
}

/**
 * Emit tombstones for record IDs present in `priorIds` but absent from
 * `currentIds`. For mutable_state streams only.
 */
export function emitTombstones({ emit, stream, priorIds, currentIds, emittedAt }: EmitTombstonesArgs): number {
  let count = 0;
  for (const id of priorIds || []) {
    if (!currentIds.has(id)) {
      emit({
        data: { id },
        emitted_at: emittedAt,
        key: id,
        op: "delete",
        stream,
        type: "RECORD",
      });
      count += 1;
    }
  }
  return count;
}

export interface RequireCredentialsOrAskArgs {
  connectorName: string;
  required: ReadonlyArray<string | readonly string[]>;
  sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

/**
 * Required-env or emit INTERACTION kind=credentials.
 *
 * Shim for connectors not yet migrated to the runtime's `auth` config.
 * New connectors should declare `auth: { kind: 'env', required: [...] }`
 * in runConnector() instead — the runtime resolves credentials before
 * collect() is called. This helper exists only for gmail and pocket which
 * have structural reasons not to use the runtime yet.
 */
export async function requireCredentialsOrAsk({
  required,
  connectorName,
  sendInteraction,
}: RequireCredentialsOrAskArgs): Promise<Credentials> {
  const { resolveAuth } = await import("./auth.ts");
  const ctx: AuthStrategyContext = { connectorName, sendInteraction };
  return resolveAuth({ kind: "env", required }, ctx);
}
