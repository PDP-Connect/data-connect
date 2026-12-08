// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Backend-aware `ClientEventSubscriptionStore` plus queue/attempt helpers.
 *
 * Two parallel implementations sit behind a single resolver:
 *
 *   - SQLite: uses the registered `referenceQueries.clientEventSubscriptions*`
 *     artifacts via the bounded-statement wrapper in `lib/db.ts`. Methods
 *     return resolved Promises so callers can `await` uniformly.
 *   - Postgres: uses the matching DDL bootstrapped in `postgres-storage.js`
 *     and issues parameterized SQL via `postgresQuery`.
 *
 * `getDefaultClientEventSubscriptionStore()` picks the backend by reading
 * `isPostgresStorageBackend()`. Worker-facing helpers (`listDueQueue`,
 * `claimQueueDelivery`, `finishQueueDelivery`, `listAttemptsForQueue`,
 * `listActiveSubscriptions`) are also backend-aware.
 *
 * Spec: openspec/changes/add-client-event-subscriptions/specs/
 *       reference-implementation-architecture/spec.md
 */

import { randomUUID } from "node:crypto";
import { allowUnboundedReadAcknowledged, exec, getOne, referenceQueries } from "../../lib/db.ts";
import { isNullish } from "../../lib/nullish.ts";
import type {
  ClientEventSubscriptionStore,
  QueuedEventForEnqueue,
  SubscriptionAuthorityKind,
  SubscriptionRow,
  SubscriptionStatus,
} from "../../operations/as-client-event-subscriptions/index.ts";
import { getDb } from "../db.ts";
import { type PersonScope, type SystemScope, requirePersonScope, requireStorageScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";
import { sqlAll } from "./people-store.ts";

export interface QueueRow {
  readonly attempt_count: number;
  readonly callback_url: string;
  readonly enqueued_at: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly next_attempt_at: string;
  readonly payload_json: string;
  readonly queue_id: number;
  readonly secret_text: string;
  readonly status: string;
  readonly subject_id: string;
  readonly subscription_id: string;
  readonly subscription_status: SubscriptionStatus;
  readonly verification_challenge: string | null;
}

export interface AttemptRow {
  readonly attempt_id: number;
  readonly attempted_at: string;
  readonly error: string | null;
  readonly latency_ms: number | null;
  readonly ok: number;
  readonly queue_id: number;
  readonly response_snippet: string | null;
  readonly status_code: number | null;
}

// ---------------------------------------------------------------------------
// SQLite-backed store
// ---------------------------------------------------------------------------

export function createSqliteClientEventSubscriptionStore(): ClientEventSubscriptionStore {
  // The `ClientEventSubscriptionStore` interface declares each method as
  // `Promise<X> | X` so SQLite can stay synchronous while Postgres awaits the
  // driver. Methods below return synchronously; the operation layer awaits
  // everything uniformly.
  return {
    deleteSubscription(scope, id): void {
      exec(referenceQueries.clientEventSubscriptionsDeleteSubscription, [id, requirePersonScope(scope).personId]);
    },
    dropQueuedForSubscription(id): void {
      exec(referenceQueries.clientEventSubscriptionsDropQueuedForSubscription, [id]);
    },
    enqueueEvent(event: QueuedEventForEnqueue): void {
      exec(referenceQueries.clientEventSubscriptionsInsertQueue, [
        event.subscriptionId,
        event.eventId,
        event.eventType,
        event.payloadJson,
        event.enqueuedAt,
        event.nextAttemptAt,
      ]);
    },
    getSubscriptionById(id: string): SubscriptionRow | null {
      return getOne<SubscriptionRow>(referenceQueries.clientEventSubscriptionsGetSubscriptionById, [id]);
    },
    insertSubscription(row: SubscriptionRow): void {
      exec(referenceQueries.clientEventSubscriptionsInsertSubscription, [
        row.subscription_id,
        row.authority_kind,
        row.grant_id,
        row.client_id,
        row.subject_id,
        row.callback_url,
        row.secret_hash,
        row.secret_text,
        row.scope_json,
        row.status,
        row.verification_challenge,
        row.created_at,
        row.updated_at,
      ]);
    },
    listSubscriptionsByClient(clientId: string): SubscriptionRow[] {
      return [
        ...allowUnboundedReadAcknowledged<SubscriptionRow>(
          referenceQueries.clientEventSubscriptionsListSubscriptionsByClient,
          [clientId]
        ),
      ];
    },
    listSubscriptionsByGrant(grantId: string): SubscriptionRow[] {
      return [
        ...allowUnboundedReadAcknowledged<SubscriptionRow>(
          referenceQueries.clientEventSubscriptionsListSubscriptionsByGrant,
          [grantId]
        ),
      ];
    },
    updateSecret(scope, id, secretHash, secretText, updatedAt): void {
      exec(referenceQueries.clientEventSubscriptionsUpdateSecret, [
        secretHash,
        secretText,
        updatedAt,
        id,
        requirePersonScope(scope).personId,
      ]);
    },
    updateStatus(scope, id, status, updatedAt, disabledAt, disabledReason): void {
      getDb()
        .prepare(
          `UPDATE client_event_subscriptions
              SET status = ?, updated_at = ?, disabled_at = ?, disabled_reason = ?
            WHERE subscription_id = ? AND subject_id = ?`
        )
        .run(status, updatedAt, disabledAt, disabledReason, id, requirePersonScope(scope).personId);
    },
  };
}

// ---------------------------------------------------------------------------
// Postgres-backed store
// ---------------------------------------------------------------------------

function pgScopeJsonToText(value: unknown): string {
  // Postgres returns JSONB columns as already-parsed JS objects. Round-trip to
  // text so SubscriptionRow.scope_json remains a string for the operation
  // layer, which parses it on read.
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

function pgPayloadJsonToText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

function pgSubscriptionRow(raw: Record<string, unknown>): SubscriptionRow {
  return {
    authority_kind: (raw.authority_kind ?? "client_grant") as SubscriptionAuthorityKind,
    callback_url: String(raw.callback_url),
    client_id: String(raw.client_id),
    created_at: String(raw.created_at),
    disabled_at: raw.disabled_at === null || raw.disabled_at === undefined ? null : String(raw.disabled_at),
    disabled_reason:
      raw.disabled_reason === null || raw.disabled_reason === undefined ? null : String(raw.disabled_reason),
    grant_id: raw.grant_id === null || raw.grant_id === undefined ? null : String(raw.grant_id),
    scope_json: pgScopeJsonToText(raw.scope_json),
    secret_hash: String(raw.secret_hash),
    secret_text: String(raw.secret_text),
    status: raw.status as SubscriptionStatus,
    subject_id: String(raw.subject_id),
    subscription_id: String(raw.subscription_id),
    updated_at: String(raw.updated_at),
    verification_challenge:
      raw.verification_challenge === null || raw.verification_challenge === undefined
        ? null
        : String(raw.verification_challenge),
  };
}

export function createPostgresClientEventSubscriptionStore(): ClientEventSubscriptionStore {
  return {
    async deleteSubscription(scope, id): Promise<void> {
      await postgresQuery("DELETE FROM client_event_subscriptions WHERE subscription_id = $1 AND subject_id = $2", [
        id,
        requirePersonScope(scope).personId,
      ]);
    },
    async dropQueuedForSubscription(id): Promise<void> {
      await postgresQuery(
        `UPDATE client_event_queue
            SET status = 'dropped'
          WHERE subscription_id = $1
            AND status = 'pending'`,
        [id]
      );
    },
    async enqueueEvent(event: QueuedEventForEnqueue): Promise<void> {
      await postgresQuery(
        `INSERT INTO client_event_queue(
           subscription_id, event_id, event_type, payload_json,
           enqueued_at, next_attempt_at, attempt_count, status
         )
         VALUES($1, $2, $3, $4::jsonb, $5, $6, 0, 'pending')`,
        [event.subscriptionId, event.eventId, event.eventType, event.payloadJson, event.enqueuedAt, event.nextAttemptAt]
      );
    },
    async getSubscriptionById(id: string): Promise<SubscriptionRow | null> {
      const result = await postgresQuery<SubscriptionRow>(
        `SELECT subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
                secret_hash, secret_text, scope_json, status, verification_challenge,
                created_at, updated_at, disabled_at, disabled_reason
           FROM client_event_subscriptions
          WHERE subscription_id = $1`,
        [id]
      );
      if (result.rowCount === 0) {
        return null;
      }
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const row = result.rows[0];
      return row === undefined ? null : pgSubscriptionRow(row as unknown as Record<string, unknown>);
    },
    async insertSubscription(row: SubscriptionRow): Promise<void> {
      await postgresQuery(
        `INSERT INTO client_event_subscriptions(
           subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
           secret_hash, secret_text, scope_json, status, verification_challenge,
           created_at, updated_at
         )
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)`,
        [
          row.subscription_id,
          row.authority_kind,
          row.grant_id,
          row.client_id,
          row.subject_id,
          row.callback_url,
          row.secret_hash,
          row.secret_text,
          row.scope_json,
          row.status,
          row.verification_challenge,
          row.created_at,
          row.updated_at,
        ]
      );
    },
    async listSubscriptionsByClient(clientId: string): Promise<SubscriptionRow[]> {
      const result = await postgresQuery(
        `SELECT subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
                secret_hash, secret_text, scope_json, status, verification_challenge,
                created_at, updated_at, disabled_at, disabled_reason
           FROM client_event_subscriptions
          WHERE client_id = $1
          ORDER BY created_at, subscription_id`,
        [clientId]
      );
      return result.rows.map(pgSubscriptionRow);
    },
    async listSubscriptionsByGrant(grantId: string): Promise<SubscriptionRow[]> {
      const result = await postgresQuery(
        `SELECT subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
                secret_hash, secret_text, scope_json, status, verification_challenge,
                created_at, updated_at, disabled_at, disabled_reason
           FROM client_event_subscriptions
          WHERE grant_id = $1
          ORDER BY created_at, subscription_id`,
        [grantId]
      );
      return result.rows.map(pgSubscriptionRow);
    },
    async updateSecret(scope, id, secretHash, secretText, updatedAt): Promise<void> {
      await postgresQuery(
        `UPDATE client_event_subscriptions
            SET secret_hash = $1,
                secret_text = $2,
                updated_at = $3
          WHERE subscription_id = $4 AND subject_id = $5`,
        [secretHash, secretText, updatedAt, id, requirePersonScope(scope).personId]
      );
    },
    async updateStatus(scope, id, status, updatedAt, disabledAt, disabledReason): Promise<void> {
      await postgresQuery(
        `UPDATE client_event_subscriptions
            SET status = $1,
                updated_at = $2,
                disabled_at = $3,
                disabled_reason = $4
          WHERE subscription_id = $5 AND subject_id = $6`,
        [status, updatedAt, disabledAt, disabledReason, id, requirePersonScope(scope).personId]
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Resolver — pick a store backend based on PDPP_STORAGE_BACKEND.
// ---------------------------------------------------------------------------

let sqliteStoreSingleton: ClientEventSubscriptionStore | null = null;
let postgresStoreSingleton: ClientEventSubscriptionStore | null = null;

export function getDefaultClientEventSubscriptionStore(): ClientEventSubscriptionStore {
  if (isPostgresStorageBackend()) {
    if (!postgresStoreSingleton) {
      postgresStoreSingleton = createPostgresClientEventSubscriptionStore();
    }
    return postgresStoreSingleton;
  }
  if (!sqliteStoreSingleton) {
    sqliteStoreSingleton = createSqliteClientEventSubscriptionStore();
  }
  return sqliteStoreSingleton;
}

/** Reset the cached singletons. Test-only — used between backend swaps. */
export function __resetClientEventSubscriptionStoreForTests(): void {
  sqliteStoreSingleton = null;
  postgresStoreSingleton = null;
}

// ---------------------------------------------------------------------------
// Worker-facing helpers
// ---------------------------------------------------------------------------

export async function listActiveSubscriptions(): Promise<SubscriptionRow[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<SubscriptionRow>(
      `SELECT subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
              secret_hash, secret_text, scope_json, status, verification_challenge,
              created_at, updated_at, disabled_at, disabled_reason
         FROM client_event_subscriptions
        WHERE status = 'active'
        ORDER BY created_at, subscription_id`,
      []
    );
    return result.rows.map((row) => pgSubscriptionRow(row as unknown as Record<string, unknown>));
  }
  return [
    ...allowUnboundedReadAcknowledged<SubscriptionRow>(
      referenceQueries.clientEventSubscriptionsListActiveSubscriptions,
      []
    ),
  ];
}

function pgQueueRow(raw: Record<string, unknown>): QueueRow {
  return {
    attempt_count: Number(raw.attempt_count),
    callback_url: String(raw.callback_url),
    enqueued_at: String(raw.enqueued_at),
    event_id: String(raw.event_id),
    event_type: String(raw.event_type),
    next_attempt_at: String(raw.next_attempt_at),
    payload_json: pgPayloadJsonToText(raw.payload_json),
    queue_id: Number(raw.queue_id),
    secret_text: String(raw.secret_text),
    status: String(raw.status),
    subject_id: String(raw.subject_id),
    subscription_id: String(raw.subscription_id),
    subscription_status: raw.subscription_status as SubscriptionStatus,
    verification_challenge:
      raw.verification_challenge === null || raw.verification_challenge === undefined
        ? null
        : String(raw.verification_challenge),
  };
}

function requireSystemScope(scope: SystemScope): void {
  if (requireStorageScope(scope).kind !== "system") {
    throw new TypeError("a delivery sweep across people takes an install-wide scope");
  }
}

export async function listDueQueue(system: SystemScope, beforeIso: string): Promise<QueueRow[]> {
  requireSystemScope(system);
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<QueueRow>(
      `SELECT q.queue_id,
              q.subscription_id,
              q.event_id,
              q.event_type,
              q.payload_json,
              q.enqueued_at,
              q.next_attempt_at,
              q.attempt_count,
              q.status,
              s.callback_url,
              s.secret_text,
              s.verification_challenge,
              s.status AS subscription_status,
              s.subject_id
         FROM client_event_queue q
         JOIN client_event_subscriptions s ON s.subscription_id = q.subscription_id
        WHERE q.status = 'pending'
          AND q.next_attempt_at <= $1
          AND (q.delivery_claim_until IS NULL OR q.delivery_claim_until <= $1)
        ORDER BY q.next_attempt_at, q.queue_id
        LIMIT 100`,
      [beforeIso]
    );
    return result.rows.map((row) => pgQueueRow(row as unknown as Record<string, unknown>));
  }
  return [
    ...allowUnboundedReadAcknowledged<QueueRow>(referenceQueries.clientEventSubscriptionsClaimDueQueue, [beforeIso, beforeIso]),
  ];
}

// The HTTP transport's DNS and response budgets total 15 seconds. Leave
// time for the queue checks and persistence, and let a restarted worker
// reclaim the row if a process dies before recording the result.
const DELIVERY_CLAIM_MS = 60_000;

export async function claimQueueDelivery(system: SystemScope, row: QueueRow, nowMs: number): Promise<string | null> {
  requireSystemScope(system);
  const claimId = randomUUID();
  const now = new Date(nowMs).toISOString();
  const deadline = new Date(nowMs + DELIVERY_CLAIM_MS).toISOString();
  const [claimed] = await sqlAll<{ queue_id: number }>(
    `UPDATE client_event_queue SET delivery_claim_id = ?, delivery_claim_until = ?
       WHERE queue_id = ? AND subscription_id = ? AND status = 'pending'
         AND attempt_count = ? AND next_attempt_at = ? AND next_attempt_at <= ?
         AND (delivery_claim_until IS NULL OR delivery_claim_until <= ?)
       RETURNING queue_id`,
    [claimId, deadline, row.queue_id, row.subscription_id, row.attempt_count, row.next_attempt_at, now, now]
  );
  return claimed ? claimId : null;
}

type QueueTransition = {
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly status: "pending" | "delivered" | "final_failure" | "dropped";
  readonly lastError: string | null;
  readonly subscriptionStatus?: "active" | "disabled_failure";
  readonly attempt?: {
    readonly statusCode: number | null;
    readonly ok: boolean;
    readonly latencyMs: number | null;
    readonly responseSnippet: string | null;
  };
};

export async function finishQueueDelivery(
  system: SystemScope,
  row: QueueRow,
  claimId: string,
  now: string,
  transition: QueueTransition
): Promise<boolean> {
  requireSystemScope(system);
  const { attempt, attemptCount, nextAttemptAt, status, lastError, subscriptionStatus } = transition;
  const params = [attemptCount, nextAttemptAt, status, lastError, row.queue_id, claimId, now];
  const attemptParams = attempt
    ? [row.queue_id, now, attempt.statusCode, attempt.ok ? 1 : 0, attempt.latencyMs, lastError, attempt.responseSnippet]
    : null;
  const disable = subscriptionStatus === "disabled_failure";
  const subscriptionParams = subscriptionStatus
    ? [subscriptionStatus, now, disable ? now : null, disable ? "delivery_failed" : null,
        row.subscription_id, row.subject_id, row.callback_url, row.subscription_status]
    : null;
  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction(async (client) => {
      if (subscriptionParams) {
        // Removal locks the person before dropping queue rows and deleting the
        // subscription. Take that lock first. Serializing same-subscription
        // transitions before locking queue rows also covers legacy subscriptions
        // without a People row.
        await client.query("SELECT 1 FROM people WHERE subject_id = $1 FOR UPDATE", [row.subject_id]);
        await client.query("SELECT 1 FROM client_event_subscriptions WHERE subscription_id = $1 FOR UPDATE", [row.subscription_id]);
      }
      const updated = await client.query(
        `UPDATE client_event_queue SET attempt_count = $1, next_attempt_at = $2, status = $3, last_error = $4,
           delivery_claim_id = NULL, delivery_claim_until = NULL
         WHERE queue_id = $5 AND status = 'pending' AND delivery_claim_id = $6 AND delivery_claim_until > $7`,
        params
      );
      if (updated.rowCount !== 1) return false;
      if (attemptParams) {
        await client.query(
          `INSERT INTO client_event_attempts(
             queue_id, attempted_at, status_code, ok, latency_ms, error, response_snippet
           ) VALUES($1, $2, $3, $4, $5, $6, $7)`,
          attemptParams
        );
      }
      if (subscriptionParams) {
        const subscription = await client.query(
          `UPDATE client_event_subscriptions AS s
             SET status = $1, updated_at = $2, disabled_at = $3, disabled_reason = $4
           WHERE subscription_id = $5 AND subject_id = $6 AND callback_url = $7 AND status = $8
             AND NOT EXISTS (
               SELECT 1 FROM people p WHERE p.subject_id = s.subject_id
                 AND (p.removed_at IS NOT NULL OR p.paused_at IS NOT NULL)
             )`,
          subscriptionParams
        );
        if (disable && subscription.rowCount === 1) {
          await client.query(
            `UPDATE client_event_queue SET status = 'dropped', delivery_claim_id = NULL, delivery_claim_until = NULL
             WHERE subscription_id = $1 AND status = 'pending'`,
            [row.subscription_id]
          );
        }
      }
      return true;
    });
  }
  const db = getDb();
  return db.transaction(() => {
    const updated = exec(referenceQueries.clientEventSubscriptionsUpdateQueueAttempt, params);
    if (updated.changes !== 1) return false;
    if (attemptParams) exec(referenceQueries.clientEventSubscriptionsInsertAttempt, attemptParams);
    if (subscriptionParams) {
      const subscription = db.prepare(
        `UPDATE client_event_subscriptions AS s
           SET status = ?, updated_at = ?, disabled_at = ?, disabled_reason = ?
         WHERE subscription_id = ? AND subject_id = ? AND callback_url = ? AND status = ?
           AND NOT EXISTS (
             SELECT 1 FROM people p WHERE p.subject_id = s.subject_id
               AND (p.removed_at IS NOT NULL OR p.paused_at IS NOT NULL)
           )`
      ).run(...subscriptionParams);
      if (disable && subscription.changes === 1) {
        db.prepare(
          `UPDATE client_event_queue SET status = 'dropped', delivery_claim_id = NULL, delivery_claim_until = NULL
           WHERE subscription_id = ? AND status = 'pending'`
        ).run(row.subscription_id);
      }
    }
    return true;
  })();
}

// ---------------------------------------------------------------------------
// Operator oversight helpers (reference-only)
// ---------------------------------------------------------------------------
//
// Used by the `ref.client-event-subscriptions.*` operations that back the
// `/_ref/event-subscriptions*` routes. Same backend-aware shape as the
// other helpers above; the operator surface does not get its own resolver.
//
// Spec: openspec/changes/add-client-event-subscription-management/specs/
//       reference-implementation-architecture/spec.md

export interface ListAllSubscriptionsFilters {
  readonly subjectId: string;
  readonly clientId?: string | null;
  readonly grantId?: string | null;
  readonly status?: SubscriptionStatus | null;
}

export interface SubscriptionSummaryRow {
  readonly authority_kind: SubscriptionAuthorityKind;
  readonly callback_url: string;
  readonly client_id: string;
  readonly created_at: string;
  readonly disabled_at: string | null;
  readonly disabled_reason: string | null;
  readonly final_failure_count: number;
  readonly grant_id: string | null;
  readonly last_attempt_ok: number | null;
  readonly last_attempt_status_code: number | null;
  readonly last_attempted_at: string | null;
  readonly pending_queue_count: number;
  readonly scope_json: string;
  readonly status: SubscriptionStatus;
  readonly subject_id: string;
  readonly subscription_id: string;
  readonly updated_at: string;
}

export interface SubscriptionAttemptRow {
  readonly attempt_id: number;
  readonly attempted_at: string;
  readonly error: string | null;
  readonly event_id: string;
  readonly event_type: string;
  readonly latency_ms: number | null;
  readonly ok: number;
  readonly queue_id: number;
  readonly response_snippet: string | null;
  readonly status_code: number | null;
}

export async function listAllSubscriptions(filters: ListAllSubscriptionsFilters): Promise<SubscriptionRow[]> {
  if (!filters.subjectId) throw new Error("Subject required");
  const clientId = filters.clientId ?? null;
  const grantId = filters.grantId ?? null;
  const status = filters.status ?? null;
  const subjectId = filters.subjectId ?? null;
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<SubscriptionRow>(
      `SELECT subscription_id, authority_kind, grant_id, client_id, subject_id, callback_url,
              secret_hash, secret_text, scope_json, status, verification_challenge,
              created_at, updated_at, disabled_at, disabled_reason
         FROM client_event_subscriptions
        WHERE status != 'deleted'
          AND ($1::text IS NULL OR client_id = $1)
          AND ($2::text IS NULL OR grant_id = $2)
          AND ($3::text IS NULL OR status = $3)
          AND ($4::text IS NULL OR subject_id = $4)
        ORDER BY created_at DESC, subscription_id ASC`,
      [clientId, grantId, status, subjectId]
    );
    return result.rows.map((row) => pgSubscriptionRow(row as unknown as Record<string, unknown>));
  }
  return [
    ...allowUnboundedReadAcknowledged<SubscriptionRow>(referenceQueries.clientEventSubscriptionsListAllSubscriptions, [
      clientId,
      clientId,
      grantId,
      grantId,
      status,
      status,
      subjectId,
      subjectId,
    ]),
  ];
}

function pgSummaryRow(raw: Record<string, unknown>): SubscriptionSummaryRow {
  return {
    authority_kind: (raw.authority_kind ?? "client_grant") as SubscriptionAuthorityKind,
    callback_url: String(raw.callback_url),
    client_id: String(raw.client_id),
    created_at: String(raw.created_at),
    disabled_at: raw.disabled_at === null || raw.disabled_at === undefined ? null : String(raw.disabled_at),
    disabled_reason:
      raw.disabled_reason === null || raw.disabled_reason === undefined ? null : String(raw.disabled_reason),
    final_failure_count: Number(raw.final_failure_count ?? 0),
    grant_id: raw.grant_id === null || raw.grant_id === undefined ? null : String(raw.grant_id),
    last_attempt_ok:
      raw.last_attempt_ok === null || raw.last_attempt_ok === undefined ? null : Number(raw.last_attempt_ok),
    last_attempt_status_code:
      raw.last_attempt_status_code === null || raw.last_attempt_status_code === undefined
        ? null
        : Number(raw.last_attempt_status_code),
    last_attempted_at:
      raw.last_attempted_at === null || raw.last_attempted_at === undefined ? null : String(raw.last_attempted_at),
    pending_queue_count: Number(raw.pending_queue_count ?? 0),
    scope_json: pgScopeJsonToText(raw.scope_json),
    status: raw.status as SubscriptionStatus,
    subject_id: String(raw.subject_id),
    subscription_id: String(raw.subscription_id),
    updated_at: String(raw.updated_at),
  };
}

export async function getSubscriptionSummary(scope: PersonScope, subscriptionId: string): Promise<SubscriptionSummaryRow | null> {
  const subjectId = requirePersonScope(scope).personId;
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `SELECT s.subscription_id,
              s.authority_kind,
              s.grant_id,
              s.client_id,
              s.subject_id,
              s.callback_url,
              s.scope_json,
              s.status,
              s.created_at,
              s.updated_at,
              s.disabled_at,
              s.disabled_reason,
              (SELECT COUNT(*) FROM client_event_queue q
                 WHERE q.subscription_id = s.subscription_id
                   AND q.status = 'pending') AS pending_queue_count,
              (SELECT COUNT(*) FROM client_event_queue q
                 WHERE q.subscription_id = s.subscription_id
                   AND q.status = 'final_failure') AS final_failure_count,
              (SELECT a.attempted_at FROM client_event_attempts a
                 JOIN client_event_queue q ON q.queue_id = a.queue_id
                 WHERE q.subscription_id = s.subscription_id
                 ORDER BY a.attempt_id DESC LIMIT 1) AS last_attempted_at,
              (SELECT a.ok FROM client_event_attempts a
                 JOIN client_event_queue q ON q.queue_id = a.queue_id
                 WHERE q.subscription_id = s.subscription_id
                 ORDER BY a.attempt_id DESC LIMIT 1) AS last_attempt_ok,
              (SELECT a.status_code FROM client_event_attempts a
                 JOIN client_event_queue q ON q.queue_id = a.queue_id
                 WHERE q.subscription_id = s.subscription_id
                 ORDER BY a.attempt_id DESC LIMIT 1) AS last_attempt_status_code
         FROM client_event_subscriptions s
        WHERE s.subscription_id = $1
          AND ($2::text IS NULL OR s.subject_id = $2)
          AND s.status != 'deleted'`,
      [subscriptionId, subjectId]
    );
    if (result.rowCount === 0) {
      return null;
    }
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const row = result.rows[0];
    return row === undefined ? null : pgSummaryRow(row);
  }
  return getOne<SubscriptionSummaryRow>(referenceQueries.clientEventSubscriptionsGetSubscriptionSummary, [
    subscriptionId,
    subjectId,
    subjectId,
  ]);
}

export async function listAttemptsForSubscription(
  subscriptionId: string,
  limit: number
): Promise<SubscriptionAttemptRow[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `SELECT a.attempt_id,
              a.queue_id,
              q.event_id,
              q.event_type,
              a.attempted_at,
              a.status_code,
              a.ok,
              a.latency_ms,
              a.error,
              a.response_snippet
         FROM client_event_attempts a
         JOIN client_event_queue q ON q.queue_id = a.queue_id
        WHERE q.subscription_id = $1
        ORDER BY a.attempt_id DESC
        LIMIT $2`,
      [subscriptionId, limit]
    );
    return result.rows.map((raw: Record<string, unknown>) => ({
      attempt_id: Number(raw.attempt_id),
      attempted_at: String(raw.attempted_at),
      error: isNullish(raw.error) ? null : String(raw.error),
      event_id: String(raw.event_id),
      event_type: String(raw.event_type),
      latency_ms: isNullish(raw.latency_ms) ? null : Number(raw.latency_ms),
      ok: Number(raw.ok ?? 0),
      queue_id: Number(raw.queue_id),
      response_snippet: isNullish(raw.response_snippet) ? null : String(raw.response_snippet),
      status_code: isNullish(raw.status_code) ? null : Number(raw.status_code),
    }));
  }
  return [
    ...allowUnboundedReadAcknowledged<SubscriptionAttemptRow>(
      referenceQueries.clientEventSubscriptionsListAttemptsForSubscription,
      [subscriptionId, limit]
    ),
  ];
}

export async function listAttemptsForQueue(queueId: number): Promise<AttemptRow[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `SELECT attempt_id, queue_id, attempted_at, status_code, ok, latency_ms, error, response_snippet
         FROM client_event_attempts
        WHERE queue_id = $1
        ORDER BY attempt_id`,
      [queueId]
    );
    return result.rows.map((raw: Record<string, unknown>) => ({
      attempt_id: Number(raw.attempt_id),
      attempted_at: String(raw.attempted_at),
      error: isNullish(raw.error) ? null : String(raw.error),
      latency_ms: isNullish(raw.latency_ms) ? null : Number(raw.latency_ms),
      ok: Number(raw.ok ?? 0),
      queue_id: Number(raw.queue_id),
      response_snippet: isNullish(raw.response_snippet) ? null : String(raw.response_snippet),
      status_code: isNullish(raw.status_code) ? null : Number(raw.status_code),
    }));
  }
  return [
    ...allowUnboundedReadAcknowledged<AttemptRow>(referenceQueries.clientEventSubscriptionsListAttemptsForQueue, [
      queueId,
    ]),
  ];
}
