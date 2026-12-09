// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The page for a request from an app this server has no record of: what is wrong, and what to do. */
export const NO_RECORD_REQUEST_LINE =
  "This server has no record of the app that sent this request, so it can’t be approved. Start again from the app.";

/** The only choice that page offers. */
export const NO_RECORD_REQUEST_REMOVE = "Remove this request";

/**
 * Whether the server's answer to Allow says it has no record of the app (`invalid_client`, "Unknown client_id").
 * The answer is kept as it came, for Technical details; this only decides which page the person sees.
 */
export function noRecordOfApp(message: string | undefined): boolean {
  return Boolean(message) && /\binvalid_client\b|\bUnknown client_id\b/i.test(message ?? "");
}
