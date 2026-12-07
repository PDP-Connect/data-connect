// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The range a records read asks for: per field, the bounds the source declares for it. */
export type RecordRangeFilter = Record<string, { gt?: string; gte?: string; lt?: string; lte?: string }>;

/**
 * The query parameters of a records read's filters: `filter[field][op]=value` for a range and `filter[field]=value`
 * for an exact match. One place makes them, so a test can send the same query to the resource server's own parser.
 */
export function recordFilterParams(opts: { filter?: Record<string, string>; range?: RecordRangeFilter }): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [field, ops] of Object.entries(opts.range ?? {})) {
    for (const [op, value] of Object.entries(ops)) {
      if (value !== undefined) {
        params[`filter[${field}][${op}]`] = value;
      }
    }
  }
  for (const [field, value] of Object.entries(opts.filter ?? {})) {
    params[`filter[${field}]`] = value;
  }
  return params;
}
