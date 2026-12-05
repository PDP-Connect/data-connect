// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";

/**
 * The newest known read among a package's grants. A grant that was never read has no time, so nulls are dropped
 * before the newest is taken: sorting them in first lets one unread child hide a read another child did make.
 * Times are compared as instants, not as text: "…:00Z" and "…:00.100Z", or two UTC offsets, do not order as strings.
 * A value that is not a date is not a read time.
 */
export function newestKnownRead(grants: readonly { grant_id: string; last_at: string | null }[], childIds: ReadonlySet<string>): string | null {
  let newest: { at: string; ms: number } | null = null;
  for (const grant of grants) {
    if (!childIds.has(grant.grant_id) || !grant.last_at) continue;
    const ms = Date.parse(grant.last_at);
    if (Number.isNaN(ms)) continue;
    if (!newest || ms > newest.ms) newest = { at: grant.last_at, ms };
  }
  return newest?.at ?? null;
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
