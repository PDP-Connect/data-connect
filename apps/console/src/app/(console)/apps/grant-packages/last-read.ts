// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { newestRead } from "../../lib/newest-read.ts";

/**
 * The newest known read among a package's grants, by the same rule Home uses (lib/newest-read.ts): a grant that was
 * never read, a value that is not a date and a time after `now` are not reads, so one unread child or one wrong clock
 * cannot hide a read that happened.
 */
export function newestKnownRead(
  grants: readonly { grant_id: string; last_at: string | null }[],
  childIds: ReadonlySet<string>,
  now: number
): string | null {
  return newestRead(grants.filter((grant) => childIds.has(grant.grant_id)), (grant) => grant.last_at, now)?.at ?? null;
}

/** The newest known read and the one instant it was chosen at, so the page words every time on the page against that same instant. */
export function lastReadSnapshot(
  grants: readonly { grant_id: string; last_at: string | null }[],
  childIds: ReadonlySet<string>
): { lastRead: string | null; now: number } {
  const now = Date.now();
  return { lastRead: newestKnownRead(grants, childIds, now), now };
}
