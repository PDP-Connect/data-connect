// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
