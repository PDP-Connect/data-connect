// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";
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

/**
 * Read each of a package's grants by id, a few at a time. `complete` is true only when every id was read and
 * the server returned its grant: a failed read, or a grant the server did not return, makes the answer
 * incomplete, and the caller must not present what was found as the whole answer. Redirects and not-found
 * thrown by Next still escape.
 */
export async function readChildGrants<T extends { grant_id: string }>(
  grantIds: readonly string[],
  read: (grantId: string) => Promise<{ data: readonly T[] }>,
  concurrency = 6
): Promise<{ complete: boolean; grants: T[] }> {
  const ids = [...new Set(grantIds)];
  // Each answer lands in its child's own place, so the order is the order given, not the order of arrival.
  const found: (T | undefined)[] = new Array(ids.length);
  let complete = true;
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const index = next++;
      const grantId = ids[index] as string;
      try {
        const grant = (await read(grantId)).data.find((item) => item.grant_id === grantId);
        if (grant) found[index] = grant;
        else complete = false;
      } catch (error) {
        unstable_rethrow(error);
        complete = false;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  const grants = found.filter((grant): grant is T => grant !== undefined);
  return { complete, grants };
}
