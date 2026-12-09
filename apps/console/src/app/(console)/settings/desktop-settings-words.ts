// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ReferenceServerUnreachableError } from "../lib/reference-server-unreachable.ts"

/**
 * The sentence shown when a desktop setting could not be changed. A thrown error carries internal text (a
 * server address, a status code), so the screen gets words for the person, never the error's own message.
 */
export function settingFailureWords(err: unknown): string {
  return err instanceof ReferenceServerUnreachableError
    ? "DataConnect could not be reached, so the change was not saved. Try again."
    : "The change could not be saved. Try again."
}

/** The same for a failure the server reports inside a normal reply instead of throwing it. */
export const REPORTED_FAILURE_WORDS = "The change could not be saved. Try again."
