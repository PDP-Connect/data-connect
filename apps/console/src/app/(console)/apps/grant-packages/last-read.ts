// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The newest known read among a package's grants. A grant that was never read has no time, so nulls are dropped
 * before the newest is taken: sorting them in first lets one unread child hide a read another child did make.
 */
export function newestKnownRead(grants: readonly { grant_id: string; last_at: string | null }[], childIds: ReadonlySet<string>): string | null {
  return (
    grants
      .filter((grant) => childIds.has(grant.grant_id))
      .flatMap((grant) => (grant.last_at ? [grant.last_at] : []))
      .sort()
      .at(-1) ?? null
  );
}
