// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shape of a consent request id as minted by the reference server
 * (`generateId("appr")` in reference-implementation/server/auth.ts: the
 * `appr_` prefix plus 8 random bytes as 16 lowercase hex digits). The
 * pattern is anchored, so anything longer or with other characters fails.
 */
const CONNECT_REQUEST_ID = /^appr_[0-9a-f]{16}$/;

export function isConnectRequestId(value: string | null | undefined): value is string {
  return typeof value === "string" && CONNECT_REQUEST_ID.test(value);
}
