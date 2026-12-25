// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const BEARER = /^bearer +(\S.*)$/i;

/**
 * The credential of an `Authorization: Bearer` header, or null when the header is absent or names another scheme. The
 * scheme name may be in any case, and one or more spaces follow it (RFC 9110 section 11.1, RFC 6750 section 2.1).
 */
export function bearerToken(authorization: unknown): string | null {
  return typeof authorization === "string" ? (BEARER.exec(authorization)?.[1] ?? null) : null;
}
