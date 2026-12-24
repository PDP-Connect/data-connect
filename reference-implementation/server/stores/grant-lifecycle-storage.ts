// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { exec, getMany, MAX_PAGE_LIMIT, referenceQueries } from "../../lib/db.ts";
import { deriveGrantLifecycle } from "../grant-lifecycle.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { nowIso } from "../utc-timestamp.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { digestOfAccessTokenId } from "../../lib/access-token-id.ts";
import { storedAccessTokenId } from "./access-token-store.ts";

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

type GrantRow = Omit<StorageRow, "subject_id" | "client_id" | "token_kind" | "disabled_at">;

function grantObservation(row: GrantRow, now: number) {
  const recorded = row.ending !== null && row.ended_at !== null && Number.isFinite(Date.parse(row.ended_at));
  const derived = row.current_status === "active" ? deriveGrantLifecycle(row.current_status, row.expires_at, now) : "unknown";
  const readState: OwnerGrantLifecycle["read_state"] | null = recorded ? row.ending : row.ending !== null ? "unknown"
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
  const digest = digestOfAccessTokenId(await storedAccessTokenId(token));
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

type RetainedReportRow = {
  report_id: string;
  arrived_at: string;
  instruction_id: string;
  reported_at: string;
  retained_until: string;
  retention_basis: string | null;
  retention_scope: string | null;
};

/** The end of a retention in the form the app gave it: a date, an event or condition, or that the end is unknown. */
export type RetainedUntil = { readonly kind: "date" | "event"; readonly value: string } | { readonly kind: "unknown" };

function retainedUntil(reported: string): RetainedUntil {
  if (reported === "unknown") return { kind: "unknown" };
  const event = /^event:\s*(\S.*)$/su.exec(reported)?.[1];
  return event === undefined ? { kind: "date", value: reported } : { kind: "event", value: event };
}

const DELETION_BOUND_MS = 30 * 24 * 60 * 60 * 1000;

/** Who ended a grant before its end date. */
export type GrantEndedBy = "owner" | "client" | "server";

/** Why this server itself ended a grant. */
export type GrantEndedReason = "client_security_changed" | "person_access_ended" | "approval_not_completed";

/** What the server has recorded about one grant's ending and the owner's delete instruction, for that owner to see. */
export interface OwnerGrantLifecycle {
  readonly read_state: "active" | "expired" | "revoked" | "unknown";
  readonly ended_at: string | null;
  /** Who ended the access before its end date, or null when it did not end that way or nobody recorded it. */
  readonly ended_by: GrantEndedBy | null;
  /** Why this server ended it, or null when another party did or nobody recorded why. */
  readonly ended_reason: GrantEndedReason | null;
  /** The recorded answer, if any; a retained deletion instruction always supersedes Keep. */
  readonly disposition?: "keep" | "delete" | null;
  /** The owner's instruction to delete, or null when the owner has given none for this grant. */
  readonly erasure: {
    readonly instruction_id: string;
    readonly requested_at: string;
    readonly effective_at: string | null;
    /** When the app first got the instruction in a lifecycle answer. */
    readonly sent_at: string | null;
    /** Times the app itself reported. Never derived from when a request arrived. */
    readonly receipt_reported_at: string | null;
    readonly completion_reported_at: string | null;
    /** When this server got each report. Null for a report stored before the server kept this. */
    readonly receipt_recorded_at: string | null;
    readonly completion_recorded_at: string | null;
    /** The last day to delete by: 30 days from the receipt the app reported. Null until it reports one. */
    readonly deletion_due_by: string | null;
    /** Data the app says the law makes it keep, as it reported it. */
    readonly exceptions: readonly {
      readonly reported_at: string;
      readonly received_at: string;
      readonly retained_until: RetainedUntil;
      readonly retention_basis: string | null;
      readonly retention_scope: string | null;
    }[];
    readonly latest_stage: "requested" | "sent" | "receipt_reported" | "exception_reported" | "completion_reported";
  } | null;
}

async function manyForOwner<Row extends Record<string, unknown>>(
  query: (typeof referenceQueries)["authGrantLifecycleListForOwner"],
  personId: string,
  ids: readonly string[],
): Promise<readonly Row[]> {
  if (isPostgresStorageBackend()) {
    const sql = query.sql
      .replace("json_each(?) AS asked", "unnest($1::text[]) AS asked(value)")
      .replaceAll("subject_id = ?", "subject_id = $2")
      .replace("LIMIT ?", "LIMIT $3");
    const { rows } = await postgresQuery<Row>(sql, [ids, personId, MAX_PAGE_LIMIT + 1]);
    if (rows.length > MAX_PAGE_LIMIT) throw new Error("Grant lifecycle read exceeds the read bound");
    return rows;
  }
  const owners = query.sql.split("subject_id = ?").slice(1).map(() => personId);
  const page = getMany<Row>(query, [JSON.stringify(ids), ...owners], { limit: MAX_PAGE_LIMIT });
  if (page.truncated) throw new Error("Grant lifecycle read exceeds the read bound");
  return page.rows;
}

/**
 * The recorded ending and deletion stages of the named grants, for the owner they belong to. A grant that is another
 * person's, or that nothing is stored about, is absent from the answer.
 */
export async function readOwnerGrantLifecycles(
  grantIds: readonly string[],
  owner: PersonScope,
): Promise<ReadonlyMap<string, OwnerGrantLifecycle>> {
  const { personId } = requirePersonScope(owner);
  if (grantIds.length === 0) return new Map();
  const rows = await manyForOwner<GrantRow & { ended_by: GrantEndedBy | null; ended_reason: GrantEndedReason | null; owner_kept_at: string | null; receipt_recorded_at: string | null; completed_recorded_at: string | null }>(referenceQueries.authGrantLifecycleListForOwner, personId, grantIds);
  const instructions = rows.flatMap((row) => row.instruction_id ?? []);
  const reports = instructions.length === 0 ? [] : await manyForOwner<RetainedReportRow>(
    referenceQueries.authGrantLifecycleListRetainedReportsForOwner, personId, instructions);
  const now = Date.now();
  return new Map(rows.map((row) => {
    const { readState, endedAt, instruction } = grantObservation(row, now);
    const exceptions = reports.filter((report) => report.instruction_id === instruction?.instructionId).map((report) => ({
      reported_at: report.reported_at,
      received_at: report.arrived_at,
      retained_until: retainedUntil(report.retained_until),
      retention_basis: report.retention_basis,
      retention_scope: report.retention_scope,
    }));
    return [row.grant_id, {
      read_state: readState,
      ended_at: endedAt,
      ended_by: readState === "revoked" ? row.ended_by : null,
      ended_reason: readState === "revoked" ? row.ended_reason : null,
      disposition: instruction !== undefined ? "delete" : row.owner_kept_at ? "keep" : null,
      erasure: instruction === undefined ? null : {
        instruction_id: instruction.instructionId,
        requested_at: instruction.acceptedAt,
        effective_at: instruction.effectiveAt,
        sent_at: instruction.firstReturnedAt,
        receipt_reported_at: instruction.receiptReportedAt,
        completion_reported_at: instruction.completedReportedAt,
        receipt_recorded_at: row.receipt_recorded_at,
        completion_recorded_at: row.completed_recorded_at,
        deletion_due_by: instruction.receiptReportedAt
          ? new Date(Date.parse(instruction.receiptReportedAt) + DELETION_BOUND_MS).toISOString() : null,
        exceptions,
        latest_stage: instruction.completedReportedAt ? "completion_reported" : exceptions.length > 0 ? "exception_reported"
          : instruction.receiptReportedAt ? "receipt_reported" : instruction.firstReturnedAt ? "sent" : "requested",
      },
    }] as const;
  }));
}
