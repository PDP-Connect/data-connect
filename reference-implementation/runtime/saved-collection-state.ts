// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The position a source saved, or null when it saved none. The store answers with an empty object for a source that
 * has never saved one, and that is a first sync, whoever starts it.
 */
export function savedCollectionState(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
    ? (value as Record<string, unknown>)
    : null;
}
