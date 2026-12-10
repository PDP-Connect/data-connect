// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Durable, single-use storage for the console consent handoff. */

import { getDb, runWithSqliteBusyRetry } from "../db.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

export type ConsentChallengeStatus = "accepted" | "expired" | "pending" | "rejected";

/** A marker reserves the native flow. A completed preview also carries its server-resolved decision. */
export interface NativeConsentReview {
  readonly nonce: string;
  readonly decision?: unknown;
}

export interface ConsentChallengeRecord {
  readonly authorizeParams: Record<string, string | null>;
  readonly client: unknown;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly id: string;
  readonly ownerSubjectId: string;
  readonly nativeReview?: NativeConsentReview;
  /**
   * The issuer the client read from discovery: what `resolveIssuer` gave when the authorize request came in.
   * A challenge parked before this was recorded has none.
   */
  readonly issuer?: string;
  /**
   * Whether the client's `resource` was this server's own MCP resource when the authorize request came in, which
   * decides the grant's version. The console decides from loopback, where the answer differs for a public address.
   * A challenge parked before this was recorded has none.
   */
  readonly localMcpResource?: boolean;
  /** Inputs used to resolve the fresh owner-facing model, including client trust. */
  readonly renderModelInputs: unknown;
}

interface ConsentChallengeRow {
  authorization_request_json: unknown;
  client_json: unknown;
  created_at: string;
  expires_at: string;
  id: string;
  owner_subject_id: string;
  render_model_inputs_json: unknown;
}

export interface ConsentChallengeStore {
  consume: (
    scope: PersonScope,
    id: string,
    status: "accepted" | "rejected",
    decisionDigest: string | null,
    now?: number,
    confirmationNonce?: string | null
  ) => Promise<ConsentChallengeRecord | null>;
  create: (scope: PersonScope, record: Omit<ConsentChallengeRecord, "ownerSubjectId">) => Promise<void>;
  /**
   * Marks up to `limit` pending challenges whose window has closed as
   * `expired`, and returns how many it marked. An owner who never came back to
   * an abandoned sign-in never reads or decides the row, so the lazy expiry in
   * `readPending`/`consume` never runs for it; this is the bounded sweep that does.
   */
  expireDue: (now: number, limit: number) => Promise<number>;
  readPending: (scope: PersonScope, id: string, now?: number) => Promise<ConsentChallengeRecord | null>;
  saveNativeReview: (scope: PersonScope, id: string, review: NativeConsentReview, now?: number) => Promise<boolean>;
  /**
   * Returns a challenge this request consumed but could not issue against to
   * `pending`, clearing the decision it never actually authorized.
   *
   * Consumption claims the challenge before minting so two concurrent
   * approvals cannot both issue. When minting then fails — a source revoked at
   * that boundary, say — leaving the row `accepted` would record a decision
   * that produced no grant and answer the owner's honest retry with 404. This
   * restores retryability without weakening single-use: the row only returns
   * to `pending` if it is still `accepted` with the digest this caller wrote,
   * so a challenge some other request has since decided is left alone.
   *
   * Returns true when the row was released.
   */
  release: (
    scope: PersonScope,
    id: string,
    decisionDigest: string | null,
    now?: number
  ) => Promise<boolean>;
}

function iso(now: number): string {
  return new Date(now).toISOString();
}
function json(value: unknown): string {
  return JSON.stringify(value);
}
function parseJson(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

/** What the store keeps beside the caller's render inputs, in the one blob: the only place these names appear. */
interface StoredRenderModelInputs {
  issuer?: unknown;
  localMcpResource?: unknown;
  nativeReview?: NativeConsentReview;
}

function storedRenderModelInputs(record: Pick<ConsentChallengeRecord, "issuer" | "localMcpResource" | "renderModelInputs">): unknown {
  const stored: StoredRenderModelInputs = {
    ...(record.issuer === undefined ? {} : { issuer: record.issuer }),
    ...(record.localMcpResource === undefined ? {} : { localMcpResource: record.localMcpResource }),
  };
  return { ...(record.renderModelInputs as object), ...stored };
}

function rowToRecord(row: ConsentChallengeRow): ConsentChallengeRecord {
  const renderModelInputs = parseJson(row.render_model_inputs_json);
  const { nativeReview, issuer, localMcpResource } = (renderModelInputs ?? {}) as StoredRenderModelInputs;
  return {
    authorizeParams: parseJson(row.authorization_request_json) as Record<string, string | null>,
    client: parseJson(row.client_json),
    createdAt: Date.parse(row.created_at),
    expiresAt: Date.parse(row.expires_at),
    id: row.id,
    ownerSubjectId: row.owner_subject_id,
    renderModelInputs,
    ...(nativeReview ? { nativeReview } : {}),
    ...(typeof issuer === "string" ? { issuer } : {}),
    ...(typeof localMcpResource === "boolean" ? { localMcpResource } : {}),
  };
}

async function expirePending(scope: PersonScope, id: string, now: string): Promise<void> {
  const { personId } = requirePersonScope(scope);
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `UPDATE consent_challenges SET status = 'expired', decided_at = COALESCE(decided_at, $3)
      WHERE id = $1 AND owner_subject_id = $2 AND status = 'pending' AND expires_at <= $3`,
      [id, personId, now]
    );
    return;
  }
  await runWithSqliteBusyRetry(() =>
    getDb()
      .prepare(`UPDATE consent_challenges SET status = 'expired', decided_at = COALESCE(decided_at, ?)
    WHERE id = ? AND owner_subject_id = ? AND status = 'pending' AND expires_at <= ?`)
      .run(now, id, personId, now)
  );
}

export function createConsentChallengeStore(): ConsentChallengeStore {
  return {
    async consume(scope: PersonScope, id, status, decisionDigest, now = Date.now(), confirmationNonce = null) {
      const { personId } = requirePersonScope(scope);
      const nowIso = iso(now);
      await expirePending(scope, id, nowIso);
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery<ConsentChallengeRow>(
          `UPDATE consent_challenges SET status = $3, decision_digest = $4, decided_at = $5
          WHERE id = $1 AND owner_subject_id = $2 AND status = 'pending' AND expires_at > $5
            AND ($3 = 'rejected' OR render_model_inputs_json #>> '{nativeReview,nonce}' IS NOT DISTINCT FROM $6)
          RETURNING id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at`,
          [id, personId, status, decisionDigest, nowIso, confirmationNonce]
        );
        return result.rows[0] ? rowToRecord(result.rows[0]) : null;
      }
      const row = await runWithSqliteBusyRetry(() => {
        const db = getDb();
        const result = db
          .prepare(`UPDATE consent_challenges SET status = ?, decision_digest = ?, decided_at = ?
          WHERE id = ? AND owner_subject_id = ? AND status = 'pending' AND expires_at > ?
            AND (? = 'rejected' OR json_extract(render_model_inputs_json, '$.nativeReview.nonce') IS ?)`)
          .run(status, decisionDigest, nowIso, id, personId, nowIso, status, confirmationNonce);
        return result.changes === 1
          ? (db
              .prepare(`SELECT id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at
          FROM consent_challenges WHERE id = ? AND owner_subject_id = ?`)
              .get(id, personId) as ConsentChallengeRow | undefined)
          : undefined;
      });
      return row ? rowToRecord(row) : null;
    },
    async create(scope: PersonScope, record) {
      const { personId } = requirePersonScope(scope);
      const values = [
        record.id,
        personId,
        json(record.authorizeParams),
        json(record.client),
        json(storedRenderModelInputs(record)),
        iso(record.createdAt),
        iso(record.expiresAt),
      ];
      if (isPostgresStorageBackend()) {
        await postgresQuery(
          `INSERT INTO consent_challenges (id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at)
          VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7)`,
          values
        );
        return;
      }
      await runWithSqliteBusyRetry(() =>
        getDb()
          .prepare(`INSERT INTO consent_challenges (id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(...values)
      );
    },
    async expireDue(now, limit) {
      const nowIso = iso(now);
      // A negative LIMIT means "no limit" in SQLite; a bound that is not a whole count marks nothing.
      const bound = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery(
          `UPDATE consent_challenges SET status = 'expired', decided_at = COALESCE(decided_at, $1)
          WHERE status = 'pending' AND id IN (SELECT id FROM consent_challenges WHERE status = 'pending' AND expires_at <= $1 LIMIT $2)`,
          [nowIso, bound]
        );
        return result.rowCount ?? 0;
      }
      return await runWithSqliteBusyRetry(
        () =>
          getDb()
            .prepare(`UPDATE consent_challenges SET status = 'expired', decided_at = COALESCE(decided_at, ?)
          WHERE id IN (SELECT id FROM consent_challenges WHERE status = 'pending' AND expires_at <= ? LIMIT ?)`)
            .run(nowIso, nowIso, bound).changes
      );
    },
    async readPending(scope: PersonScope, id, now = Date.now()) {
      const { personId } = requirePersonScope(scope);
      const nowIso = iso(now);
      await expirePending(scope, id, nowIso);
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery<ConsentChallengeRow>(
          `SELECT id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at
          FROM consent_challenges WHERE id = $1 AND owner_subject_id = $2 AND status = 'pending'`,
          [id, personId]
        );
        return result.rows[0] ? rowToRecord(result.rows[0]) : null;
      }
      const row = await runWithSqliteBusyRetry(
        () =>
          getDb()
            .prepare(`SELECT id, owner_subject_id, authorization_request_json, client_json, render_model_inputs_json, created_at, expires_at
        FROM consent_challenges WHERE id = ? AND owner_subject_id = ? AND status = 'pending'`)
            .get(id, personId) as ConsentChallengeRow | undefined
      );
      return row ? rowToRecord(row) : null;
    },
    async saveNativeReview(scope: PersonScope, id, review, now = Date.now()) {
      const { personId } = requirePersonScope(scope);
      const serialized = json(review);
      const nowIso = iso(now);
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery(
          `UPDATE consent_challenges
          SET render_model_inputs_json = jsonb_set(render_model_inputs_json, '{nativeReview}', $3::jsonb)
          WHERE id = $1 AND owner_subject_id = $2 AND status = 'pending' AND expires_at > $4`,
          [id, personId, serialized, nowIso]
        );
        return result.rowCount === 1;
      }
      return await runWithSqliteBusyRetry(() => getDb()
        .prepare(`UPDATE consent_challenges
          SET render_model_inputs_json = json_set(render_model_inputs_json, '$.nativeReview', json(?))
          WHERE id = ? AND owner_subject_id = ? AND status = 'pending' AND expires_at > ?`)
        .run(serialized, id, personId, nowIso).changes === 1);
    },
    async release(scope: PersonScope, id, decisionDigest, now = Date.now()) {
      const { personId } = requirePersonScope(scope);
      const nowIso = iso(now);
      // Expiry still wins: a challenge whose window closed while this request
      // was minting stays terminal rather than becoming approvable again.
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery(
          `UPDATE consent_challenges SET status = 'pending', decision_digest = NULL, decided_at = NULL
          WHERE id = $1 AND owner_subject_id = $2 AND status = 'accepted'
            AND decision_digest IS NOT DISTINCT FROM $3 AND expires_at > $4`,
          [id, personId, decisionDigest, nowIso]
        );
        return (result.rowCount ?? 0) === 1;
      }
      const changes = await runWithSqliteBusyRetry(
        () =>
          getDb()
            .prepare(`UPDATE consent_challenges SET status = 'pending', decision_digest = NULL, decided_at = NULL
          WHERE id = ? AND owner_subject_id = ? AND status = 'accepted'
            AND decision_digest IS ? AND expires_at > ?`)
            .run(id, personId, decisionDigest, nowIso).changes
      );
      return changes === 1;
    },
  };
}
