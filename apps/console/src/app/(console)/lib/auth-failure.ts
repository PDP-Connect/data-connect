// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a thrown error is a sign-in failure, recognised by its code or HTTP status and never by
 * its message text. Client-safe: error boundaries import this.
 *
 * Server reads never rely on this: they redirect to sign-in before anything throws (verify-session.ts,
 * ref-client.ts; pinned by lib/signed-out-redirect.behavior.test.ts), because a production build strips
 * everything but the digest from an error that reaches a boundary. This covers errors thrown in the
 * browser, where the object is still whole.
 */
export function isAuthFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return code === "owner_session_required" || status === 401;
}
