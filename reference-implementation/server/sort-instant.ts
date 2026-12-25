// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2}))?$/;
const SECOND_BIAS = 100_000_000_000;

/**
 * Fixed-width ASCII sort position of a calendar date or an RFC 3339 instant.
 * Dates start at midnight UTC; equal instants get equal keys regardless of
 * offset/spelling. A leap second sorts at the following second. The fractional
 * component is represented to nanoseconds, without rounding into the next
 * second. A missing or invalid value has no key and sorts last independently
 * of direction at the caller.
 */
export function sortInstant(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = RFC3339.exec(value);
  if (!match) {
    return undefined;
  }
  const [, y, m, d, h, min, sec, fraction, zone] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0)) {
    return undefined;
  }
  const hour = Number(h ?? 0);
  const minute = Number(min ?? 0);
  const second = Number(sec ?? 0);
  if (hour > 23 || minute > 59 || second > 60) {
    return undefined;
  }
  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== "Z") {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMins = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMins > 59) {
      return undefined;
    }
    offsetMinutes = (offsetHours * 60 + offsetMins) * (zone.startsWith("-") ? -1 : 1);
  }
  // Date.UTC treats years 00–99 specially; setUTCFullYear preserves the actual year.
  const midnight = new Date(0);
  midnight.setUTCFullYear(year, month - 1, day);
  const instantSeconds = midnight.getTime() / 1000 + hour * 3600 + minute * 60 + second - offsetMinutes * 60;
  const nano = (fraction ?? "").slice(0, 9).padEnd(9, "0");
  return String(instantSeconds + SECOND_BIAS).padStart(12, "0") + nano;
}

const WITH_OFFSET =
  /^([12]\d{3}-\d{2}-\d{2})[Tt]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(\.\d+)?([+-](?:0\d|1[0-4]):[0-5]\d)$/;

/**
 * An RFC 3339 instant written with a numeric offset, spelled in UTC with its own fraction; any other text as it is.
 * PostgreSQL sorts a stream by the stored text of its cursor field, and text with an offset does not sort by time.
 * `utcSpellingSql` does the same inside a statement.
 */
export function utcSpelling(value: string): string {
  const match = WITH_OFFSET.exec(value);
  if (!match || sortInstant(value) === undefined) {
    return value;
  }
  const [, day, time, fraction = "", offset] = match;
  return new Date(`${day}T${time}${offset}`).toISOString().replace(".000Z", `${fraction}Z`);
}

/** PostgreSQL text pattern of the values that `utcSpelling` can change. */
export const WITH_OFFSET_SQL_PATTERN =
  "^[12][0-9]{3}-[0-9]{2}-[0-9]{2}[Tt]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?[+-](0[0-9]|1[0-4]):[0-5][0-9]$";

/** `utcSpelling` of the text expression `text`, for a set-based statement. */
export function utcSpellingSql(text: string): string {
  return `CASE WHEN ${text} ~ '${WITH_OFFSET_SQL_PATTERN}' AND pg_input_is_valid(${text}, 'timestamp with time zone')
    THEN to_char(regexp_replace(${text}, '\\.[0-9]+', '')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
      || COALESCE(substring(${text} from '\\.[0-9]+'), '') || 'Z'
    ELSE ${text} END`;
}
