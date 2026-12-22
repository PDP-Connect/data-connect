// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exec, getMany, MAX_PAGE_LIMIT, referenceQueries } from "../../lib/db.ts";
import { deriveGrantLifecycle } from "../grant-lifecycle.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { nowIso } from "../utc-timestamp.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { lifecycleCredentialDigest } from "./grant-lifecycle-credentials.ts";

type StorageRow = {
  subject_id: string;
  client_id: string;
  token_kind: "access_token" | "refresh_token" | "recovery_token";
  disabled_at: string | null;
  grant_id: string;
  ending: "expired" | "revoked" | null;
  ended_at: string | null;
  instruction_id: string | null;
  accepted_at: string | null;
  effective_at: string | null;
  first_returned_at: string | null;
  receipt_reported_at: string | null;
  completed_reported_at: string | null;
  current_status: string | null;
  expires_at: string | null;
  access_mode: string | null;
  consumed: number | boolean | null;
};

function grantObservation(row: StorageRow, now: number) {
  const recorded = row.ending !== null && row.ended_at !== null && Number.isFinite(Date.parse(row.ended_at));
  const derived = row.current_status === "active" ? deriveGrantLifecycle(row.current_status, row.expires_at, now) : "unknown";
  const readState = recorded ? row.ending : row.ending !== null ? "unknown"
    : derived === "active" || derived === "expired" ? derived : "unknown";
  return {
    grantId: row.grant_id,
    readState: readState ?? "unknown",
    endedAt: recorded ? row.ended_at : readState === "expired" ? row.expires_at : null,
    accessMode: row.access_mode,
    consumed: row.consumed === null ? null : row.consumed === true || row.consumed === 1,
    instruction: row.instruction_id !== null && row.accepted_at !== null ? {
      instructionId: row.instruction_id,
      acceptedAt: row.accepted_at,
      effectiveAt: row.effective_at,
      firstReturnedAt: row.first_returned_at,
      receiptReportedAt: row.receipt_reported_at,
      completedReportedAt: row.completed_reported_at,
    } : undefined,
  };
}

export interface GrantLifecycleCredentialObservation {
  readonly subjectId: string;
  readonly clientId: string;
  readonly tokenKind: StorageRow["token_kind"];
  readonly disabledAt: string | null;
  readonly grants: readonly ReturnType<typeof grantObservation>[];
}

/**
 * Return a digest's owner, client, kind, disablement and complete covered grant observations in one query,
 * or undefined for no binding. Takes lower-case hex SHA-256 only; does not read spendable token rows.
 * A retired token may still identify its grants. This is NOT write authentication, an ordered positive
 * assessment or storage-currency proof. A legacy revoked row without a verifiable ending is unknown;
 * accessMode/consumed are raw facts, not proof of a particular read window.
 */
export async function lookupGrantLifecycleByCredentialDigest(digest: string): Promise<GrantLifecycleCredentialObservation | undefined> {
  if (!/^[0-9a-f]{64}$/u.test(digest)) return undefined;
  const query = referenceQueries.authGrantLifecycleLookupByDigest;
  let rows: readonly StorageRow[];
  if (isPostgresStorageBackend()) {
    const sql = query.sql.replace("= ?", "= $1").replace("LIMIT ?", "LIMIT $2");
    rows = (await postgresQuery<StorageRow>(sql, [digest, MAX_PAGE_LIMIT + 1])).rows;
    if (rows.length > MAX_PAGE_LIMIT) throw new Error("Lifecycle credential coverage exceeds the read bound");
  } else {
    const page = getMany<StorageRow>(query, [digest], { limit: MAX_PAGE_LIMIT });
    if (page.truncated) throw new Error("Lifecycle credential coverage exceeds the read bound");
    rows = page.rows;
  }
  const first = rows[0];
  if (first === undefined) return undefined;
  const now = Date.now();
  return {
    subjectId: first.subject_id,
    clientId: first.client_id,
    tokenKind: first.token_kind,
    disabledAt: first.disabled_at,
    grants: rows.map((row) => grantObservation(row, now)),
  };
}

/** The owner's disable of one token presented as text; a token that is not from this owner's grants changes nothing. */
export async function disableLifecycleTokenForOwner(token: string, owner: PersonScope): Promise<void> {
  const digest = lifecycleCredentialDigest(token);
  const held = await lookupGrantLifecycleByCredentialDigest(digest);
  if (held) {
    await disableCompromisedLifecycleCredential(digest, owner, held.clientId);
  }
}

/** The owner's disable of every token one app has been given so far for one of their grants. */
export async function disableLifecycleTokensOfGrant(grantId: string, clientId: string, owner: PersonScope): Promise<void> {
  const query = referenceQueries.authGrantLifecycleDisableClientGrantCredentials;
  const { personId } = requirePersonScope(owner);
  const parameters = [nowIso(), personId, clientId, grantId, personId, clientId];
  if (isPostgresStorageBackend()) {
    let bind = 0;
    await postgresQuery(query.sql.replaceAll("?", () => `$${++bind}`), parameters);
    return;
  }
  exec(query, parameters);
}

/**
 * Record an explicitly authorized compromise disable, not ordinary token or grant revocation.
 * The caller must establish owner/security authority and verified-current storage before calling.
 * Preserves historical grant coverage and the original disable time, and stores no credential.
 */
export async function disableCompromisedLifecycleCredential(
  digest: string,
  owner: PersonScope,
  clientId: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/u.test(digest)) return false;
  const query = referenceQueries.authGrantLifecycleDisableCompromisedCredential;
  const parameters = [nowIso(), digest, requirePersonScope(owner).personId, clientId];
  if (isPostgresStorageBackend()) {
    let bind = 0;
    const sql = query.sql.replaceAll("?", () => `$${++bind}`);
    const result = await postgresQuery(sql, parameters);
    return result.rowCount === 1;
  }
  return exec(query, parameters).changes === 1;
}
