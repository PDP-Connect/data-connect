// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The date that a search hit carries as `authored_at`: the first of these fields that holds one. */
const AUTHORED_TIME_FIELDS = [
  "sent_at",
  "sentAt",
  "authored_at",
  "authoredAt",
  "created_at",
  "createdAt",
  "source_created_at",
  "sourceCreatedAt",
  "occurred_at",
  "occurredAt",
  "updated_at",
  "updatedAt",
];

interface StreamFields {
  fields?: readonly string[];
  name: string;
  required_fields?: unknown;
}

/** The fields of one stream that the reader sees, or null when it sees them all: the owner, or a grant without a list. */
export function readerFieldsOf(
  grant: { streams?: readonly StreamFields[] } | null | undefined,
  streamName: string
): readonly string[] | null {
  const stream = grant?.streams?.find((candidate) => candidate.name === streamName);
  if (!stream?.fields) {
    return null;
  }
  const required = Array.isArray(stream.required_fields) ? (stream.required_fields as string[]) : [];
  return [...stream.fields, ...required];
}

/** `readerFields` null means that the reader sees every field. */
export function authoredTime(record: unknown, readerFields: readonly string[] | null): string | null {
  if (!record || typeof record !== "object") {
    return null;
  }
  for (const field of AUTHORED_TIME_FIELDS) {
    const value = (record as Record<string, unknown>)[field];
    if (typeof value === "string" && value.length > 0 && (readerFields === null || readerFields.includes(field))) {
      return value;
    }
  }
  return null;
}
