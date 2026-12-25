// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * JavaScript reads the JSON number 1234567890123456789 as 1234567890123456800. A record that holds such a number is
 * refused, so that a wrong number is never stored. Only whole numbers count: a decimal is an approximation already.
 */

/** The rejection code of a record that holds such a number. */
export const WHOLE_NUMBER_NOT_EXACT = "whole_number_not_exact";

const LONG_DIGITS = /\d{16}/;
const WHOLE_NUMBER = /^-?\d{16,}$/;

// Writes a number back exactly as it was read.
const { rawJSON } = JSON as unknown as { rawJSON: (text: string) => unknown };

/** The text JavaScript writes for a number, without an exponent: "1.5e+21" is "1500000000000000000000". */
function withoutExponent(written: string): string {
  const [mantissa = "", exponent] = written.split("e+");
  if (exponent === undefined) {
    return written;
  }
  const [whole = "", decimals = ""] = mantissa.split(".");
  return `${whole}${decimals.padEnd(Number(exponent), "0")}`;
}

function changesWhenRead(source: string): boolean {
  return WHOLE_NUMBER.test(source) && withoutExponent(String(Number(source))) !== source;
}

/**
 * The parsed text, with each whole number kept as written when it is written back to JSON; or null when plain
 * `JSON.parse` changes no whole number (the usual case, decided without a second parse).
 */
export function parseIfDigitsWouldChange(json: string): unknown | null {
  if (!LONG_DIGITS.test(json)) {
    return null;
  }
  let changed = false;
  const exact = JSON.parse(json, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number" || !context?.source || !changesWhenRead(context.source)) {
      return value;
    }
    changed = true;
    return rawJSON(context.source);
  });
  return changed ? exact : null;
}
