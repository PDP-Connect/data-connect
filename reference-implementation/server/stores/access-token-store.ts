// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The only place that holds an access token as its client will present it.
 *
 * Everything else, the database included, knows a token by its id (`lib/access-token-id.ts`), which nobody can present.
 * A token waits in this process's memory between its creation and its delivery. When it must be delivered again after a
 * restart, or by another process, it is gone: the client then gets a second token for the same row, an alias, and both
 * work until the row ends.
 */
import { accessTokenIdOf, digestOfAccessTokenId } from "../../lib/access-token-id.ts";
import { exec, getOne, referenceQueries, transaction } from "../../lib/db.ts";
import { generateToken } from "../oauth-substrate/primitives.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";
import { nowIso } from "../utc-timestamp.ts";

/** Bounds memory only. A token dropped from here is delivered as an alias. */
const MAX_HELD = 10_000;
const held = new Map<string, string>();

function hold(tokenId: string, token: string): void {
  held.delete(tokenId);
  held.set(tokenId, token);
  if (held.size > MAX_HELD) {
    for (const oldest of held.keys()) {
      held.delete(oldest);
      break;
    }
  }
}

/** Make an access token and return the id to store. `accessTokenFor` gives the token itself, once the row is committed. */
export function mintAccessTokenId(): string {
  const token = generateToken();
  const tokenId = accessTokenIdOf(token);
  hold(tokenId, token);
  return tokenId;
}

/** Forget every held token, as a restart does. */
export function forgetHeldAccessTokensForTests(): void {
  held.clear();
}

const positional = (sql: string): string => {
  let bind = 0;
  return sql.replaceAll("?", () => `$${++bind}`);
};

/** The token to give to the client this stored token was issued to. Call it after the row is committed. */
export async function accessTokenFor(tokenId: string): Promise<string> {
  const known = held.get(tokenId);
  if (known !== undefined) {
    return known;
  }
  const issuedDigest = digestOfAccessTokenId(tokenId);
  const token = generateToken();
  const digest = digestOfAccessTokenId(accessTokenIdOf(token));
  // The lifecycle records must answer for this token as for the first one, also after the token row is gone.
  const writes = [
    {
      params: [digest, tokenId, nowIso()],
      query: referenceQueries.authAccessTokenAliasesInsert,
    },
    {
      params: [digest, issuedDigest],
      query: referenceQueries.authAccessTokenAliasesCopyLifecycleCredential,
    },
    {
      params: [digest, issuedDigest],
      query: referenceQueries.authAccessTokenAliasesCopyLifecycleCoverage,
    },
  ] as const;
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      for (const { params, query } of writes) {
        await client.query(positional(query.sql), [...params]);
      }
    });
  } else {
    transaction(() => {
      for (const { params, query } of writes) {
        exec(query, [...params]);
      }
    });
  }
  hold(tokenId, token);
  return token;
}

/** The id of the stored token an alias stands for, or null when the presented token is no alias. */
export async function accessTokenIdOfAlias(token: string): Promise<string | null> {
  const params = [digestOfAccessTokenId(accessTokenIdOf(token))];
  const query = referenceQueries.authAccessTokenAliasesGetTokenId;
  const row = isPostgresStorageBackend()
    ? (await postgresQuery<{ token_id: string }>(positional(query.sql), params)).rows[0]
    : getOne<{ token_id: string }>(query, params);
  return row?.token_id ?? null;
}

/** The id of the stored token a presented token stands for. The row may not exist. */
export async function storedAccessTokenId(token: string): Promise<string> {
  return (await accessTokenIdOfAlias(token)) ?? accessTokenIdOf(token);
}
