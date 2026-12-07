// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SNAPSHOT_TTL_MS = 5 * 60 * 1000;

function digest(salt: string, authority: string, query: string): Buffer {
  // Reject cached ranked rows made before index membership changed, regardless of old browse mode.
  return createHash("sha256").update(JSON.stringify(["search-index-content-v1", salt, authority, query])).digest();
}

export function snapshotQueryDigest(authority: string, query: string): string {
  const salt = randomBytes(32).toString("hex");
  return `${salt}:${digest(salt, authority, query).toString("hex")}`;
}

export function snapshotQueryMatches(value: string, authority: string, query: string): boolean {
  if (!/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(value)) return false;
  const [salt, expected] = value.split(":") as [string, string];
  return timingSafeEqual(Buffer.from(expected, "hex"), digest(salt, authority, query));
}
