// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// PostgreSQL text and jsonb refuse a NUL and half of a surrogate pair (an emoji cut in two). SQLite stores both.
const UNSTORABLE = /[\0\p{Surrogate}]/gu;

/**
 * The same JSON value with U+FFFD in place of each character PostgreSQL cannot store, in strings and property names.
 * Applied before a record or a position is compared or saved, so both backends store the same thing and a record that
 * is sent again still equals the stored one.
 */
export function storableText<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(UNSTORABLE, "\uFFFD") as T;
  }
  if (Array.isArray(value)) {
    return value.map(storableText) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [storableText(name), storableText(child)])) as T;
  }
  return value;
}

/** Whether storing the key as text would change its identity. */
export function isBrokenKey(key: unknown): boolean {
  return (Array.isArray(key) ? key : [key]).some((part) => typeof part === "string" && /[\0\p{Surrogate}]/u.test(part));
}

/**
 * A received record with storable text. Two broken keys would become one key, and one record would replace the other, so
 * a broken key stays as it came and the record's identity check refuses it.
 */
export function storableRecord(record: Record<string, unknown> | null): Record<string, unknown> {
  const stored: Record<string, unknown> = { ...storableText(record) };
  for (const name of ["key", "record_key"]) {
    const sent = record?.[name];
    if (isBrokenKey(sent)) {
      stored[name] = sent;
    }
  }
  return stored;
}
