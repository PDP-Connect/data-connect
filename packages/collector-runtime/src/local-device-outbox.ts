// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { StatementSync } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import type { HeartbeatReadingDiagnostics, TerminalCoverageFact } from "./local-device-client.ts";
import type { RecordDeliveryDigests } from "./local-device-envelope.ts";
import { hashCanonicalJson, recordDeliveryDigests } from "./local-device-envelope.ts";

const CURRENT_SCHEMA_VERSION = 7;
type OutboxMigrationV3FaultPoint = "after_copy";
let outboxMigrationV3FaultHook: ((point: OutboxMigrationV3FaultPoint) => void) | null = null;

export function __setOutboxMigrationV3FaultHookForTest(
  hook: ((point: OutboxMigrationV3FaultPoint) => void) | null
): void {
  outboxMigrationV3FaultHook = hook;
}

export function assertSupportedOutboxSchemaVersion(version: number, supportedVersion: number): void {
  if (version > supportedVersion) {
    throw new Error(`local outbox schema version ${version} is newer than supported version ${supportedVersion}`);
  }
}

/**
 * Max bound parameters to put in a single `... IN (?, ?, …)` statement.
 *
 * SQLite caps host parameters per prepared statement (commonly 32,766 in
 * recent builds; `node:sqlite` rejects ≥ 32,767 with "too many SQL
 * variables"). A bulk prune/requeue over the live 169k-row outbox would blow
 * past that as one statement. 500 is far below every build's ceiling, keeps
 * each statement small, and still drains a 169k-row backlog in ~340 chunks
 * inside one transaction.
 */
const SQLITE_IN_CLAUSE_CHUNK = 500;

export type LocalDeviceOutboxKind = "record_batch" | "checkpoint" | "terminal_run_commit" | "gap" | "blob_upload";
export type LocalDeviceOutboxStatus = "ready" | "leased" | "succeeded" | "dead_letter";

export interface LocalDeviceOutboxItem {
  acknowledged_at: string | null;
  attempt_count: number;
  body_hash: string;
  created_at: string;
  id: string;
  insert_order: number;
  kind: LocalDeviceOutboxKind;
  last_error: string | null;
  lease_epoch: number;
  lease_holder: string | null;
  lease_until: string | null;
  next_attempt_at: string;
  payload: unknown;
  source_instance_id: string;
  status: LocalDeviceOutboxStatus;
  updated_at: string;
}

export interface LocalDeviceOutboxSummary {
  deadLetter: number;
  leased: number;
  oldestReadyAt: string | null;
  /**
   * `MIN(created_at)` over `ready` rows that have actually failed at least
   * once (`attempt_count > 0`) — evidence a retry is genuinely happening,
   * not just that a row is queued. Distinct from `oldestReadyAt`, which
   * includes a freshly-enqueued row from a large healthy first drain that
   * has never failed; that row can be hours old under a slow but
   * progressing multi-GB import and must never read as a stuck retry.
   * `null` when no ready row has ever failed.
   */
  oldestRetryingAt: string | null;
  ready: number;
  retrying: number;
  staleLeases: number;
  succeeded: number;
  total: number;
}

interface LocalDeviceOutboxRow {
  acknowledged_at: string | null;
  attempt_count: number;
  body_hash: string;
  created_at: string;
  id: string;
  insert_order: number;
  kind: LocalDeviceOutboxKind;
  last_error: string | null;
  lease_epoch: number;
  lease_holder: string | null;
  lease_until: string | null;
  next_attempt_at: string;
  payload_json: string;
  source_instance_id: string;
  status: LocalDeviceOutboxStatus;
  updated_at: string;
}

export interface LocalDeviceOutboxOptions {
  clock?: () => Date;
  path: string;
}

export interface LocalDeviceOutboxEnqueueInput {
  id: string;
  kind: LocalDeviceOutboxKind;
  nextAttemptAt?: Date;
  payload: unknown;
  sourceInstanceId: string;
}

export interface BuildLocalDeviceOutboxIdInput {
  kind: LocalDeviceOutboxKind;
  parts: readonly unknown[];
  sourceInstanceId: string;
}

export interface LocalDeviceOutboxClaimInput {
  excludeKinds?: readonly LocalDeviceOutboxKind[];
  holder: string;
  leaseMs: number;
  limit?: number;
  sourceInstanceId?: string;
}

export interface LocalDeviceOutboxLeaseInput {
  holder: string;
  id: string;
  leaseEpoch: number;
}

/** What the server acknowledged for a terminal run record: its run order and commit revision. */
export interface TerminalRunAck {
  /** The commit revision the server recorded the run at; null when the server did not say. */
  readonly collectionRevision: number | null;
  readonly runId: string;
  /** The sequence the server issued at run start; null for a run without one, or an older server. */
  readonly runSequence: number | null;
  /** The storage epoch the server recorded the run in; null when the server did not say. */
  readonly storageEpoch: number | null;
}

/** What the latest acknowledged receipt is a fact about. */
export interface TerminalCoverageReceiptAsOf {
  readonly acknowledgedAt: string;
  readonly collectionRevision: number;
  readonly runId: string;
  readonly runSequence: number;
  readonly storageEpoch: number;
}

export interface LocalDeviceOutboxFailInput extends LocalDeviceOutboxLeaseInput {
  /** False when the refusal says nothing about the row, so it is no failed attempt. Default true. */
  countsAttempt?: boolean;
  error: string;
  retryBackoffMs: number;
}

export interface LocalDeviceOutboxDeadLetterInput extends LocalDeviceOutboxLeaseInput {
  error: string;
}

export interface LocalDeviceOutboxRenewInput extends LocalDeviceOutboxLeaseInput {
  leaseMs: number;
}

export interface LocalDeviceOutboxRequeueDeadLettersInput {
  dryRun?: boolean;
  errorClassPattern?: RegExp;
  kind?: LocalDeviceOutboxKind;
  limit?: number;
  sourceInstanceId?: string;
}

export interface LocalDeviceOutboxRequeueDeadLettersResult {
  matched: number;
  requeued: number;
}

export interface LocalDeviceOutboxTerminalCommitSupersessionInput {
  collectionBoundary: string;
  connectorId: string;
  connectorInstanceId: string;
  replacementId: string;
  sourceInstanceId: string;
}

/**
 * Input for {@link LocalDeviceOutbox.pruneSent}.
 *
 * At least one of `olderThanIso` or `keepCount` must be supplied so the
 * prune is always bounded. Supplying both is valid: rows must satisfy
 * BOTH predicates to be pruned (i.e. they are ANDed).
 */
export interface LocalDeviceOutboxPruneSentInput {
  /**
   * Dry-run by default: compute and return the match count without deleting.
   * Pass `false` to actually delete (caller must backup the DB first).
   */
  dryRun?: boolean;
  /** Also cap the stored payload bytes of eligible recent rows. Requires `keepCount`. */
  keepBytes?: number;
  /**
   * Keep only the most-recent `keepCount` succeeded rows per
   * `source_instance_id`, deleting all older ones. This bounds the
   * maximum retained-sent row count regardless of run history length.
   *
   * Must be a non-negative safe integer.
   */
  keepCount?: number;
  /** Leave rows that hold a record the server never took. */
  keepSetAside?: boolean;
  /**
   * Delete succeeded rows whose `acknowledged_at` (falling back to
   * `updated_at`) is strictly before this ISO timestamp. A value of
   * `now - 30 days` implements a 30-day retention window.
   */
  olderThanIso?: string;
  /** When supplied, scope the prune to this source instance only. */
  sourceInstanceId?: string;
}

export interface LocalDeviceOutboxPruneSentResult {
  /** Number of succeeded rows that matched the prune predicate. */
  matched: number;
  /** Number of rows actually deleted (0 when `dryRun` is true). */
  pruned: number;
}

/**
 * On-disk page accounting for {@link LocalDeviceOutbox.compact}.
 *
 * `pruneSent` deletes rows but the SQLite file never shrinks on its own —
 * the database is created with `auto_vacuum = NONE` (the default), so deleted
 * rows leave free pages on the freelist that are reused for future inserts but
 * never returned to the filesystem. A 35 GB outbox whose rows were all pruned
 * stays a 35 GB file of mostly-free pages. These numbers let an operator (or a
 * dry-run) see exactly how much disk a `VACUUM` would return before running it.
 */
export interface LocalDeviceOutboxPageStats {
  /** Pages currently on the freelist (reusable but not returned to the OS). */
  freelistPages: number;
  /** Total pages allocated to the database file. */
  pageCount: number;
  /** Bytes per page (the `page_size` pragma). */
  pageSizeBytes: number;
  /**
   * Bytes a `VACUUM` would return to the filesystem, estimated as
   * `freelistPages * pageSizeBytes`. This is the freelist a rebuild drops; the
   * post-`VACUUM` file is bounded below by the live (non-free) pages.
   */
  reclaimableBytes: number;
}

export interface LocalDeviceOutboxCompactResult {
  /** Page accounting after the rebuild (freelist is ~0 on success). */
  after: LocalDeviceOutboxPageStats;
  /** Page accounting before the rebuild. */
  before: LocalDeviceOutboxPageStats;
  /**
   * Bytes actually returned to the filesystem, measured as the drop in
   * allocated file pages: `(before.pageCount - after.pageCount) *
   * pageSizeBytes`. Never negative.
   */
  reclaimedBytes: number;
}

export interface LocalDeviceOutboxDeadLetterErrorClass {
  /** Count of dead-letter rows whose `last_error` collapses to this class. */
  count: number;
  /**
   * Stable, redacted error class. Derived from the row's `last_error` first
   * line with filesystem paths, credential markers, OTP-shaped digits, long
   * opaque tokens, and volatile ids/numbers scrubbed so structurally
   * identical failures group together. Never contains payloads, tokens,
   * cookies, or host paths.
   */
  error_class: string;
}

export interface LocalDeviceOutboxDeadLetterErrorSummary {
  /** Total dead-letter rows considered (after the optional source scope). */
  dead_letter_count: number;
  /** Dead-letter rows whose `last_error` was null/empty (uncategorized). */
  null_error_count: number;
  /** Top error classes by count, descending, truncated to `limit`. */
  top_classes: LocalDeviceOutboxDeadLetterErrorClass[];
}

export interface LocalDeviceOutboxDeadLetterErrorSummaryInput {
  /** Max distinct classes to return (default 5). */
  limit?: number;
  sourceInstanceId?: string;
}

/**
 * What this queue file knows about a record the connector has just read:
 *
 * - `new`: no batch had this record yet.
 * - `changed`: the server's last acknowledged content is other content, or a
 *   newer batch with this record is still waiting.
 * - `changed_after_delete`: the same, and a delete of this record was
 *   acknowledged before that.
 * - `same`: the server's last acknowledged content is this content.
 */
export type RecordDeliveryStatus = "changed" | "changed_after_delete" | "new" | "same";

/**
 * Whether the server is the one the delivered records went to. `unverified`:
 * it could not say, so nothing may be passed by on the strength of them.
 */
export type DeliveryDestination = "same" | "moved" | "unverified";

/** Where the server put a run at its start: the run's number, and the storage epoch the number belongs to. */
export interface RunStartPlace {
  runSequence: number;
  storageEpoch: number;
}

/** Starts `last_error` of an acknowledged row that still holds a record the server never took. */
const SET_ASIDE_MARK = "set aside:";
/** Begins the `last_error` of a row that waits because the server named a time to wait. The next run reads it back. */
export const SERVER_PAUSE_MARK = "the server asked to wait: ";

/**
 * Starts the `last_error` of an upload whose spooled file could not be looked
 * up. Such a row may wait for a long time, so nothing else waits for it.
 */
export const UNREADABLE_UPLOAD_MARK = "the file to upload cannot be read: ";
const NOT_WAITING_ON_UNREADABLE_UPLOAD = `substr(COALESCE(last_error, ''), 1, ${UNREADABLE_UPLOAD_MARK.length}) != '${UNREADABLE_UPLOAD_MARK}'`;

/** The id of the state change that a queued part belongs to; NULL for every other row. */
const STATE_CHANGE_ID = "(CASE WHEN kind = 'checkpoint' THEN json_extract(payload_json, '$.changes.id') END)";

export class LocalDeviceOutbox {
  readonly #clock: () => Date;
  readonly #db: DatabaseSync;
  #selectDelivered: StatementSync | null = null;

  constructor(options: LocalDeviceOutboxOptions) {
    this.#clock = options.clock ?? (() => new Date());
    if (options.path !== ":memory:") {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.#db = new DatabaseSync(options.path);
    try {
      this.#initialize();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  enqueue(input: LocalDeviceOutboxEnqueueInput): LocalDeviceOutboxItem {
    const now = this.#now();
    const payloadJson = JSON.stringify(input.payload);
    const bodyHash = hashCanonicalJson(input.payload);
    const existing = this.get(input.id);
    if (existing) {
      if (
        existing.body_hash !== bodyHash ||
        existing.kind !== input.kind ||
        existing.source_instance_id !== input.sourceInstanceId
      ) {
        throw Object.assign(new Error(`local outbox id collision with different payload: ${input.id}`), {
          // A stable code, so a caller that must not repeat the message (see BlobCaptureError) can still name the cause.
          code: "LOCAL_OUTBOX_ID_COLLISION",
        });
      }
      return existing;
    }
    const row: LocalDeviceOutboxRow = {
      acknowledged_at: null,
      attempt_count: 0,
      body_hash: bodyHash,
      created_at: now,
      id: input.id,
      insert_order: 0,
      kind: input.kind,
      last_error: null,
      lease_epoch: 0,
      lease_holder: null,
      lease_until: null,
      next_attempt_at: (input.nextAttemptAt ?? this.#clock()).toISOString(),
      payload_json: payloadJson,
      source_instance_id: input.sourceInstanceId,
      status: "ready",
      updated_at: now,
    };
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#insertRow(row);
      this.#indexObservedStreams(row.id, row.source_instance_id, row.kind, input.payload);
      if (row.kind === "record_batch") {
        this.#markRecordsWaiting(row.source_instance_id, row.id, input.payload);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    const inserted = this.get(row.id);
    if (!inserted) {
      throw new Error(`local outbox insert disappeared before readback: ${row.id}`);
    }
    return inserted;
  }

  #insertRow(row: LocalDeviceOutboxRow): void {
    this.#db
      .prepare(
        `INSERT INTO local_device_outbox (
          id,
          source_instance_id,
          kind,
          status,
          payload_json,
          body_hash,
          attempt_count,
          next_attempt_at,
          lease_holder,
          lease_epoch,
          lease_until,
          last_error,
          acknowledged_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.source_instance_id,
        row.kind,
        row.status,
        row.payload_json,
        row.body_hash,
        row.attempt_count,
        row.next_attempt_at,
        row.lease_holder,
        row.lease_epoch,
        row.lease_until,
        row.last_error,
        row.acknowledged_at,
        row.created_at,
        row.updated_at
      );
  }

  /**
   * Record the distinct stream names a `record_batch` row carries into the
   * payload-light observed-stream index.
   *
   * Reads `$.records[*].stream` from the in-memory payload we already have
   * (no extra DB read) and inserts one `(outbox_id, source_instance_id,
   * stream)` row per distinct stream. The index stores no
   * record bodies, ids, or counts beyond stream membership; the live
   * dead-letter exclusion is applied at query time by joining the row's
   * current status, so a later dead-letter transition needs no index update.
   * Non-`record_batch` kinds carry no records stream and are skipped. A
   * record batch that carries no records gets a single sentinel entry so it
   * still counts as indexed (never mistaken for a legacy unindexed row).
   */
  #indexObservedStreams(
    outboxId: string,
    sourceInstanceId: string,
    kind: LocalDeviceOutboxKind,
    payload: unknown
  ): void {
    if (kind !== "record_batch") {
      return;
    }
    this.#backfillObservedStreamIndex(outboxId, sourceInstanceId, distinctRecordStreams(payload));
  }

  claimReady(input: LocalDeviceOutboxClaimInput): LocalDeviceOutboxItem[] {
    const now = this.#now();
    const leaseUntil = new Date(this.#clock().getTime() + input.leaseMs).toISOString();
    const limit = Math.max(1, input.limit ?? 1);
    const candidates = this.#selectReady(input.sourceInstanceId, now, limit, input.excludeKinds);
    const claimed: LocalDeviceOutboxItem[] = [];
    for (const candidate of candidates) {
      const nextEpoch = candidate.lease_epoch + 1;
      const result = this.#db
        .prepare(
          `UPDATE local_device_outbox
             SET status = 'leased',
                 lease_holder = ?,
                 lease_epoch = ?,
                 lease_until = ?,
                 updated_at = ?
           WHERE id = ?
             AND status = 'ready'`
        )
        .run(input.holder, nextEpoch, leaseUntil, now, candidate.id);
      if (result.changes !== 1) {
        continue;
      }
      const next = this.get(candidate.id);
      if (next) {
        claimed.push(next);
      }
    }
    return claimed;
  }

  peekReady(input: { sourceInstanceId?: string } = {}): LocalDeviceOutboxItem | null {
    const [candidate] = this.#selectReady(input.sourceInstanceId, this.#now(), 1);
    return candidate ? rowToItem(candidate) : null;
  }

  nextRetryTime(input: { sourceInstanceId?: string } = {}): string | null {
    const now = this.#now();
    const query = input.sourceInstanceId
      ? `SELECT MIN(next_attempt_at) as next_time FROM local_device_outbox
         WHERE source_instance_id = ? AND status = 'ready' AND next_attempt_at > ? AND ${NOT_WAITING_ON_UNREADABLE_UPLOAD}`
      : `SELECT MIN(next_attempt_at) as next_time FROM local_device_outbox
         WHERE status = 'ready' AND next_attempt_at > ? AND ${NOT_WAITING_ON_UNREADABLE_UPLOAD}`;
    const row = input.sourceInstanceId
      ? this.#db.prepare(query).get(input.sourceInstanceId, now)
      : this.#db.prepare(query).get(now);
    if (!isRecord(row) || typeof row.next_time !== "string" || !row.next_time) {
      return null;
    }
    return row.next_time;
  }

  /** Until when a server asked this source to wait, as kept with the rows it refused; null when it did not. */
  serverPauseEndsAt(sourceInstanceId: string): string | null {
    const row = this.#db
      .prepare(
        `SELECT MAX(next_attempt_at) AS ends_at FROM local_device_outbox
         WHERE source_instance_id = ? AND status = 'ready' AND next_attempt_at > ?
           AND substr(last_error, 1, ${SERVER_PAUSE_MARK.length}) = ?`
      )
      .get(sourceInstanceId, this.#now(), SERVER_PAUSE_MARK);
    return isRecord(row) && typeof row.ends_at === "string" ? row.ends_at : null;
  }

  acknowledge(
    input: LocalDeviceOutboxLeaseInput & {
      /** Records of this batch that the server kept as refused instead of storing. */
      readonly recordsRefused?: number;
      /** Records of this batch that were given up: the server never took them, and the row still holds them. */
      readonly recordsSetAside?: number;
      readonly terminalAck?: TerminalRunAck;
    }
  ): void {
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `UPDATE local_device_outbox
           SET status = 'succeeded',
               acknowledged_at = ?,
               lease_holder = NULL,
               lease_until = NULL,
               updated_at = ?
         WHERE id = ?
           AND status = 'leased'
           AND lease_holder = ?
           AND lease_epoch = ?
           AND lease_until > ?`
        )
        .run(now, now, input.id, input.holder, input.leaseEpoch, now);
      assertOneChange(Number(result.changes), `local outbox lease not current for acknowledge: ${input.id}`);
      if ((input.recordsSetAside ?? 0) > 0) {
        this.#db
          .prepare("UPDATE local_device_outbox SET last_error = ? WHERE id = ?")
          .run(`${SET_ASIDE_MARK} ${input.recordsSetAside} record(s) larger than the server takes`, input.id);
      }
      const row = this.#db
        .prepare("SELECT source_instance_id, kind, payload_json FROM local_device_outbox WHERE id = ?")
        .get(input.id);
      if (isRecord(row) && row.kind === "terminal_run_commit" && typeof row.source_instance_id === "string") {
        // Keep this in the ACK transaction so pruning cannot erase proof.
        this.#recordTerminalReceipt(row.source_instance_id, row.payload_json, input.terminalAck ?? null, now);
      }
      if (isRecord(row) && row.kind === "record_batch" && typeof row.source_instance_id === "string") {
        this.#rememberDeliveredContent(row.source_instance_id, input.id, parseJsonOrNull(row.payload_json));
        this.#countRefusedRecords(row.source_instance_id, input.recordsRefused ?? 0);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Compare a record with the content the server last acknowledged for it.
   *
   * The delivered-record table lets a scan that starts over pass by what an
   * earlier, unfinished scan already delivered. For each record it holds the
   * content of the last acknowledged batch, whether a delete was ever
   * acknowledged, and the newest batch that is still waiting. It covers the time
   * since the source's last committed position; {@link clearDeliveredRecords}
   * empties it after that.
   */
  deliveryStatus(input: { digests: RecordDeliveryDigests; sourceInstanceId: string }): RecordDeliveryStatus {
    this.#selectDelivered ??= this.#db.prepare(
      `SELECT waiting_batch_id IS NULL AND content_digest = ? AS same, delete_delivered
         FROM local_device_delivered_record
        WHERE source_instance_id = ? AND record_digest = ?`
    );
    const row = this.#selectDelivered.get(input.digests.content, input.sourceInstanceId, input.digests.record);
    if (!isRecord(row)) {
      return "new";
    }
    if (row.same === 1) {
      return "same";
    }
    return row.delete_delivered === 1 ? "changed_after_delete" : "changed";
  }

  /**
   * Name the server storage the delivered records are in. When it is not the
   * one they were delivered to, the server may no longer hold them, so they are
   * forgotten and sent again. It is another storage when the connection or the
   * storage epoch differs, or when the server gives this run a number that is
   * not above the last one: its numbers only rise, unless it was restored from
   * a backup without the restore step that starts a new epoch.
   */
  bindDeliveredRecords(input: {
    connectorInstanceId: string | null;
    runId: string;
    sourceInstanceId: string;
    /** `null`: the server names no storage. `"unread"`: it could not be asked this time. */
    start: RunStartPlace | null | "unread";
  }): DeliveryDestination {
    const start = input.start === "unread" ? null : input.start;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const stored = this.#db
        .prepare(
          `SELECT connector_instance_id, storage_epoch, run_id, run_sequence
             FROM local_device_delivery_destination WHERE source_instance_id = ?`
        )
        .get(input.sourceInstanceId);
      const sameConnection = isRecord(stored) && stored.connector_instance_id === input.connectorInstanceId;
      const sameStorage =
        isRecord(stored) &&
        input.start !== "unread" &&
        readOrderInteger(stored.storage_epoch) === (start?.storageEpoch ?? null) &&
        !(start && isNumberTakenBack(stored, input.runId, start.runSequence));
      let destination: DeliveryDestination = "same";
      if (input.start === "unread" && (sameConnection || !stored)) {
        destination = "unverified";
      } else {
        if (!(sameConnection && sameStorage)) {
          this.clearDeliveredRecords(input);
          if (stored) {
            destination = "moved";
            // A position that still waits says how far the earlier server had the
            // source. This one needs the scan that leads up to it.
            this.#db
              .prepare(
                `DELETE FROM local_device_outbox
                  WHERE source_instance_id = ? AND kind IN ('checkpoint', 'terminal_run_commit') AND status != 'succeeded'`
              )
              .run(input.sourceInstanceId);
          }
        }
        this.#db
          .prepare(
            `INSERT INTO local_device_delivery_destination
               (source_instance_id, connector_instance_id, storage_epoch, run_id, run_sequence)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(source_instance_id) DO UPDATE SET
               connector_instance_id = excluded.connector_instance_id,
               storage_epoch = excluded.storage_epoch,
               run_id = excluded.run_id,
               run_sequence = excluded.run_sequence`
          )
          .run(
            input.sourceInstanceId,
            input.connectorInstanceId,
            start?.storageEpoch ?? null,
            start ? input.runId : null,
            start?.runSequence ?? null
          );
      }
      this.#db.exec("COMMIT");
      return destination;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Forget what was delivered, once a committed position says where the next
   * scan starts. Records in a waiting batch stay, so a newer batch still waits
   * for that one.
   */
  clearDeliveredRecords(input: { sourceInstanceId: string }): void {
    this.#db
      .prepare("DELETE FROM local_device_delivered_record WHERE source_instance_id = ? AND waiting_batch_id IS NULL")
      .run(input.sourceInstanceId);
  }

  /**
   * Forget how many records the server refused. Only for a run that reads the source from the beginning: it offers them
   * all again, and counts what is refused then. Nothing is forgotten while there are records that a scan passes by
   * because an earlier one delivered them.
   */
  forgetRefusedRecords(sourceInstanceId: string): void {
    this.#db
      .prepare(
        `DELETE FROM local_device_refused_record_count
          WHERE source_instance_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM local_device_delivered_record WHERE source_instance_id = ? AND waiting_batch_id IS NULL
            )`
      )
      .run(sourceInstanceId, sourceInstanceId);
  }

  /**
   * How many records the server refused since the source was last read from the beginning. A later run does not send
   * them again, so its final record still has to count them.
   */
  refusedRecordCount(sourceInstanceId: string): number {
    const row = this.#db
      .prepare("SELECT refused FROM local_device_refused_record_count WHERE source_instance_id = ?")
      .get(sourceInstanceId);
    return isRecord(row) ? Number(row.refused) : 0;
  }

  #countRefusedRecords(sourceInstanceId: string, refused: number): void {
    if (refused === 0) {
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO local_device_refused_record_count (source_instance_id, refused) VALUES (?, ?)
         ON CONFLICT(source_instance_id) DO UPDATE SET refused = refused + excluded.refused`
      )
      .run(sourceInstanceId, refused);
  }

  #rememberDeliveredContent(sourceInstanceId: string, batchId: string, payload: unknown): void {
    const upsert = this.#db.prepare(
      `INSERT INTO local_device_delivered_record (source_instance_id, record_digest, content_digest, delete_delivered)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(source_instance_id, record_digest) DO UPDATE SET
         content_digest = excluded.content_digest,
         delete_delivered = max(delete_delivered, excluded.delete_delivered),
         waiting_batch_id = nullif(waiting_batch_id, ?)`
    );
    for (const record of batchRecords(payload)) {
      const digests = recordDeliveryDigests(record);
      upsert.run(sourceInstanceId, digests.record, digests.content, record.op === "delete" ? 1 : 0, batchId);
    }
  }

  /**
   * Note that a newer batch may replace what the server holds for its records.
   * When one of them is in an older batch that still waits, this batch must not
   * overtake that one: a delete sent late would remove the record sent after it.
   */
  #markRecordsWaiting(sourceInstanceId: string, batchId: string, payload: unknown): void {
    const waiting = this.#db.prepare(
      `SELECT 1 AS found FROM local_device_delivered_record
        WHERE source_instance_id = ? AND record_digest = ? AND waiting_batch_id IS NOT NULL AND waiting_batch_id != ?`
    );
    const mark = this.#db.prepare(
      `INSERT INTO local_device_delivered_record (source_instance_id, record_digest, waiting_batch_id)
       VALUES (?, ?, ?)
       ON CONFLICT(source_instance_id, record_digest) DO UPDATE SET waiting_batch_id = excluded.waiting_batch_id`
    );
    let repeatsWaitingRecord = false;
    for (const record of batchRecords(payload)) {
      const { record: recordDigest } = recordDeliveryDigests(record);
      repeatsWaitingRecord ||= Boolean(waiting.get(sourceInstanceId, recordDigest, batchId));
      mark.run(sourceInstanceId, recordDigest, batchId);
    }
    if (repeatsWaitingRecord) {
      this.#db.prepare("UPDATE local_device_outbox SET after_earlier_batches = 1 WHERE id = ?").run(batchId);
    }
  }

  /**
   * Replace the lane's receipt by run order, not by ACK order. A sequenced ACK
   * replaces the stored receipt only when its (storage epoch, run sequence) is
   * higher, or when the stored receipt has no sequence; an older run's late
   * ACK leaves a newer receipt in place. An ACK without a sequence cannot be
   * ordered: it clears the evidence and keeps the stored order, as the server
   * attributes such a run to the newest issued sequence. Only a valid v2
   * commit with facts keeps evidence; any other acknowledged run stores none.
   */
  #recordTerminalReceipt(
    sourceInstanceId: string,
    payloadJson: unknown,
    ack: TerminalRunAck | null,
    now: string
  ): void {
    const stored = this.#db
      .prepare(
        "SELECT run_sequence, storage_epoch FROM local_device_terminal_coverage_receipts WHERE source_instance_id = ?"
      )
      .get(sourceInstanceId);
    const storedSequence = isRecord(stored) ? readOrderInteger(stored.run_sequence) : null;
    const storedEpoch = isRecord(stored) ? readOrderInteger(stored.storage_epoch) : null;
    const sequenced = ack !== null && ack.runSequence !== null && ack.storageEpoch !== null;
    if (
      sequenced &&
      storedSequence !== null &&
      storedEpoch !== null &&
      !isLaterRun(ack.storageEpoch as number, ack.runSequence as number, storedEpoch, storedSequence)
    ) {
      return;
    }
    const payload = typeof payloadJson === "string" ? JSON.parse(payloadJson) : null;
    const facts = sequenced && isRecord(payload) && isValidCoveragePayload(payload) ? payload.terminal_facts : [];
    const boundary =
      isRecord(payload) && typeof payload.collection_boundary === "string" ? payload.collection_boundary : "";
    this.#db
      .prepare(
        `INSERT INTO local_device_terminal_coverage_receipts
           (source_instance_id, collection_boundary, terminal_facts_json, acknowledged_at,
            run_id, run_sequence, storage_epoch, collection_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_instance_id) DO UPDATE SET
           collection_boundary = excluded.collection_boundary,
           terminal_facts_json = excluded.terminal_facts_json,
           acknowledged_at = excluded.acknowledged_at,
           run_id = excluded.run_id,
           run_sequence = excluded.run_sequence,
           storage_epoch = excluded.storage_epoch,
           collection_revision = excluded.collection_revision`
      )
      .run(
        sourceInstanceId,
        boundary,
        JSON.stringify(facts),
        now,
        ack?.runId ?? (isRecord(payload) && typeof payload.run_id === "string" ? payload.run_id : null),
        sequenced ? ack.runSequence : storedSequence,
        sequenced ? ack.storageEpoch : storedEpoch,
        sequenced ? ack.collectionRevision : null
      );
  }

  /** One durable, source-scoped reading result, independent of the upload queue. */
  readingDiagnostics(sourceInstanceId: string): HeartbeatReadingDiagnostics | null {
    const row = this.#db
      .prepare(`SELECT state, last_complete_read_at, last_progress_at, state_since
      FROM local_device_reading_state WHERE source_instance_id = ?`)
      .get(sourceInstanceId);
    if (
      !isRecord(row) ||
      typeof row.state_since !== "string" ||
      !["complete", "limited", "skipped", "incomplete"].includes(String(row.state))
    ) {
      return null;
    }
    return {
      state: row.state as HeartbeatReadingDiagnostics["state"],
      last_complete_read_at: typeof row.last_complete_read_at === "string" ? row.last_complete_read_at : null,
      last_progress_at: typeof row.last_progress_at === "string" ? row.last_progress_at : null,
      state_since: row.state_since,
    };
  }

  /**
   * A run starts, holding the source's lock. Until it reads to the end, the last complete read must not speak for the
   * source, also when the process is killed. A read that was already unfinished keeps its state: only a new read
   * changes it, and that it was unfinished is kept beside it (see {@link runFoundReadUnfinished}).
   */
  noteRunStart(sourceInstanceId: string): void {
    this.#db
      .prepare(`INSERT INTO local_device_reading_state
      (source_instance_id, state, state_since, unfinished_before_run) VALUES (?, 'incomplete', ?, 0)
      ON CONFLICT(source_instance_id) DO UPDATE SET
      unfinished_before_run = local_device_reading_state.state != 'complete',
      state_since = CASE WHEN local_device_reading_state.state = 'complete'
        THEN excluded.state_since ELSE local_device_reading_state.state_since END,
      state = CASE WHEN local_device_reading_state.state = 'complete'
        THEN excluded.state ELSE local_device_reading_state.state END
      `)
      .run(sourceInstanceId, this.#now());
  }

  /** Whether the latest run to start found the source's read already unfinished. */
  runFoundReadUnfinished(sourceInstanceId: string): boolean {
    const row = this.#db
      .prepare("SELECT unfinished_before_run FROM local_device_reading_state WHERE source_instance_id = ?")
      .get(sourceInstanceId);
    return isRecord(row) && row.unfinished_before_run === 1;
  }

  noteReading(
    sourceInstanceId: string,
    state: HeartbeatReadingDiagnostics["state"],
    madeProgress: boolean
  ): HeartbeatReadingDiagnostics {
    const at = this.#now();
    this.#db
      .prepare(`INSERT INTO local_device_reading_state
      (source_instance_id, state, last_complete_read_at, last_progress_at, state_since) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_instance_id) DO UPDATE SET
      state = excluded.state,
      last_complete_read_at = COALESCE(excluded.last_complete_read_at, local_device_reading_state.last_complete_read_at),
      last_progress_at = COALESCE(excluded.last_progress_at, local_device_reading_state.last_progress_at),
      state_since = CASE WHEN excluded.state = 'complete' OR local_device_reading_state.state = 'complete'
        THEN excluded.state_since ELSE local_device_reading_state.state_since END
      `)
      .run(
        sourceInstanceId,
        state,
        state === "complete" ? at : null,
        madeProgress || state === "complete" ? at : null,
        at
      );
    const noted = this.readingDiagnostics(sourceInstanceId);
    if (!noted) {
      throw new Error("The reading state was not saved.");
    }
    return noted;
  }

  latestTerminalCoverageReceipt(input: { sourceInstanceId: string }): {
    asOf: TerminalCoverageReceiptAsOf | null;
    collectionBoundary: string;
    terminalFacts: readonly TerminalCoverageFact[];
  } | null {
    const row = this.#db
      .prepare(`SELECT collection_boundary, terminal_facts_json, acknowledged_at,
                       run_id, run_sequence, storage_epoch, collection_revision
      FROM local_device_terminal_coverage_receipts WHERE source_instance_id = ?`)
      .get(input.sourceInstanceId);
    if (!isRecord(row) || typeof row.collection_boundary !== "string" || typeof row.terminal_facts_json !== "string") {
      return null;
    }
    let facts: unknown;
    try {
      facts = JSON.parse(row.terminal_facts_json);
    } catch {
      return null;
    }
    if (
      !Array.isArray(facts) ||
      facts.length === 0 ||
      !facts.every(isTerminalCoverageFact) ||
      new Set(facts.map((fact: TerminalCoverageFact) => fact.stream)).size !== facts.length ||
      facts.some(
        (fact: TerminalCoverageFact) => new Set(fact.stores.map((store) => store.store)).size !== fact.stores.length
      )
    ) {
      return null;
    }
    const runSequence = readOrderInteger(row.run_sequence);
    const storageEpoch = readOrderInteger(row.storage_epoch);
    const collectionRevision = readOrderInteger(row.collection_revision);
    // A receipt from before run order (outbox schema v5) has none of these:
    // it is still readable, but it names no as-of.
    const asOf =
      typeof row.run_id === "string" &&
      typeof row.acknowledged_at === "string" &&
      runSequence !== null &&
      storageEpoch !== null &&
      collectionRevision !== null
        ? { acknowledgedAt: row.acknowledged_at, collectionRevision, runId: row.run_id, runSequence, storageEpoch }
        : null;
    return { asOf, collectionBoundary: row.collection_boundary, terminalFacts: facts };
  }

  failRetryable(input: LocalDeviceOutboxFailInput): void {
    const now = this.#now();
    const nextAttemptAt = new Date(this.#clock().getTime() + input.retryBackoffMs).toISOString();
    const result = this.#db
      .prepare(
        `UPDATE local_device_outbox
           SET status = 'ready',
               attempt_count = attempt_count + ?,
               next_attempt_at = ?,
               lease_holder = NULL,
               lease_until = NULL,
               last_error = ?,
               updated_at = ?
         WHERE id = ?
           AND status = 'leased'
           AND lease_holder = ?
           AND lease_epoch = ?
           AND lease_until > ?`
      )
      .run(
        input.countsAttempt === false ? 0 : 1,
        nextAttemptAt,
        input.error,
        now,
        input.id,
        input.holder,
        input.leaseEpoch,
        now
      );
    assertOneChange(Number(result.changes), `local outbox lease not current for retry: ${input.id}`);
  }

  deadLetter(input: LocalDeviceOutboxDeadLetterInput): void {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE local_device_outbox
           SET status = 'dead_letter',
               attempt_count = attempt_count + 1,
               lease_holder = NULL,
               lease_until = NULL,
               last_error = ?,
               updated_at = ?
         WHERE id = ?
           AND status = 'leased'
           AND lease_holder = ?
           AND lease_epoch = ?
           AND lease_until > ?`
      )
      .run(input.error, now, input.id, input.holder, input.leaseEpoch, now);
    assertOneChange(Number(result.changes), `local outbox lease not current for dead-letter: ${input.id}`);
  }

  /** Remove a leased row the server will never take and that nothing needs any more. */
  discardRefused(input: { holder: string; id: string; leaseEpoch: number }): void {
    const result = this.#db
      .prepare(
        `DELETE FROM local_device_outbox
          WHERE id = ? AND status = 'leased' AND lease_holder = ? AND lease_epoch = ? AND lease_until > ?`
      )
      .run(input.id, input.holder, input.leaseEpoch, this.#now());
    assertOneChange(Number(result.changes), `local outbox lease not current for discard: ${input.id}`);
  }

  renewLease(input: LocalDeviceOutboxRenewInput): LocalDeviceOutboxItem {
    this.extendLease(input);
    const item = this.get(input.id);
    if (!item) {
      throw new Error(`local outbox item missing after renew: ${input.id}`);
    }
    return item;
  }

  /** {@link renewLease} without reading the row back: its content can be large. */
  extendLease(input: LocalDeviceOutboxRenewInput): void {
    const now = this.#now();
    const leaseUntil = new Date(this.#clock().getTime() + input.leaseMs).toISOString();
    const result = this.#db
      .prepare(
        `UPDATE local_device_outbox
           SET lease_until = ?,
               updated_at = ?
         WHERE id = ?
           AND status = 'leased'
           AND lease_holder = ?
           AND lease_epoch = ?
           AND lease_until > ?`
      )
      .run(leaseUntil, now, input.id, input.holder, input.leaseEpoch, now);
    assertOneChange(Number(result.changes), `local outbox lease not current for renew: ${input.id}`);
  }

  recoverExpiredLeases(input: { sourceInstanceId?: string } = {}): number {
    const now = this.#now();
    const sql = `UPDATE local_device_outbox
       SET status = 'ready',
           lease_holder = NULL,
           lease_until = NULL,
           last_error = COALESCE(last_error, 'lease expired before acknowledgement'),
           updated_at = ?
     WHERE status = 'leased'
       AND lease_until IS NOT NULL
       AND lease_until <= ?`;
    const result = input.sourceInstanceId
      ? this.#db.prepare(`${sql} AND source_instance_id = ?`).run(now, now, input.sourceInstanceId)
      : this.#db.prepare(sql).run(now, now);
    return Number(result.changes);
  }

  /**
   * Free a source's rows at the start of a run. Only for the holder of the source's run lock: then no other run holds a
   * lease, whatever its time says. A row that was written while the clock was ahead carries times that have not come
   * yet: it is due now, except that a pause the server asked for keeps its length, counted from now.
   *
   * @returns how many leases were released.
   */
  releaseForNewRun(input: { sourceInstanceId: string }): number {
    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const writtenAhead = this.#db
        .prepare(
          `SELECT id, last_error, next_attempt_at, updated_at FROM local_device_outbox
            WHERE source_instance_id = ? AND status = 'ready' AND updated_at > ?`
        )
        .all(input.sourceInstanceId, now);
      const redate = this.#db.prepare(
        "UPDATE local_device_outbox SET next_attempt_at = ?, updated_at = ? WHERE id = ?"
      );
      for (const row of writtenAhead) {
        if (!isRecord(row)) {
          continue;
        }
        const pauseMs = String(row.last_error).startsWith(SERVER_PAUSE_MARK)
          ? Math.max(0, Date.parse(String(row.next_attempt_at)) - Date.parse(String(row.updated_at)))
          : 0;
        redate.run(new Date(Date.parse(now) + pauseMs).toISOString(), now, String(row.id));
      }
      const released = this.#db
        .prepare(
          `UPDATE local_device_outbox
              SET status = 'ready',
                  lease_holder = NULL,
                  lease_until = NULL,
                  next_attempt_at = min(next_attempt_at, ?),
                  last_error = COALESCE(last_error, 'the run that held this stopped before an answer'),
                  updated_at = ?
            WHERE source_instance_id = ? AND status = 'leased'`
        )
        .run(now, now, input.sourceInstanceId);
      this.#db.exec("COMMIT");
      return Number(released.changes);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  get(id: string): LocalDeviceOutboxItem | null {
    const row = this.#db.prepare("SELECT *, rowid AS insert_order FROM local_device_outbox WHERE id = ?").get(id);
    return row ? rowToItem(row) : null;
  }

  deleteSucceeded(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM local_device_outbox WHERE id = ? AND status = 'succeeded'").run(id);
    return Number(result.changes) === 1;
  }

  /**
   * Return one acknowledged row to `ready`, so the next drain delivers it again.
   * Only `succeeded` rows reopen. A delivered gap stays open for its lane until a
   * complete successful run recovers it, so a failure that re-observes the gap
   * reopens the row instead of leaving it looking closed.
   */
  reopenSucceeded(id: string): boolean {
    const now = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE local_device_outbox
            SET status = 'ready',
                attempt_count = 0,
                next_attempt_at = ?,
                acknowledged_at = NULL,
                lease_holder = NULL,
                lease_until = NULL,
                last_error = NULL,
                updated_at = ?
          WHERE id = ? AND status = 'succeeded'`
      )
      .run(now, now, id);
    return Number(result.changes) === 1;
  }

  /**
   * Record that an accepted replacement terminal commit supersedes older
   * rejected terminal evidence. The old row is intentionally retained; the
   * ledger is the only retirement marker used by active-work queries.
   */
  retireDeadLetteredTerminalCommits(input: LocalDeviceOutboxTerminalCommitSupersessionInput): number {
    const replacement = this.get(input.replacementId);
    if (
      replacement?.kind !== "terminal_run_commit" ||
      replacement?.status !== "succeeded" ||
      replacement?.source_instance_id !== input.sourceInstanceId
    ) {
      throw new Error(`terminal commit replacement is not acknowledged: ${input.replacementId}`);
    }

    const now = this.#now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db
        .prepare(
          `INSERT OR IGNORE INTO local_device_terminal_commit_supersessions (
             retired_terminal_commit_id,
             replacement_terminal_commit_id,
             superseded_at
           )
           SELECT old.id, ?, ?
             FROM local_device_outbox AS old
            WHERE old.source_instance_id = ?
              AND old.kind = 'terminal_run_commit'
              AND old.status = 'dead_letter'
              AND old.id != ?
              AND old.rowid < ?
              AND json_extract(old.payload_json, '$.connector_id') = ?
              AND json_extract(old.payload_json, '$.connector_instance_id') = ?
              AND json_extract(old.payload_json, '$.collection_boundary') = ?
              AND NOT EXISTS (
                SELECT 1
                  FROM local_device_terminal_commit_supersessions AS retired
                 WHERE retired.retired_terminal_commit_id = old.id
              )`
        )
        .run(
          input.replacementId,
          now,
          input.sourceInstanceId,
          input.replacementId,
          replacement.insert_order,
          input.connectorId,
          input.connectorInstanceId,
          input.collectionBoundary
        );
      this.#db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  isTerminalCommitSuperseded(id: string): boolean {
    return Boolean(
      this.#db
        .prepare(
          `SELECT 1 AS found
             FROM local_device_terminal_commit_supersessions
            WHERE retired_terminal_commit_id = ?`
        )
        .get(id)
    );
  }

  /** The ids of one source's record batches that the server has not taken. */
  unsentRecordBatchIds(sourceInstanceId?: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT id FROM local_device_outbox
          WHERE kind = 'record_batch' AND status != 'succeeded'${sourceInstanceId ? " AND source_instance_id = ?" : ""}`
      )
      .all(...(sourceInstanceId ? [sourceInstanceId] : []));
    return rows.flatMap((row) => (isRecord(row) && typeof row.id === "string" ? [row.id] : []));
  }

  backupTo(path: string): void {
    this.#db.exec(`VACUUM INTO ${sqlStringLiteral(path)}`);
  }

  requeueDeadLetters(input: LocalDeviceOutboxRequeueDeadLettersInput = {}): LocalDeviceOutboxRequeueDeadLettersResult {
    const limit = normalizeLimit(input.limit);
    const { clauses, params } = deadLetterWhere(input);
    const selected = this.#selectDeadLetterIds({
      clauses,
      ...(input.errorClassPattern ? { errorClassPattern: input.errorClassPattern } : {}),
      limit,
      params,
    });
    const matched = selected.length;
    if (input.dryRun || matched === 0) {
      return { matched, requeued: 0 };
    }

    const now = this.#now();
    const ids = selected;
    if (ids.length === 0) {
      return { matched, requeued: 0 };
    }

    // Chunk the id set so a large requeue (an unlimited dead-letter backlog)
    // never exceeds SQLite's per-statement variable limit. One transaction
    // wraps every chunk so the requeue is still all-or-nothing.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      let requeued = 0;
      for (const chunk of chunkArray(ids, SQLITE_IN_CLAUSE_CHUNK)) {
        const result = this.#db
          .prepare(
            `UPDATE local_device_outbox
                SET status = 'ready',
                    attempt_count = 0,
                    next_attempt_at = ?,
                    lease_holder = NULL,
                    lease_until = NULL,
                    last_error = NULL,
                    updated_at = ?
              WHERE id IN (${chunk.map(() => "?").join(", ")})
                AND status = 'dead_letter'`
          )
          .run(now, now, ...chunk);
        requeued += Number(result.changes);
      }
      this.#db.exec("COMMIT");
      return { matched, requeued };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Rewrite the stored payload of every row of one source instance whose
   * top-level connector id (`connectorId` or `connector_id`, whichever the
   * row's kind uses) equals `connectorId`, in one transaction.
   *
   * `rewrite` receives each matching row's kind and parsed payload and returns
   * the replacement payload. The row's `body_hash` follows the new payload;
   * its status, attempt count, lease and error are left as they are. Rows that
   * already succeeded are skipped unless their kind is named in
   * `alsoSucceededKinds`, for kinds a later run still reads back.
   *
   * Selection is by connector id, so a second call with the same arguments
   * finds nothing once the first has committed. Returns the number of rows
   * rewritten.
   */
  rewriteStoredPayloads(input: {
    alsoSucceededKinds?: readonly LocalDeviceOutboxKind[];
    connectorId: string;
    rewrite: (row: { kind: LocalDeviceOutboxKind; payload: unknown }) => unknown;
    sourceInstanceId: string;
  }): number {
    const succeededKinds = input.alsoSucceededKinds ?? [];
    const succeededClause = succeededKinds.length > 0 ? `OR kind IN (${succeededKinds.map(() => "?").join(", ")})` : "";
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const ids = this.#db
        .prepare(
          `SELECT id
             FROM local_device_outbox
            WHERE source_instance_id = ?
              AND (status != 'succeeded' ${succeededClause})
              AND (json_extract(payload_json, '$.connectorId') = ?
                   OR json_extract(payload_json, '$.connector_id') = ?)
            ORDER BY rowid`
        )
        .all(input.sourceInstanceId, ...succeededKinds, input.connectorId, input.connectorId)
        .map((row) => (row as { id: string }).id);
      const read = this.#db.prepare("SELECT kind, payload_json FROM local_device_outbox WHERE id = ?");
      const write = this.#db.prepare("UPDATE local_device_outbox SET payload_json = ?, body_hash = ? WHERE id = ?");
      for (const id of ids) {
        const row = read.get(id) as { kind: LocalDeviceOutboxKind; payload_json: string };
        const payload = input.rewrite({ kind: row.kind, payload: JSON.parse(row.payload_json) as unknown });
        write.run(JSON.stringify(payload), hashCanonicalJson(payload), id);
      }
      this.#db.exec("COMMIT");
      return ids.length;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #selectDeadLetterIds(input: {
    clauses: readonly string[];
    errorClassPattern?: RegExp;
    limit: number | null;
    params: readonly string[];
  }): string[] {
    const limitSql = input.limit === null || input.errorClassPattern ? "" : " LIMIT ?";
    const rows = this.#db
      .prepare(
        `SELECT id, last_error
           FROM local_device_outbox
          WHERE ${input.clauses.join(" AND ")}
          ORDER BY rowid${limitSql}`
      )
      .all(...(input.limit === null || input.errorClassPattern ? input.params : [...input.params, input.limit]));
    const ids: string[] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== "string") {
        throw new Error("local outbox dead-letter id query returned an invalid row");
      }
      if (input.errorClassPattern) {
        const raw = typeof row.last_error === "string" ? row.last_error : "";
        input.errorClassPattern.lastIndex = 0;
        if (!input.errorClassPattern.test(classifyDeadLetterError(raw))) {
          continue;
        }
      }
      ids.push(row.id);
      if (input.limit !== null && input.errorClassPattern && ids.length >= input.limit) {
        break;
      }
    }
    return ids;
  }

  /**
   * Delete succeeded (sent) rows outside the requested age or retention bounds.
   * Never touches `ready`, `leased`, `retrying`, or `dead_letter` rows.
   *
   * Safety invariants:
   * - Only rows with `status = 'succeeded'` and a non-gap kind are ever considered.
   * - `olderThanIso` uses `COALESCE(acknowledged_at, updated_at)` so rows
   *   without an explicit acknowledged timestamp still age out correctly.
   * - `keepCount` uses a `NOT IN (SELECT id … ORDER BY rowid DESC LIMIT n)`
   *   sub-select scoped per source instance to retain the newest N rows.
   * - With `keepBytes`, retain only the newest prefix inside both caps.
   * - If an age limit is also supplied, candidates must be older than it.
   * - When `dryRun` is true (the default) the matched count is returned
   *   without any DELETE — no write lock is acquired.
   * - Deleting a succeeded row also deletes its observed-stream index
   *   entries (`local_device_observed_stream`) so the coverage index stays
   *   consistent. Uses a single transaction so neither table is partially
   *   updated on error.
   */
  pruneSent(input: LocalDeviceOutboxPruneSentInput = {}): LocalDeviceOutboxPruneSentResult {
    validatePruneSent(input);
    const { whereClause, params } = this.#pruneSentWhere(input);

    const countRow = this.#db
      .prepare(`SELECT COUNT(*) AS total FROM local_device_outbox WHERE ${whereClause}`)
      .get(...params);
    const matched = isRecord(countRow) ? numberFrom(countRow.total) : 0;

    if (input.dryRun !== false || matched === 0) {
      return { matched, pruned: 0 };
    }

    const ids = this.#selectPruneSentIds(whereClause, params);
    const pruned = ids.length === 0 ? 0 : this.#deletePruneSentIds(ids);
    return { matched, pruned };
  }

  #pruneSentWhere(input: LocalDeviceOutboxPruneSentInput): { whereClause: string; params: (string | number)[] } {
    // A delivered gap is still open for its lane until recovery deletes it (see
    // `deleteSucceeded`). Pruning it would close a failure barrier the server
    // still holds open, so gap rows are never prune candidates.
    const clauses: string[] = ["status = 'succeeded'", "kind != 'gap'"];
    const params: (string | number)[] = [];

    if (input.keepSetAside) {
      clauses.push("(last_error IS NULL OR last_error NOT LIKE ?)");
      params.push(`${SET_ASIDE_MARK}%`);
    }

    if (input.sourceInstanceId) {
      clauses.push("source_instance_id = ?");
      params.push(input.sourceInstanceId);
    }

    if (input.olderThanIso) {
      clauses.push("COALESCE(acknowledged_at, updated_at) < ?");
      params.push(input.olderThanIso);
    }

    if (input.keepCount !== undefined) {
      const retention = this.#sentRetention(input.keepCount, input.keepBytes, input.sourceInstanceId);
      clauses.push(retention.clause);
      params.push(...retention.params);
    }

    return { whereClause: clauses.join(" AND "), params };
  }

  #sentRetention(
    keepCount: number,
    keepBytes: number | undefined,
    sourceInstanceId: string | undefined
  ): { clause: string; params: (string | number)[] } {
    // Retain the most-recent `keepCount` succeeded rows, scoped per-source
    // when sourceInstanceId is set, otherwise across all source instances.
    const scopeClause = sourceInstanceId ? "source_instance_id = ? AND status = 'succeeded'" : "status = 'succeeded'";
    const params: (string | number)[] = sourceInstanceId ? [sourceInstanceId] : [];
    const byteCutoff = keepBytes === undefined ? null : this.#sentByteCutoff(keepBytes, keepCount, sourceInstanceId);
    const byteClause = byteCutoff === null ? "" : " AND rowid > ?";
    if (byteCutoff !== null) {
      params.push(byteCutoff);
    }
    params.push(keepCount);
    return {
      clause: `id NOT IN (
           SELECT id FROM local_device_outbox
            WHERE ${scopeClause}${byteClause}
            ORDER BY rowid DESC
            LIMIT ?
         )`,
      params,
    };
  }

  #selectPruneSentIds(whereClause: string, params: readonly (string | number)[]): string[] {
    // Collect the ids to delete so we can cascade to the observed-stream
    // index in the same transaction without a declared foreign key.
    const idRows = this.#db
      .prepare(`SELECT id FROM local_device_outbox WHERE ${whereClause} ORDER BY rowid`)
      .all(...params);
    return idRows.map((row) => {
      if (!isRecord(row) || typeof row.id !== "string") {
        throw new Error("local outbox prune-sent id query returned an invalid row");
      }
      return row.id;
    });
  }

  #deletePruneSentIds(ids: readonly string[]): number {
    // Delete in bounded id-chunks. A single `DELETE ... WHERE id IN (...)`
    // over the full set would exceed SQLite's per-statement variable limit
    // (~32k) — the exact failure an operator hits pruning the live 169k-row
    // outbox this command exists to clean up. Chunking under
    // SQLITE_IN_CLAUSE_CHUNK keeps every statement well within the limit; the
    // whole prune is still one transaction so the outbox table and its
    // observed-stream index are never left partially pruned.
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      let pruned = 0;
      for (const chunk of chunkArray(ids, SQLITE_IN_CLAUSE_CHUNK)) {
        const placeholders = chunk.map(() => "?").join(", ");
        this.#db.prepare(`DELETE FROM local_device_observed_stream WHERE outbox_id IN (${placeholders})`).run(...chunk);
        const result = this.#db
          .prepare(`DELETE FROM local_device_outbox WHERE id IN (${placeholders}) AND status = 'succeeded'`)
          .run(...chunk);
        pruned += Number(result.changes);
      }
      this.#db.exec("COMMIT");
      return pruned;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The first eligible row that cannot fit; all older rows are outside the retained prefix. */
  #sentByteCutoff(keepBytes: number, keepCount: number, sourceInstanceId: string | undefined): number | null {
    if (keepCount === 0) {
      return null;
    }
    // Live database pages upper-bound the stored payload bytes. If they already
    // fit, keep the count-only query and do not touch payload pages.
    const { freelistPages, pageCount, pageSizeBytes } = this.pageStats();
    if ((pageCount - freelistPages) * pageSizeBytes <= keepBytes) {
      return null;
    }

    const scope = sourceInstanceId ? " AND source_instance_id = ?" : "";
    const params = sourceInstanceId ? [sourceInstanceId, keepCount] : [keepCount];
    // SQLite text length counts characters; the BLOB length counts stored bytes.
    // Use the count policy's insertion ordering, not the acknowledgment clock.
    const rows = this.#db
      .prepare(
        `SELECT rowid AS insert_order, length(CAST(payload_json AS BLOB)) AS payload_bytes
           FROM local_device_outbox
          WHERE status = 'succeeded' AND kind != 'gap'${scope}
          ORDER BY rowid DESC
          LIMIT ?`
      )
      .iterate(...params);
    let remainingBytes = keepBytes;
    for (const row of rows) {
      if (typeof row.payload_bytes !== "number" || typeof row.insert_order !== "number") {
        throw new Error("local outbox succeeded-byte query returned an invalid row");
      }
      if (row.payload_bytes > remainingBytes) {
        return row.insert_order;
      }
      remainingBytes -= row.payload_bytes;
    }
    return null;
  }

  /**
   * Count of rows that are NOT `succeeded` (i.e. unsent or undelivered work):
   * `ready`, `leased`, and `dead_letter`. Whole-file, across every source
   * instance — `compact` rebuilds the entire database, so the safety guard it
   * backs must consider all sources, not just one lane.
   *
   * This is the load-bearing predicate behind a refuse-to-compact-with-unsent
   * guard: a `VACUUM` is lossless (it copies every row, succeeded or not), so it
   * can never drop unsent work, but refusing while any non-`succeeded` row
   * exists keeps the reclaim a quiet-state operation an operator runs on a
   * drained lane rather than racing a live drain.
   */
  countNonSucceeded(): number {
    const row = this.#db
      .prepare(
        "SELECT COUNT(*) AS total FROM local_device_outbox " +
          "WHERE status != 'succeeded' AND " +
          activeOutboxRowPredicate()
      )
      .get();
    return isRecord(row) ? numberFrom(row.total) : 0;
  }

  /**
   * Current on-disk page accounting (page size, total pages, freelist) and the
   * bytes a `VACUUM` would return. Reads only `PRAGMA` counters — never row
   * payloads — so it is cheap even on a multi-gigabyte outbox.
   */
  pageStats(): LocalDeviceOutboxPageStats {
    return this.#readPageStats();
  }

  /**
   * Reclaim disk by rebuilding the database in place with `VACUUM`, returning
   * the freelist to the filesystem.
   *
   * `pruneSent` (and the run-time auto-prune) delete acknowledged rows, but with
   * `auto_vacuum = NONE` the freed pages stay in the file forever as freelist —
   * the exact reason the incident's 35 GB outbox never shrank after its rows
   * were pruned. `VACUUM` is the in-place rebuild that drops that freelist.
   *
   * Safety:
   * - `VACUUM` is lossless: it copies **every** row (succeeded, ready, leased,
   *   dead-letter) into the rebuilt file, so it can never drop unsent work. The
   *   refuse-when-unsent guard ({@link countNonSucceeded}) is a quiet-state
   *   policy enforced by the caller, not a data-safety requirement of `VACUUM`.
   * - A `wal_checkpoint(TRUNCATE)` after the rebuild folds the WAL back into the
   *   main file and truncates it, so the reported file-size drop reflects the
   *   reclaimed bytes rather than leaving them in a still-large `-wal` sidecar.
   * - `VACUUM` preserves `journal_mode = WAL`, so the outbox keeps its
   *   concurrency posture afterward.
   *
   * Returns before/after page accounting and the bytes returned to the OS.
   */
  compact(): LocalDeviceOutboxCompactResult {
    const before = this.#readPageStats();
    this.#db.exec("VACUUM");
    // Fold the WAL produced by the rebuild back into the main file and truncate
    // it, so the file-size drop the caller measures reflects the reclaim rather
    // than bytes parked in a large `-wal` sidecar.
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const after = this.#readPageStats();
    const reclaimedPages = Math.max(0, before.pageCount - after.pageCount);
    return {
      after,
      before,
      reclaimedBytes: reclaimedPages * before.pageSizeBytes,
    };
  }

  #readPageStats(): LocalDeviceOutboxPageStats {
    const pageSizeBytes = this.#pragmaInt("page_size");
    const pageCount = this.#pragmaInt("page_count");
    const freelistPages = this.#pragmaInt("freelist_count");
    return {
      freelistPages,
      pageCount,
      pageSizeBytes,
      reclaimableBytes: freelistPages * pageSizeBytes,
    };
  }

  #pragmaInt(pragma: string): number {
    const row = this.#db.prepare(`PRAGMA ${pragma}`).get();
    if (!isRecord(row)) {
      return 0;
    }
    return numberFrom(row[pragma]);
  }

  /**
   * Whether parts of a change to the saved state wait to be accepted: of one change, but for the row named, or of
   * the source.
   */
  hasUnsentStateChanges(input: { changeId: string; exceptId: string; sourceInstanceId: string }): boolean {
    return Boolean(
      this.#db
        .prepare(
          `SELECT 1 FROM local_device_outbox
            WHERE source_instance_id = ? AND status != 'succeeded' AND ${STATE_CHANGE_ID} = ? AND id != ? LIMIT 1`
        )
        .get(input.sourceInstanceId, input.changeId, input.exceptId)
    );
  }

  /**
   * Remove the parts that are not accepted: of one change, or of every change of the source. They are not dead
   * letters: the next run makes the change again from the state the server has.
   */
  deleteUnsentStateChanges(input: { changeId?: string; sourceInstanceId: string }): number {
    const oneChange = input.changeId === undefined ? "IS NOT NULL" : "= ?";
    const params = input.changeId === undefined ? [] : [input.changeId];
    const result = this.#db
      .prepare(
        `DELETE FROM local_device_outbox
          WHERE source_instance_id = ? AND status != 'succeeded' AND ${STATE_CHANGE_ID} ${oneChange}`
      )
      .run(input.sourceInstanceId, ...params);
    return Number(result.changes);
  }

  hasNonSucceededWork(input: {
    /** Parts of a change to the saved state do not count. */
    excludeStateChanges?: boolean;
    /** Uploads that wait because their file cannot be looked up do not count. */
    excludeUnreadableUploads?: boolean;
    excludeKinds?: readonly LocalDeviceOutboxKind[];
    kinds?: readonly LocalDeviceOutboxKind[];
    statuses?: readonly LocalDeviceOutboxStatus[];
    sourceInstanceId: string;
  }): boolean {
    const clauses = [activeOutboxRowPredicate(), "source_instance_id = ?", "status != 'succeeded'"];
    const params: string[] = [input.sourceInstanceId];
    if (input.kinds && input.kinds.length > 0) {
      clauses.push(`kind IN (${input.kinds.map(() => "?").join(", ")})`);
      params.push(...input.kinds);
    }
    if (input.excludeKinds && input.excludeKinds.length > 0) {
      clauses.push(`kind NOT IN (${input.excludeKinds.map(() => "?").join(", ")})`);
      params.push(...input.excludeKinds);
    }
    if (input.statuses && input.statuses.length > 0) {
      clauses.push(`status IN (${input.statuses.map(() => "?").join(", ")})`);
      params.push(...input.statuses);
    }
    if (input.excludeUnreadableUploads) {
      clauses.push(NOT_WAITING_ON_UNREADABLE_UPLOAD);
    }
    if (input.excludeStateChanges) {
      clauses.push(`${STATE_CHANGE_ID} IS NULL`);
    }
    const row = this.#db
      .prepare(`SELECT 1 AS found FROM local_device_outbox WHERE ${clauses.join(" AND ")} LIMIT 1`)
      .get(...params);
    return Boolean(row);
  }

  hasNonSucceededPredecessor(input: {
    beforeInsertOrder: number;
    kinds: readonly LocalDeviceOutboxKind[];
    sourceInstanceId: string;
  }): boolean {
    if (input.kinds.length === 0) {
      return false;
    }
    const row = this.#db
      .prepare(
        `SELECT 1 AS found FROM local_device_outbox
          WHERE source_instance_id = ?
            AND rowid < ?
            AND status != 'succeeded'
            AND kind IN (${input.kinds.map(() => "?").join(", ")})
          LIMIT 1`
      )
      .get(input.sourceInstanceId, input.beforeInsertOrder, ...input.kinds);
    return Boolean(row);
  }

  /**
   * Every content digest still claimed by an undelivered `blob_upload` row,
   * across all source instances.
   *
   * This is the durable reference set behind spool reclamation. Identical
   * content captured under different record coordinates produces DIFFERENT
   * rows sharing ONE digest-addressed body, so a body may be claimed by many
   * rows at once and must survive until the last of them is delivered. The
   * outbox is the only durable record of those obligations, which makes it the
   * authoritative registry — a separate refcount would be a second source of
   * truth that drifts whenever a crash lands between the two writes.
   *
   * `succeeded` is excluded because an acknowledged row no longer needs its
   * local copy. `ready`, `leased`, and `dead_letter` are all retained: a
   * dead-lettered upload deliberately keeps its bytes so the artifact stays
   * recoverable and visibly unresolved, and `requeueDeadLetters` can return it
   * to `ready` at any time.
   *
   * Whole-file by design. The spool is content-addressed and therefore shared
   * across source instances, so reclaiming against one lane's rows alone would
   * delete bodies another lane still owes.
   */
  outstandingBlobDigests(): Set<string> {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT json_extract(payload_json, '$.sha256') AS sha256
           FROM local_device_outbox
          WHERE kind = 'blob_upload'
            AND status != 'succeeded'`
      )
      .all();
    const digests = new Set<string>();
    for (const row of rows) {
      if (isRecord(row) && typeof row.sha256 === "string" && row.sha256.length > 0) {
        digests.add(row.sha256);
      }
    }
    return digests;
  }

  countOpenGaps(input: { reason?: string; sourceInstanceId: string }): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS total FROM local_device_outbox
          WHERE source_instance_id = ?
            AND kind = 'gap'
            AND status IN ('ready', 'leased', 'succeeded')
            AND (? IS NULL OR json_extract(payload_json, '$.reason') = ?)`
      )
      .get(input.sourceInstanceId, input.reason ?? null, input.reason ?? null);
    return isRecord(row) ? numberFrom(row.total) : 0;
  }

  listByKind(input: {
    kind: LocalDeviceOutboxKind;
    sourceInstanceId: string;
    statuses?: readonly LocalDeviceOutboxStatus[];
  }): LocalDeviceOutboxItem[] {
    const clauses = ["source_instance_id = ?", "kind = ?"];
    const params: string[] = [input.sourceInstanceId, input.kind];
    if (input.statuses && input.statuses.length > 0) {
      clauses.push(`status IN (${input.statuses.map(() => "?").join(", ")})`);
      params.push(...input.statuses);
    }
    const rows = this.#db
      .prepare(
        `SELECT *, rowid AS insert_order FROM local_device_outbox
          WHERE ${clauses.join(" AND ")}
          ORDER BY insert_order`
      )
      .all(...params);
    return rows.map((row) => rowToItem(row));
  }

  maxRecordBatchSeq(input: { sourceInstanceId: string }): number {
    const row = this.#db
      .prepare(
        `SELECT COALESCE(MAX(CAST(json_extract(payload_json, '$.batchSeq') AS INTEGER)), 0) AS max_seq
          FROM local_device_outbox
          WHERE source_instance_id = ?
            AND kind = 'record_batch'`
      )
      .get(input.sourceInstanceId);
    return isRecord(row) ? numberFrom(row.max_seq) : 0;
  }

  list(input: { sourceInstanceId?: string } = {}): LocalDeviceOutboxItem[] {
    const rows = input.sourceInstanceId
      ? this.#db
          .prepare(
            `SELECT *, rowid AS insert_order FROM local_device_outbox
              WHERE source_instance_id = ?
              ORDER BY source_instance_id, insert_order`
          )
          .all(input.sourceInstanceId)
      : this.#db
          .prepare(
            `SELECT *, rowid AS insert_order FROM local_device_outbox
              ORDER BY source_instance_id, insert_order`
          )
          .all();
    return rows.map((row) => rowToItem(row));
  }

  /**
   * Fast summary using SQL aggregation instead of materializing every row.
   *
   * Necessary for large outboxes where `list()` would copy the full table
   * (including payload JSON) into memory just to count statuses. The single
   * aggregation query reads the indexed status column and ISO-string
   * timestamps directly.
   */
  summary(input: { sourceInstanceId?: string } = {}): LocalDeviceOutboxSummary {
    const now = this.#now();
    const summary: LocalDeviceOutboxSummary = {
      deadLetter: 0,
      leased: 0,
      oldestReadyAt: null,
      oldestRetryingAt: null,
      ready: 0,
      retrying: 0,
      staleLeases: 0,
      succeeded: 0,
      total: 0,
    };
    const aggregateSql = `
      SELECT
        status,
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'ready' AND next_attempt_at > ? THEN 1 ELSE 0 END) AS retrying,
        SUM(CASE WHEN status = 'leased' AND lease_until IS NOT NULL AND lease_until <= ? THEN 1 ELSE 0 END) AS stale_leases,
        MIN(CASE WHEN status = 'ready' THEN created_at ELSE NULL END) AS oldest_ready,
        MIN(CASE WHEN status = 'ready' AND attempt_count > 0 THEN created_at ELSE NULL END) AS oldest_retrying
      FROM local_device_outbox
      ${input.sourceInstanceId ? `WHERE source_instance_id = ? AND ${activeOutboxRowPredicate()}` : `WHERE ${activeOutboxRowPredicate()}`}
      GROUP BY status`;
    const statement = this.#db.prepare(aggregateSql);
    const rows = input.sourceInstanceId ? statement.all(now, now, input.sourceInstanceId) : statement.all(now, now);
    for (const rowLike of rows) {
      if (!isRecord(rowLike)) {
        continue;
      }
      const { status } = rowLike;
      const total = numberFrom(rowLike.total);
      summary.total += total;
      if (status === "ready") {
        summary.ready = total;
        summary.retrying = numberFrom(rowLike.retrying);
        const oldest = rowLike.oldest_ready;
        if (typeof oldest === "string") {
          summary.oldestReadyAt = oldest;
        }
        const oldestRetrying = rowLike.oldest_retrying;
        if (typeof oldestRetrying === "string") {
          summary.oldestRetryingAt = oldestRetrying;
        }
      } else if (status === "leased") {
        summary.leased = total;
        summary.staleLeases = numberFrom(rowLike.stale_leases);
      } else if (status === "succeeded") {
        summary.succeeded = total;
      } else if (status === "dead_letter") {
        summary.deadLetter = total;
      }
    }
    return summary;
  }

  /**
   * Backfill the observed-stream index for one legacy `record_batch` row.
   * Idempotent via `INSERT OR IGNORE`. A row that legitimately carries no
   * records gets a single sentinel index entry so it is never reparsed again
   * (otherwise an empty-records legacy row would stay "unindexed" forever and
   * keep being counted against the legacy scan budget).
   */
  #backfillObservedStreamIndex(outboxId: string, sourceInstanceId: string, streams: readonly string[]): void {
    const insert = this.#db.prepare(
      `INSERT OR IGNORE INTO local_device_observed_stream (outbox_id, source_instance_id, stream)
         VALUES (?, ?, ?)`
    );
    if (streams.length === 0) {
      insert.run(outboxId, sourceInstanceId, EMPTY_STREAM_SENTINEL);
      return;
    }
    for (const stream of streams) {
      insert.run(outboxId, sourceInstanceId, stream);
    }
  }

  /**
   * Aggregate the top redacted dead-letter error classes.
   *
   * Reads only the indexed `status` filter plus the `last_error` text column
   * — never `payload_json`. Each `last_error` is collapsed to a stable class
   * (see {@link classifyDeadLetterError}) so 3,420 identical
   * `400 invalid_request` rejections report as one class with `count: 3420`
   * rather than 3,420 opaque rows. This is what lets `doctor` and the device
   * heartbeat answer "why did these dead-letter?" without the operator
   * opening the SQLite file by hand.
   *
   * Output is redaction-safe at this boundary, and the reference server
   * re-sanitizes it again before persistence.
   */
  deadLetterErrorSummary(
    input: LocalDeviceOutboxDeadLetterErrorSummaryInput = {}
  ): LocalDeviceOutboxDeadLetterErrorSummary {
    const limit = input.limit && input.limit > 0 ? input.limit : 5;
    const rows = input.sourceInstanceId
      ? this.#db
          .prepare(
            `SELECT last_error AS last_error, COUNT(*) AS total
               FROM local_device_outbox
              WHERE status = 'dead_letter'
                AND ${activeOutboxRowPredicate()}
                AND source_instance_id = ?
              GROUP BY last_error`
          )
          .all(input.sourceInstanceId)
      : this.#db
          .prepare(
            `SELECT last_error AS last_error, COUNT(*) AS total
               FROM local_device_outbox
              WHERE status = 'dead_letter'
                AND ${activeOutboxRowPredicate()}
              GROUP BY last_error`
          )
          .all();

    const classCounts = new Map<string, number>();
    let deadLetterCount = 0;
    let nullErrorCount = 0;
    for (const rowLike of rows) {
      if (!isRecord(rowLike)) {
        continue;
      }
      const total = numberFrom(rowLike.total);
      deadLetterCount += total;
      const raw = rowLike.last_error;
      if (typeof raw !== "string" || raw.trim() === "") {
        nullErrorCount += total;
        continue;
      }
      const errorClass = classifyDeadLetterError(raw);
      classCounts.set(errorClass, (classCounts.get(errorClass) ?? 0) + total);
    }

    const top_classes = [...classCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([error_class, count]) => ({ count, error_class }));

    return {
      dead_letter_count: deadLetterCount,
      null_error_count: nullErrorCount,
      top_classes,
    };
  }

  #initialize(): void {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    const version = this.#schemaVersion();
    assertSupportedOutboxSchemaVersion(version, CURRENT_SCHEMA_VERSION);
    // Schema DDL is `IF NOT EXISTS`; retain v2 for existing outboxes.
    this.#applySchemaV1();
    this.#applySchemaV2();
    if (version < 3) {
      this.#applySchemaV3();
    }
    this.#applySchemaV4();
    this.#applySchemaV5();
    this.#applySchemaV6();
    if (version < CURRENT_SCHEMA_VERSION) {
      this.#applySchemaV7();
    }
    // Additive diagnostics only. Older collectors can continue using the v7
    // delivery schema; the extra table does not alter queue or receipt behavior.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS local_device_reading_state (
      source_instance_id TEXT PRIMARY KEY, state TEXT NOT NULL,
      last_complete_read_at TEXT, last_progress_at TEXT, state_since TEXT NOT NULL
    )`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS local_device_refused_record_count (
      source_instance_id TEXT PRIMARY KEY, refused INTEGER NOT NULL
    )`);
    // Not a version of its own: a v7 collector that does not know these columns leaves them as they are.
    this.#addMissingColumns("local_device_reading_state", [["unfinished_before_run", "INTEGER"]]);
    this.#addMissingColumns("local_device_delivery_destination", [
      ["run_id", "TEXT"],
      ["run_sequence", "INTEGER"],
    ]);
  }

  #applySchemaV1(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS local_device_outbox (
        id TEXT PRIMARY KEY,
        source_instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('record_batch', 'checkpoint', 'gap', 'blob_upload')),
        status TEXT NOT NULL CHECK (status IN ('ready', 'leased', 'succeeded', 'dead_letter')),
        payload_json TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        lease_holder TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        lease_until TEXT,
        last_error TEXT,
        acknowledged_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_device_outbox_ready_idx
        ON local_device_outbox (status, next_attempt_at, source_instance_id, created_at);
      CREATE INDEX IF NOT EXISTS local_device_outbox_lease_idx
        ON local_device_outbox (status, lease_until);
      CREATE INDEX IF NOT EXISTS local_device_outbox_source_idx
        ON local_device_outbox (source_instance_id, status);
    `);
  }

  /**
   * Schema v2 — the payload-light observed-stream index.
   *
   * One row per `(record_batch outbox row × distinct stream name)` plus a
   * sentinel for empty-records batches. `outbox_id` is not a declared foreign key (the parent row
   * is intentionally retained after drain and never cascades), but the join
   * to `local_device_outbox` at query time supplies the live dead-letter
   * exclusion.
   */
  #applySchemaV2(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS local_device_observed_stream (
        outbox_id TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        PRIMARY KEY (source_instance_id, stream, outbox_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS local_device_observed_stream_outbox_idx
        ON local_device_observed_stream (outbox_id);
    `);
  }

  /**
   * Schema v3 — terminal run commits are first-class durable work.
   *
   * SQLite cannot alter a CHECK constraint in place, so the migration rebuilds
   * the outbox table inside one immediate transaction and copies every column.
   * Pending v1/v2 rows keep their row order, lease state, retry counters, body
   * hashes, and payload bytes. A v2 collector opening the resulting file sees
   * `user_version = 3` and refuses it before reading work it cannot deliver;
   * schema v4 adds only the append-only terminal supersession ledger.
   */
  #applySchemaV3(): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(`
      CREATE TABLE local_device_outbox_v3 (
        id TEXT PRIMARY KEY,
        source_instance_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('record_batch', 'checkpoint', 'terminal_run_commit', 'gap', 'blob_upload')),
        status TEXT NOT NULL CHECK (status IN ('ready', 'leased', 'succeeded', 'dead_letter')),
        payload_json TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        lease_holder TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        lease_until TEXT,
        last_error TEXT,
        acknowledged_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO local_device_outbox_v3 (
        id, source_instance_id, kind, status, payload_json, body_hash,
        attempt_count, next_attempt_at, lease_holder, lease_epoch, lease_until,
        last_error, acknowledged_at, created_at, updated_at
      )
      SELECT
        id, source_instance_id, kind, status, payload_json, body_hash,
        attempt_count, next_attempt_at, lease_holder, lease_epoch, lease_until,
        last_error, acknowledged_at, created_at, updated_at
      FROM local_device_outbox
      ORDER BY rowid;
      `);
      outboxMigrationV3FaultHook?.("after_copy");
      this.#db.exec(`
      DROP TABLE local_device_outbox;
      ALTER TABLE local_device_outbox_v3 RENAME TO local_device_outbox;
      CREATE INDEX local_device_outbox_ready_idx
        ON local_device_outbox (status, next_attempt_at, source_instance_id, created_at);
      CREATE INDEX local_device_outbox_lease_idx
        ON local_device_outbox (status, lease_until);
      CREATE INDEX local_device_outbox_source_idx
        ON local_device_outbox (source_instance_id, status);
      `);
      this.#db.exec("COMMIT");
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Preserve the migration failure that caused the rollback.
      }
      throw error;
    }
  }

  /** Schema v4 — append-only retirement links for rebuilt terminal commits. */
  #applySchemaV4(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS local_device_terminal_commit_supersessions (
        retired_terminal_commit_id TEXT PRIMARY KEY,
        replacement_terminal_commit_id TEXT NOT NULL,
        superseded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_device_terminal_commit_supersessions_replacement_idx
        ON local_device_terminal_commit_supersessions (replacement_terminal_commit_id);
    `);
  }

  /**
   * Schema v6 — the receipt records the run it is about and its place in run
   * order: run id, run sequence, storage epoch and commit revision. A v5
   * receipt keeps NULLs; it stays readable and names no as-of.
   */
  #applySchemaV6(): void {
    this.#addMissingColumns("local_device_terminal_coverage_receipts", [
      ["run_id", "TEXT"],
      ["run_sequence", "INTEGER"],
      ["storage_epoch", "INTEGER"],
      ["collection_revision", "INTEGER"],
    ]);
  }

  #addMissingColumns(table: string, columns: readonly (readonly [name: string, type: string])[]): void {
    const present = new Set(
      this.#db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => (isRecord(column) ? String(column.name) : ""))
    );
    for (const [name, type] of columns) {
      if (!present.has(name)) {
        this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
    }
  }

  /**
   * Schema v7 — the content the server last acknowledged for each record since
   * the source's last committed position (see {@link deliveryStatus}).
   *
   * It starts empty. The retained rows do not name the server storage they were
   * delivered to, and the connection may have moved or its server been restored
   * since, so the first scan after the upgrade sends those records once more.
   * Batches that still wait are noted, so that no later batch overtakes them.
   * An older collector would send batches without recording them here, and
   * refuses the file instead.
   */
  #applySchemaV7(): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated the file while this one waited.
      if (this.#schemaVersion() < 7) {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS local_device_delivered_record (
            source_instance_id TEXT NOT NULL,
            record_digest BLOB NOT NULL,
            content_digest BLOB,
            delete_delivered INTEGER NOT NULL DEFAULT 0,
            waiting_batch_id TEXT,
            PRIMARY KEY (source_instance_id, record_digest)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS local_device_delivery_destination (
            source_instance_id TEXT PRIMARY KEY,
            connector_instance_id TEXT,
            storage_epoch INTEGER
          );
        `);
        const columns = this.#db.prepare("PRAGMA table_info(local_device_outbox)").all();
        if (!columns.some((column) => column.name === "after_earlier_batches")) {
          this.#db.exec("ALTER TABLE local_device_outbox ADD COLUMN after_earlier_batches INTEGER NOT NULL DEFAULT 0");
        }
        this.#markUnsentBatchesWaiting();
        this.#db.exec("PRAGMA user_version = 7");
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Note which batch each record is still waiting in, oldest batch first. */
  #markUnsentBatchesWaiting(): void {
    // One payload at a time: together the retained payloads can be hundreds of megabytes.
    const readPayload = this.#db.prepare("SELECT payload_json FROM local_device_outbox WHERE id = ?");
    const batches = this.#db
      .prepare(
        `SELECT id, source_instance_id FROM local_device_outbox
          WHERE kind = 'record_batch' AND status != 'succeeded' ORDER BY rowid`
      )
      .all();
    for (const batch of batches) {
      const id = String(batch.id);
      const row = readPayload.get(id);
      this.#markRecordsWaiting(
        String(batch.source_instance_id),
        id,
        parseJsonOrNull(isRecord(row) ? row.payload_json : null)
      );
    }
  }

  /** Schema v5 — latest acknowledged coverage survives outbox pruning. */
  #applySchemaV5(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS local_device_terminal_coverage_receipts (
        source_instance_id TEXT PRIMARY KEY,
        collection_boundary TEXT NOT NULL,
        terminal_facts_json TEXT NOT NULL,
        acknowledged_at TEXT NOT NULL
      );
    `);
  }

  #selectReady(
    sourceInstanceId: string | undefined,
    now: string,
    limit: number,
    excludeKinds: readonly LocalDeviceOutboxKind[] = []
  ): LocalDeviceOutboxRow[] {
    const kindClause = excludeKinds.length > 0 ? `AND kind NOT IN (${excludeKinds.map(() => "?").join(", ")})` : "";
    if (sourceInstanceId) {
      return this.#db
        .prepare(
          `SELECT *, rowid AS insert_order FROM local_device_outbox
            WHERE status = 'ready'
              AND source_instance_id = ?
              AND next_attempt_at <= ?
              AND ${NO_EARLIER_BATCH_TO_WAIT_FOR}
              ${kindClause}
            ORDER BY insert_order
            LIMIT ?`
        )
        .all(sourceInstanceId, now, ...excludeKinds, limit)
        .map(asOutboxRow);
    }
    return this.#db
      .prepare(
        `SELECT *, rowid AS insert_order FROM local_device_outbox
          WHERE status = 'ready'
            AND next_attempt_at <= ?
            AND ${NO_EARLIER_BATCH_TO_WAIT_FOR}
            ${kindClause}
          ORDER BY source_instance_id, insert_order
          LIMIT ?`
      )
      .all(now, ...excludeKinds, limit)
      .map(asOutboxRow);
  }

  #now(): string {
    return this.#clock().toISOString();
  }

  #schemaVersion(): number {
    const row = this.#db.prepare("PRAGMA user_version").get();
    if (!isRecord(row)) {
      return 0;
    }
    const version = row.user_version;
    return typeof version === "bigint" || typeof version === "number" ? Number(version) : 0;
  }
}

/** A stored run-order integer, or null when absent or unreadable. */
function readOrderInteger(value: unknown): number | null {
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/**
 * Whether a run's number is one the server had already given to another run. The
 * same run asked twice gets its own number again. A queue file from before the
 * number was kept has none to compare with.
 */
function isNumberTakenBack(stored: Record<string, unknown>, runId: string, runSequence: number): boolean {
  const last = readOrderInteger(stored.run_sequence);
  return last !== null && (runSequence < last || (runSequence === last && stored.run_id !== runId));
}

/** Whether (epoch, sequence) orders after the stored (epoch, sequence). */
function isLaterRun(epoch: number, sequence: number, storedEpoch: number, storedSequence: number): boolean {
  return epoch > storedEpoch || (epoch === storedEpoch && sequence > storedSequence);
}

function isValidCoveragePayload(payload: Record<string, unknown>): payload is Record<string, unknown> & {
  terminal_facts: TerminalCoverageFact[];
} {
  return (
    payload.version === 2 &&
    typeof payload.collection_boundary === "string" &&
    payload.collection_boundary.length > 0 &&
    Array.isArray(payload.terminal_facts) &&
    payload.terminal_facts.length > 0 &&
    payload.terminal_facts.every(isTerminalCoverageFact) &&
    new Set(payload.terminal_facts.map((fact: TerminalCoverageFact) => fact.stream)).size ===
      payload.terminal_facts.length &&
    payload.terminal_facts.every(
      (fact: TerminalCoverageFact) => new Set(fact.stores.map((store) => store.store)).size === fact.stores.length
    )
  );
}

export function buildLocalDeviceOutboxId(input: BuildLocalDeviceOutboxIdInput): string {
  return `local-outbox:${hashCanonicalJson({
    kind: input.kind,
    parts: input.parts,
    source_instance_id: input.sourceInstanceId,
  })}`;
}

function isTerminalCoverageFact(value: unknown): value is TerminalCoverageFact {
  return (
    isRecord(value) &&
    typeof value.stream === "string" &&
    value.stream.length > 0 &&
    typeof value.scoped === "boolean" &&
    Array.isArray(value.stores) &&
    value.stores.length > 0 &&
    value.stores.every(
      (store: unknown) =>
        isRecord(store) &&
        typeof store.store === "string" &&
        store.store.length > 0 &&
        (store.status === "collected" ||
          store.status === "partial" ||
          store.status === "unavailable" ||
          store.status === "failed")
    )
  );
}

/**
 * Sentinel stream name marking a `record_batch` row that carries no records,
 * so the observed-stream index covers it (and it is never reparsed as a
 * legacy unindexed row). The leading space is not a legal manifest stream
 * name, so it can never collide with a real stream a caller queries for.
 */
const EMPTY_STREAM_SENTINEL = " :pdpp-empty-record-batch";

/**
 * Distinct stream names carried by a record batch payload's `$.records[*]`.
 *
 * Reads only the `stream` field of each record envelope — never record
 * bodies, ids, paths, or tokens — mirroring the envelope shape
 * `buildLocalDeviceRecordEnvelope` produces. Returns a de-duplicated array so
 * the index stores one row per `(outbox row, stream)` pair.
 */
function distinctRecordStreams(payload: unknown): string[] {
  if (!(isRecord(payload) && Array.isArray(payload.records))) {
    return [];
  }
  const streams = new Set<string>();
  for (const record of payload.records) {
    if (isRecord(record) && typeof record.stream === "string" && record.stream !== "") {
      streams.add(record.stream);
    }
  }
  return [...streams];
}

type BatchRecord = Parameters<typeof recordDeliveryDigests>[0];

/** The readable records of a record batch payload. A record without a stream or key names nothing to compare. */
function batchRecords(payload: unknown): BatchRecord[] {
  if (!(isRecord(payload) && Array.isArray(payload.records))) {
    return [];
  }
  return payload.records.filter(
    (record): record is BatchRecord =>
      isRecord(record) && typeof record.stream === "string" && typeof record.record_key === "string"
  );
}

/**
 * A batch that repeats a waiting record goes out after every earlier batch. A
 * dead letter holds it too: that batch can be sent again later, and would then
 * replace or delete the newer content.
 */
const NO_EARLIER_BATCH_TO_WAIT_FOR = `(after_earlier_batches = 0 OR NOT EXISTS (
  SELECT 1 FROM local_device_outbox AS earlier
   WHERE earlier.source_instance_id = local_device_outbox.source_instance_id
     AND earlier.kind = 'record_batch'
     AND earlier.status != 'succeeded'
     AND earlier.rowid < local_device_outbox.rowid
))`;

/** An unreadable row proves nothing, so its records are sent again. */
function parseJsonOrNull(json: unknown): unknown {
  try {
    return typeof json === "string" ? JSON.parse(json) : null;
  } catch {
    return null;
  }
}

function rowToItem(rowLike: unknown): LocalDeviceOutboxItem {
  const row = asOutboxRow(rowLike);
  return {
    acknowledged_at: row.acknowledged_at,
    attempt_count: row.attempt_count,
    body_hash: row.body_hash,
    created_at: row.created_at,
    id: row.id,
    insert_order: row.insert_order,
    kind: row.kind,
    last_error: row.last_error,
    lease_epoch: row.lease_epoch,
    lease_holder: row.lease_holder,
    lease_until: row.lease_until,
    next_attempt_at: row.next_attempt_at,
    payload: JSON.parse(row.payload_json) as unknown,
    source_instance_id: row.source_instance_id,
    status: row.status,
    updated_at: row.updated_at,
  };
}

function assertOneChange(changes: number, message: string): void {
  if (changes !== 1) {
    throw new Error(message);
  }
}

function deadLetterWhere(input: LocalDeviceOutboxRequeueDeadLettersInput): {
  clauses: string[];
  params: string[];
} {
  // Terminal commits are rebuild-required evidence. They must only leave the
  // queue through the accept-before-retire path, never through blind retry.
  const clauses = ["status = 'dead_letter'", "kind != 'terminal_run_commit'"];
  const params: string[] = [];
  if (input.sourceInstanceId) {
    clauses.push("source_instance_id = ?");
    params.push(input.sourceInstanceId);
  }
  if (input.kind) {
    clauses.push("kind = ?");
    params.push(input.kind);
  }
  return { clauses, params };
}

function activeOutboxRowPredicate(table = "local_device_outbox"): string {
  return `NOT (
      ${table}.kind = 'terminal_run_commit'
      AND ${table}.status = 'dead_letter'
      AND EXISTS (
        SELECT 1
          FROM local_device_terminal_commit_supersessions AS retired_terminal
           WHERE retired_terminal.retired_terminal_commit_id = ${table}.id
        )
    )`;
}

function normalizeLimit(value: number | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("dead-letter requeue limit must be a positive safe integer");
  }
  return value;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Split an array into consecutive chunks of at most `size` elements. */
function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

const DEAD_LETTER_SECRET_RE =
  // biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries and case folding for existing input.
  /\b(?<marker>authorization|bearer|token|password|passwd|cookie|secret|otp|api[_-]?key)\b\s*[:=]\s*\S+/gi;
const DEAD_LETTER_OTP_RE = /\b\d{6}\b/gu;
const DEAD_LETTER_LONG_OPAQUE_RE = /\b[A-Za-z0-9_-]{24,}\b/gu;
const DEAD_LETTER_PATH_RE = /(?:\/home|\/Users|\/root)\/[^\s"',)]+|[A-Za-z]:\\Users\\[^\s"',)]+/gu;
const DEAD_LETTER_URL_RE = /https?:\/\/[^\s"',)]+/giu;
// biome-ignore lint/style/useUnicodeRegex: Preserve ASCII word boundaries and case folding for existing input.
const DEAD_LETTER_HEX_ID_RE = /\b[0-9a-f]{8,}\b/gi;
const DEAD_LETTER_NUMBER_RE = /\b\d{4,}\b/gu;
const DEAD_LETTER_MAX_LENGTH = 160;

/**
 * Collapse a raw `last_error` string into a stable, redaction-safe class.
 *
 * The goal is grouping, not preservation: HTTP status codes and the error
 * shape stay so `400 invalid_request` reads clearly, while host paths,
 * credential markers, OTP-shaped digits, opaque tokens, URLs, and long
 * volatile ids/sequence numbers are scrubbed so structurally identical
 * failures map to one class. First line only; never the payload body.
 */
export function classifyDeadLetterError(raw: string): string {
  let s = raw.split("\n", 1)[0] ?? "";
  s = s.replace(DEAD_LETTER_PATH_RE, "[PATH]");
  s = s.replace(DEAD_LETTER_URL_RE, "[URL]");
  s = s.replace(DEAD_LETTER_SECRET_RE, "$<marker>=[REDACTED]");
  s = s.replace(DEAD_LETTER_OTP_RE, "[REDACTED_OTP]");
  s = s.replace(DEAD_LETTER_LONG_OPAQUE_RE, "[REDACTED]");
  s = s.replace(DEAD_LETTER_HEX_ID_RE, "[ID]");
  s = s.replace(DEAD_LETTER_NUMBER_RE, "[N]");
  s = s.replace(/\s+/gu, " ").trim();
  if (s === "") {
    return "(unclassified)";
  }
  return s.length > DEAD_LETTER_MAX_LENGTH ? `${s.slice(0, DEAD_LETTER_MAX_LENGTH - 1)}…` : s;
}

function asOutboxRow(row: unknown): LocalDeviceOutboxRow {
  if (!isRecord(row)) {
    throw new Error("local outbox query returned a non-object row");
  }
  const { kind } = row;
  const { status } = row;
  if (typeof row.acknowledged_at !== "string" && row.acknowledged_at !== null) {
    throw new Error("local outbox row has invalid acknowledged_at");
  }
  if (
    typeof row.attempt_count !== "number" ||
    typeof row.body_hash !== "string" ||
    typeof row.created_at !== "string" ||
    typeof row.id !== "string" ||
    (typeof row.insert_order !== "number" && typeof row.insert_order !== "bigint") ||
    !isOutboxKind(kind) ||
    typeof row.lease_epoch !== "number" ||
    (typeof row.lease_holder !== "string" && row.lease_holder !== null) ||
    (typeof row.lease_until !== "string" && row.lease_until !== null) ||
    (typeof row.last_error !== "string" && row.last_error !== null) ||
    typeof row.next_attempt_at !== "string" ||
    typeof row.payload_json !== "string" ||
    typeof row.source_instance_id !== "string" ||
    !isOutboxStatus(status) ||
    typeof row.updated_at !== "string"
  ) {
    throw new Error("local outbox row has invalid shape");
  }
  return {
    acknowledged_at: row.acknowledged_at,
    attempt_count: row.attempt_count,
    body_hash: row.body_hash,
    created_at: row.created_at,
    id: row.id,
    insert_order: numberFrom(row.insert_order),
    kind,
    last_error: row.last_error,
    lease_epoch: row.lease_epoch,
    lease_holder: row.lease_holder,
    lease_until: row.lease_until,
    next_attempt_at: row.next_attempt_at,
    payload_json: row.payload_json,
    source_instance_id: row.source_instance_id,
    status,
    updated_at: row.updated_at,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function numberFrom(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return 0;
}

function isOutboxKind(value: unknown): value is LocalDeviceOutboxKind {
  return (
    value === "record_batch" ||
    value === "checkpoint" ||
    value === "terminal_run_commit" ||
    value === "gap" ||
    value === "blob_upload"
  );
}

function isOutboxStatus(value: unknown): value is LocalDeviceOutboxStatus {
  return value === "ready" || value === "leased" || value === "succeeded" || value === "dead_letter";
}

function validatePruneSent(input: LocalDeviceOutboxPruneSentInput): void {
  if (input.keepCount !== undefined && (!Number.isSafeInteger(input.keepCount) || input.keepCount < 0)) {
    throw new Error("pruneSent keepCount must be a non-negative safe integer");
  }
  if (input.keepBytes !== undefined && (!Number.isSafeInteger(input.keepBytes) || input.keepBytes < 0)) {
    throw new Error("pruneSent keepBytes must be a non-negative safe integer");
  }
  if (input.keepBytes !== undefined && input.keepCount === undefined) {
    throw new Error("pruneSent keepBytes requires keepCount");
  }
}
