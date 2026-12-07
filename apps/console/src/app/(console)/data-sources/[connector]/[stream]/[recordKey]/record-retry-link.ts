// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Builds the "Try again" link on the record page's plain retry surface
 * ("Can't open this right now."). The person pressed Try again to return to the
 * same place they were reading, so the link carries the reading position the
 * page arrived with — `technical`, `around`, `cursor`, `from`, `own` — and
 * nothing else. Keys are kept only when present, URL-encoded, and in this
 * stable order.
 */

const RETRY_QUERY_KEYS = ["technical", "around", "cursor", "from", "own"] as const;

export type RecordRetryQuery = Partial<Record<(typeof RETRY_QUERY_KEYS)[number], string>>;

export function recordRetryHref(recordPath: string, query?: RecordRetryQuery): string {
  const params: string[] = [];
  for (const key of RETRY_QUERY_KEYS) {
    const value = query?.[key];
    if (typeof value === "string" && value.length > 0) {
      params.push(`${key}=${encodeURIComponent(value)}`);
    }
  }
  return params.length ? `${recordPath}?${params.join("&")}` : recordPath;
}