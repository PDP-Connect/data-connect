// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a thrown error is a sign-in failure, recognised by its code or HTTP status and never by
 * its message text. Client-safe: error boundaries import this.
 */
export function isAuthFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === "owner_session_required" || status === 401;
}
