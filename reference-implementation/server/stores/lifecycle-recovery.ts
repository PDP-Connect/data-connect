// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exec, execReturningOne, getOne, referenceQueries, writeTransaction } from "../../lib/db.ts";
import {
  lifecycleCredentialDigest,
  recordPostgresLifecycleCredential,
  recordSqliteLifecycleCredential,
} from "./grant-lifecycle-credentials.ts";
import { base64UrlSha256, generateToken, PKCE_CODE_VERIFIER_RE } from "../oauth-substrate/primitives.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";

export const LIFECYCLE_RECOVERY_TYPE = "https://pdpp.dev/grant-lifecycle";
const RECOVERY_CODE_TTL_MS = 5 * 60 * 1000;

type RecoverySelection =
  | { readonly kind: "not-recovery" }
  | { readonly kind: "invalid_authorization_details" }
  | { readonly kind: "recovery"; readonly grantIds: readonly string[] };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const distinctGrantIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.length > 0 && ids.every(nonEmpty) && new Set(ids).size === ids.length;

/** Dedicated authorization detail parser; never pass the valid result into ordinary data-grant issuance. */
export function parseLifecycleRecoveryAuthorizationDetails(details: unknown, scope?: unknown): RecoverySelection {
  const entries = Array.isArray(details) ? details : [details];
  if (!entries.some((value) => record(value)?.type === LIFECYCLE_RECOVERY_TYPE)) return { kind: "not-recovery" };
  // authorization_details is a JSON array (RFC 9396); a bare object is malformed.
  const entry = Array.isArray(details) && entries.length === 1 ? record(entries[0]) : undefined;
  if (!entry || !distinctGrantIds(entry.grant_ids) || Object.keys(entry).some((key) => key !== "type" && key !== "grant_ids") ||
    (scope !== undefined && scope !== "")) return { kind: "invalid_authorization_details" };
  return { kind: "recovery", grantIds: [...entry.grant_ids] };
}

interface RecoveryCodeRow {
  readonly subject_id: string;
  readonly client_id: string;
  readonly approval_json: string;
}

export interface FrozenLifecycleRecoveryApproval {
  readonly subjectId: string;
  readonly clientId: string;
  readonly grants: readonly {
    readonly grantId: string;
    readonly source: string;
    readonly purposeCode: string;
    readonly issuedAt: string;
  }[];
}

function verifiedGrantIds(approval: FrozenLifecycleRecoveryApproval): readonly string[] {
  const ids = approval.grants.map((grant) => grant.grantId);
  if (!nonEmpty(approval.subjectId) || !nonEmpty(approval.clientId) || !distinctGrantIds(ids) ||
    approval.grants.some((grant) => !nonEmpty(grant.source) || !nonEmpty(grant.purposeCode) || !Number.isFinite(Date.parse(grant.issuedAt)))) {
    throw new Error("Invalid frozen lifecycle recovery review");
  }
  return ids;
}

function postgresParameters(sql: string): string {
  let index = 0;
  return sql.replaceAll("?", () => `$${++index}`);
}

/**
 * Call only after a registered-client, exact redirect/PKCE and authenticated owner decision has been
 * bound to this immutable, independently read review. Never call from provisional staging or a data grant.
 */
export async function storeApprovedLifecycleRecoveryCode(
  approval: FrozenLifecycleRecoveryApproval,
  redirectUri: string,
  codeChallenge: string,
  nowMs = Date.now(),
): Promise<string> {
  verifiedGrantIds(approval);
  if (!nonEmpty(redirectUri) || !/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge)) {
    throw new Error("Invalid lifecycle recovery ceremony binding");
  }
  const code = `lrc_${generateToken()}`;
  const query = referenceQueries.authGrantLifecycleInsertRecoveryCode;
  const parameters = [
    lifecycleCredentialDigest(code), approval.subjectId, approval.clientId, redirectUri,
    codeChallenge, nowMs + RECOVERY_CODE_TTL_MS, JSON.stringify(approval),
  ];
  if (isPostgresStorageBackend()) {
    await postgresQuery(postgresParameters(query.sql), parameters);
  } else {
    exec(query, parameters);
  }
  return code;
}

function redemptionOf(row: RecoveryCodeRow) {
  const approval = JSON.parse(row.approval_json) as FrozenLifecycleRecoveryApproval;
  if (approval.clientId !== row.client_id || approval.subjectId !== row.subject_id) {
    throw new Error("Lifecycle recovery code and approved authority disagree");
  }
  const grantIds = verifiedGrantIds(approval);
  const token = `lrt_${generateToken()}`;
  return {
    credential: {
      tokenDigest: lifecycleCredentialDigest(token),
      clientId: row.client_id,
      subjectId: row.subject_id,
      grantIds,
      kind: "recovery_token" as const,
    },
    reply: {
      access_token: token,
      token_type: "Bearer" as const,
      authorization_details: [{ type: LIFECYCLE_RECOVERY_TYPE, grant_ids: grantIds }],
    },
  };
}

/**
 * Call only after the normal endpoint authenticates the registered client. Consume once and record
 * coverage in one transaction. The result has no ordinary token, refresh family or grant issuance row.
 */
export async function redeemApprovedLifecycleRecoveryCode(
  args: { readonly code: string; readonly clientId: string; readonly redirectUri: string; readonly codeVerifier: string },
  nowMs = Date.now(),
): Promise<ReturnType<typeof redemptionOf>["reply"] | null> {
  const { code, clientId, redirectUri, codeVerifier } = args;
  if (!code.startsWith("lrc_") || !PKCE_CODE_VERIFIER_RE.test(codeVerifier)) return null;
  const query = referenceQueries.authGrantLifecycleConsumeRecoveryCode;
  const parameters = [nowMs, lifecycleCredentialDigest(code), clientId, redirectUri, base64UrlSha256(codeVerifier), nowMs];
  if (isPostgresStorageBackend()) {
    return withPostgresTransaction(async (tx) => {
      const row = (await tx.query<RecoveryCodeRow>(postgresParameters(query.sql), parameters)).rows[0];
      if (!row) return null;
      const { credential, reply } = redemptionOf(row);
      await recordPostgresLifecycleCredential(tx, credential);
      return reply;
    });
  }
  return writeTransaction(() => {
    if (!getOne<RecoveryCodeRow>(referenceQueries.authGrantLifecycleReadRedeemableRecoveryCode, parameters.slice(1))) return null;
    const row = execReturningOne<RecoveryCodeRow>(query, parameters);
    const { credential, reply } = redemptionOf(row);
    recordSqliteLifecycleCredential(credential);
    return reply;
  });
}
