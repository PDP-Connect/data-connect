// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Said where a size has never been worked out yet. A size being recounted shows its last value instead. */
export const WORKING_OUT_THE_SIZE = "Working out the size";

const MEGABYTE = 1_000_000;
const GIGABYTE = 1_000_000_000;
const oneDecimal = (unit: "megabyte" | "gigabyte") =>
  new Intl.NumberFormat("en", { maximumFractionDigits: 1, minimumFractionDigits: 1, style: "unit", unit, unitDisplay: "short" });
const IN_MEGABYTES = oneDecimal("megabyte");
const IN_GIGABYTES = oneDecimal("gigabyte");

/**
 * A known amount of space in units a person reads: nothing, less than a megabyte, then MB or GB with one decimal.
 * Decimal units, as file managers and the overview's "Retained" figure use. The one rule for People and Storage.
 */
export function spaceWords(bytes: number): string {
  if (bytes <= 0) {
    return "Nothing stored yet";
  }
  if (bytes < MEGABYTE) {
    return "Less than 1 MB";
  }
  // Round first, so 999.96 MB reads "1.0 GB", not "1,000.0 MB".
  const megabytes = Math.round(bytes / (MEGABYTE / 10)) / 10;
  return megabytes < 1000 ? IN_MEGABYTES.format(megabytes) : IN_GIGABYTES.format(bytes / GIGABYTE);
}

/** Space used, as Storage says it: the size, or that it is still being worked out. Never a dash. */
export function spaceUsedWords(bytes: number | null): string {
  return bytes === null ? WORKING_OUT_THE_SIZE : spaceWords(bytes);
}
