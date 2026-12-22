// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const WHOLE_SECONDS = /^[0-9]+$/;

/** Parse the operator's short OAuth access-token lifetime; no silent fallback for invalid settings. */
export function parseAccessTokenLifetimeSeconds(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 600;
  }
  const seconds = Number(value);
  if (!WHOLE_SECONDS.test(value) || !Number.isInteger(seconds) || seconds < 5 || seconds > 600) {
    throw new Error("PDPP_ACCESS_TOKEN_LIFETIME_SECONDS must be a whole number from 5 to 600 seconds");
  }
  return seconds;
}
