// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const REJECTED = /\b(invalid|rejected|unauthori[sz]ed|forbidden|denied|not accepted|did not accept|incorrect|wrong|expired|401|403)\b/i;
const MISSING = /\b(required|missing|empty|blank)\b/i;
const NO_PLACE_FOR_SECRETS = /credential key provider|credential storage is not ready/i;
const UNREACHABLE = /\b(failed to fetch|network|timed? ?out|timeout|unreachable|econn|enotfound|503|502|504)\b/i;

/**
 * The words shown for a failed connect step. The server's own message is never shown: it can echo
 * what was typed, including a key. Known causes get an authored sentence; anything else gets one
 * neutral sentence.
 */
export function connectErrorWords(rawMessage: string | null | undefined): string {
  const message = rawMessage ?? "";
  if (NO_PLACE_FOR_SECRETS.test(message)) return "This server cannot save sign-in details yet, because its encryption key is not set up.";
  if (REJECTED.test(message)) return "The service did not accept what was entered. Check it and try again.";
  if (MISSING.test(message)) return "A required field was left empty.";
  if (UNREACHABLE.test(message)) return "DataConnect could not reach the service.";
  return "Something went wrong.";
}

/** Shown when the secure browser has no room for another sign-in window. */
export const SECURE_BROWSER_BUSY = "The secure browser is busy. Try again in a moment.";

/** Said when a browser sign-in is asked for a data source that is set up another way. */
export const SOURCE_NOT_BROWSER_SETUP = "This source does not use browser setup.";

/** The fallback when the server gives no guidance on why saved sign-in details cannot be kept yet. */
export const CREDENTIAL_STORAGE_NOT_READY = "Credential storage is not ready.";

/** Shown when the page cannot reach DataConnect any more. */
export const PAGE_LOST_CONTACT = "This page lost contact with DataConnect.";
