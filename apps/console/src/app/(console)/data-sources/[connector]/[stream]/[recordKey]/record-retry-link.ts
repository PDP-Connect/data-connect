// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Builds the "Try again" link on the record page's plain retry surface
 * ("Can't open this right now."). The person pressed Try again to return to the
 * same place they were reading, so the link carries the reading position the
 * page arrived with — `technical`, `around`, `cursor`, `from`, `own`, `start` and `before` — and
 * nothing else. Keys are kept only when present, URL-encoded, and in this
 * stable order.
 */

const RETRY_QUERY_KEYS = ["technical", "around", "cursor", "from", "own", "start", "before"] as const;

type ReadingQueryKey = (typeof RETRY_QUERY_KEYS)[number];
export type RecordRetryQuery = Partial<Record<ReadingQueryKey, string | string[]>>;

/** Use one policy for both the live page and its retry: repeated values are ambiguous. */
export function recordReadingQuery(query?: RecordRetryQuery): Partial<Record<ReadingQueryKey, string>> {
  const normalized: Partial<Record<ReadingQueryKey, string>> = {};
  for (const key of RETRY_QUERY_KEYS) {
    const value = query?.[key];
    if (typeof value === "string" && value.length > 0) normalized[key] = value;
  }
  return normalized;
}

export function recordRetryHref(recordPath: string, query?: RecordRetryQuery): string {
  const params = Object.entries(recordReadingQuery(query)).map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  return params.length ? `${recordPath}?${params.join("&")}` : recordPath;
}
