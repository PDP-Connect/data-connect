// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const WHOLE_SECONDS = /^[0-9]+$/;

const ONE_TIME_ACCESS_MAX_SECONDS = 24 * 60 * 60;

/** How long one-time access can read: 24 hours, or a shorter time the operator sets; no silent fallback for invalid settings. */
export function parseOneTimeAccessSeconds(value: string | undefined): number {
  if (value === undefined || value === "") {
    return ONE_TIME_ACCESS_MAX_SECONDS;
  }
  const seconds = Number(value);
  if (!WHOLE_SECONDS.test(value) || !Number.isInteger(seconds) || seconds < 5 || seconds > ONE_TIME_ACCESS_MAX_SECONDS) {
    throw new Error("PDPP_ONE_TIME_ACCESS_SECONDS must be a whole number from 5 to 86400 seconds");
  }
  return seconds;
}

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
