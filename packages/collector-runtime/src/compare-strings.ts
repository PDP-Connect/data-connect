// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * UTF-16 code-unit order: the order `Array.prototype.sort()` uses when no
 * comparator is given. Stated explicitly so sorted output that is persisted or
 * compared byte-for-byte stays stable (unlike `localeCompare`, which varies by
 * locale and ICU version).
 */
export function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}
