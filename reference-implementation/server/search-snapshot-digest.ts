// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SNAPSHOT_TTL_MS = 5 * 60 * 1000;

function digest(salt: string, authority: string, query: string, browseText: boolean): Buffer {
  return createHash("sha256").update(JSON.stringify(browseText ? [salt, authority, query, "browse-text-v2"] : [salt, authority, query])).digest();
}

export function snapshotQueryDigest(authority: string, query: string, browseText = false): string {
  const salt = randomBytes(32).toString("hex");
  return `${salt}:${digest(salt, authority, query, browseText).toString("hex")}`;
}

export function snapshotQueryMatches(value: string, authority: string, query: string, browseText = false): boolean {
  if (!/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(value)) return false;
  const [salt, expected] = value.split(":") as [string, string];
  return timingSafeEqual(Buffer.from(expected, "hex"), digest(salt, authority, query, browseText));
}
