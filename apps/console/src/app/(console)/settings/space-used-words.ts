// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDateWithYear } from "@pdpp/display/date-words";

/** No current size is known. This does not mean a measurement is running. */
export const NOT_MEASURED_YET = "Not measured yet";

const MEGABYTE = 1_000_000;
const GIGABYTE = 1_000_000_000;
const TERABYTE = 1_000_000_000_000;
const decimalUnit = (unit: "megabyte" | "gigabyte" | "terabyte") =>
  new Intl.NumberFormat("en", { maximumFractionDigits: 1, style: "unit", unit, unitDisplay: "short" });
const IN_MEGABYTES = decimalUnit("megabyte");
const IN_GIGABYTES = decimalUnit("gigabyte");
const IN_TERABYTES = decimalUnit("terabyte");

/**
 * A known amount of space: nothing, less than a megabyte, then MB, GB or TB with one decimal only below ten.
 * Decimal units, as file managers and the overview's "Retained" figure use. The one rule for People and Storage.
 */
export function spaceWords(bytes: number): string {
  if (bytes <= 0) {
    return "Nothing stored yet";
  }
  if (bytes < MEGABYTE) {
    return "Less than 1 MB";
  }
  // At 999.5 of a unit, rounding whole would display 1,000: switch to the larger unit.
  const [unitBytes, words]: readonly [number, Intl.NumberFormat] =
    bytes < 999.5 * MEGABYTE
      ? [MEGABYTE, IN_MEGABYTES]
      : bytes < 999.5 * GIGABYTE
        ? [GIGABYTE, IN_GIGABYTES]
        : [TERABYTE, IN_TERABYTES];
  // At 9.95, rounding to tenths would reach ten. Compare integer byte thresholds before dividing.
  const stepsPerUnit = bytes < (unitBytes / 100) * 995 ? 10 : 1;
  const rounded = Math.round(bytes / (unitBytes / stepsPerUnit)) / stepsPerUnit;
  return words.format(rounded);
}

/** Space is a shared fact; attach a date only when it is supplied by the measurement snapshot. */
export function spaceUsedWords(bytes: number | null, measuredAt?: string): string {
  if (bytes === null) return NOT_MEASURED_YET;
  const date = measuredAt === undefined ? Number.NaN : Date.parse(measuredAt);
  const value = spaceWords(bytes);
  if (!Number.isFinite(date) || bytes === 0) return value;
  const day = personDateWithYear(new Date(date).toISOString().slice(0, 10), "en", false);
  return `${value} · measured ${day}`;
}
