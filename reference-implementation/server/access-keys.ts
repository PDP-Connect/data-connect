// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The advisory keys that serialize every writer of one grant's or package's tokens and refresh rows (Postgres).
 *
 * A writer that creates, rotates or ends refresh rows or tokens for a grant takes these keys, as transaction advisory
 * locks, before it takes any row lock, and holds them to commit. The order is fixed:
 *
 *   1. the person's key (shared by every such writer; the writers that end all of a person's access take it exclusive)
 *   2. package keys, in key order
 *   3. grant keys, in key order
 *
 * A writer that creates a grant or package takes only the person's key (shared): nobody can name what it creates before
 * it commits, so it needs no grant or package key. The person's key is what a person-wide ending waits on, so such an
 * ending either runs after the creation commits and ends what was created, or runs first and the creator, which checks
 * under the key that the person may still approve, creates nothing.
 *
 * A transaction that holds a grant's key is the only one that can add or change that grant's refresh rows and tokens,
 * so a cascade that holds it reads a set nothing can add to: the first refresh family of a code exchange, or the
 * successor of a rotation, cannot appear after the cascade has looked. The row-lock order that follows is written in
 * `server/auth.ts` above `lockAccessRows`. Model: `docs/formal/access-lock-order/AccessGrantKey.tla`.
 *
 * The key is the 64-bit hash of a prefixed id, so two ids can share a key. That only adds waiting.
 */

/** Runs one statement and returns its rows: a transaction client's `query` or a fence transaction's. */
export type AccessKeyQuery = (sql: string, params: unknown[]) => Promise<readonly Record<string, unknown>[]>;

const KEYS = `SELECT k FROM (SELECT DISTINCT hashtextextended($2::text || x, 0) AS k FROM unnest($1::text[]) AS x) AS keys ORDER BY k`;

async function lockInKeyOrder(
  query: AccessKeyQuery,
  prefix: string,
  ids: readonly string[],
  mode: "exclusive" | "shared" = "exclusive"
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const keys = await query(KEYS, [[...new Set(ids)], prefix]);
  const lock = mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  // One statement per key: `SELECT pg_advisory_xact_lock(k) FROM ..` does not promise the order it locks in.
  for (const row of keys) {
    // biome-ignore lint/performance/noAwaitInLoops: The keys must be taken one at a time, in key order.
    await query(`SELECT ${lock}($1::bigint)`, [row.k]);
  }
}

/** Take the person's key shared (`personKey` names the lock and decides no one's access): the whole of a creator's lock set. */
export async function lockPersonAccessShared(query: AccessKeyQuery, personKey: string): Promise<void> {
  await lockInKeyOrder(query, "access:subject:", [personKey], "shared");
}

/** Take the person's key (shared) and the keys of the packages named, in the fixed order. */
export async function lockPackageKeys(
  query: AccessKeyQuery,
  personKey: string,
  packageIds: readonly string[]
): Promise<void> {
  await lockPersonAccessShared(query, personKey);
  await lockInKeyOrder(query, "access:package:", packageIds);
}

/** Take the grant keys, after `lockPackageKeys` and, for a package, after its members are read under the package key. */
export async function lockGrantKeys(query: AccessKeyQuery, grantIds: readonly string[]): Promise<void> {
  await lockInKeyOrder(query, "access:grant:", grantIds);
}

/** Ending all of a person's access: the person's key exclusive, so no writer of any of their grants runs. */
export async function lockPersonAccessExclusive(query: AccessKeyQuery, personKey: string): Promise<void> {
  await lockInKeyOrder(query, "access:subject:", [personKey]);
}
