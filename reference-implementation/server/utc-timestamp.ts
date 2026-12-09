// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const UNZONED_DATABASE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u;
const POSTGRES_SHORT_OFFSET = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2})$/u;

export function nowIso(): string {
  return new Date().toISOString();
}

/** Only for columns whose writers record a server instant. Never apply to source data. */
export function zoneStoredUtcTimestamp<T>(value: T): T | string {
  if (typeof value !== "string") return value;
  if (UNZONED_DATABASE_TIME.test(value)) return `${value.replace(" ", "T")}Z`;
  // PostgreSQL's timestamptz::text can spell a whole-hour offset as "+00".
  return value.replace(POSTGRES_SHORT_OFFSET, "$1:00");
}
