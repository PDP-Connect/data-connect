// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { exec, referenceQueries } from "../../lib/db.ts";
import type { PostgresTransactionClient } from "../postgres-storage.ts";

export const lifecycleCredentialDigest = (token: string): string => createHash("sha256").update(token).digest("hex");
// Same SHA-256 bytes as the OAuth record; leave that record's base64url encoding unchanged.
export const lifecycleRefreshDigest = (oauthDigest: string): string => Buffer.from(oauthDigest, "base64url").toString("hex");

export interface LifecycleCredential {
  readonly tokenDigest: string;
  readonly subjectId: string;
  readonly clientId: string;
  readonly kind: "access_token" | "refresh_token" | "recovery_token";
  readonly grantIds: readonly string[];
}

function coveredGrantIds(grantIds: readonly string[]): string[] {
  if (grantIds.length === 0) throw new Error("Lifecycle credential has no covered grants");
  return [...new Set(grantIds)].sort();
}

/** Called only from the issuing credential's existing SQLite write transaction. */
export function recordSqliteLifecycleCredential(credential: LifecycleCredential): void {
  const { tokenDigest, subjectId, clientId, kind, grantIds } = credential;
  exec(referenceQueries.authGrantLifecycleInsertCredential, [tokenDigest, subjectId, clientId, kind]);
  for (const grantId of coveredGrantIds(grantIds)) {
    exec(referenceQueries.authGrantLifecycleEnsureGrant, [grantId, subjectId, clientId]);
    exec(referenceQueries.authGrantLifecycleInsertCredentialGrant, [tokenDigest, grantId, subjectId, clientId]);
  }
}

/** Called only with the issuing credential's existing PostgreSQL transaction. */
export async function recordPostgresLifecycleCredential(tx: PostgresTransactionClient, credential: LifecycleCredential): Promise<void> {
  const { tokenDigest, subjectId, clientId, kind, grantIds } = credential;
  await tx.query("INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind) VALUES ($1, $2, $3, $4)", [tokenDigest, subjectId, clientId, kind]);
  await coveredGrantIds(grantIds).reduce<Promise<void>>(async (prior, grantId) => {
    await prior;
    await tx.query(`INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id)
      SELECT grant_id, subject_id, client_id FROM grants WHERE grant_id = $1 AND subject_id = $2 AND client_id = $3
      ON CONFLICT (grant_id) DO NOTHING`, [grantId, subjectId, clientId]);
    await tx.query("INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id) VALUES ($1, $2, $3, $4)", [tokenDigest, grantId, subjectId, clientId]);
  }, Promise.resolve());
}
