// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const nameCollator = new Intl.Collator("en", { numeric: true, sensitivity: "accent" });

/**
 * The one order for a list of names a person reads: "Library 2" before "Library 10", and "alpha" beside "Alpha".
 * Names that differ only by case keep a fixed order (code units), so the result never depends on the input order.
 * Use it for visible names only. Keys, ids and digests keep their own byte order.
 */
export function compareNames(left: string, right: string): number {
  return nameCollator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);
}
