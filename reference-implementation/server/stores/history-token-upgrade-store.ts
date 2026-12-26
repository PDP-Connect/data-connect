// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Rewrites the access token names in history that older versions wrote, after the server answers.
 *
 * `../access-token-upgrade.ts` converts the token tables before the server answers, and in the same transaction opens
 * the record `HISTORY_TOKEN_NAMES_MIGRATION_ID` in the migration ledger. This work reads that record: none, or a
 * complete one, means there is nothing to do.
 *
 * Every batch is one short transaction that locks the record, reads its position, rewrites the next events by
 * `event_seq` and saves the new position. The position is never kept in memory, so a stop or a crash loses at most one
 * batch, and a start step that opens the record again is not overwritten.
 *
 * Until an event is rewritten its readers hide the name (`historyTokenNames`), so nothing waits for this work.
 */
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { type HistoryTokenNames, historyTokenNames } from "../../lib/access-token-id.ts";
import { getDb } from "../db.ts";
import { requireSystemScope, type SystemScope, systemScope } from "../person-scope.ts";
import {
  advancePostgresMigrationCursor,
  claimPostgresMigration,
  completePostgresMigration,
  HISTORY_TOKEN_NAMES_MIGRATION_ID,
} from "../postgres-migration-ledger.ts";
import { getPostgresDatabaseUrl, isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { assertTestDatabaseMarker, testDatabaseAdmissionRequired } from "../postgres-test-database-guard.ts";

const EVERYONE = systemScope("access token names in the history of every person");

/** One server at a time; the lock ends with the connection that holds it. */
const POSTGRES_HISTORY_UPGRADE_LOCK = [482_571, 156];
const FIRST_BATCH_ROWS = 200;
const MAX_BATCH_ROWS = 2000;
/** A batch that takes longer makes the next one smaller. SQLite runs on the event loop, so its batches are short. */
const TARGET_BATCH_MS = { postgres: 250, sqlite: 20 } as const;
/** Shutdown waits two seconds for this work, so no statement may take longer. */
const STATEMENT_TIMEOUT_MS = 1500;
const LOCK_TIMEOUT_MS = 500;
const CONNECT_TIMEOUT_MS = 1500;
const PAUSE_MS = 100;
/** How long to wait when another server does the work, or after a failure. */
const RETRY_MS = 30_000;

type SqliteHandle = ReturnType<typeof getDb>;

export interface HistoryUpgradeOptions {
  readonly log: { readonly info: (message: string) => void; readonly warn: (message: string) => void };
  readonly maxBatchRows?: number;
  /** Between batches and before a new attempt. Resolves early when `signal` aborts. */
  readonly pause?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

export type HistoryUpgradeState =
  | { readonly completed_at: string | null; readonly state: "done" }
  | { readonly percent: number; readonly state: "running" };

interface HistoryRow extends HistoryTokenNames {
  readonly event_seq: number | string;
  readonly object_type: string | null;
}

interface RenamedRow extends HistoryTokenNames {
  readonly event_seq: number | string;
}

type Outcome =
  /** This work rewrote the last events; `changed` counts all of them. */
  | { readonly changed: number; readonly kind: "finished" }
  /** There is more to do. */
  | { readonly kind: "later" }
  | { readonly kind: "nothing" };

const pauseFor = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  delay(milliseconds, undefined, { ref: false, signal }).catch(() => undefined);

function renamedRows(rows: readonly HistoryRow[]): RenamedRow[] {
  return rows.flatMap((row) => {
    const names = historyTokenNames(row);
    return names.object_id === row.object_id && names.token_id === row.token_id
      ? []
      : [{ ...names, event_seq: row.event_seq }];
  });
}

/** A statement or a lock wait that PostgreSQL ended: the same work in a smaller batch can succeed. */
const tookTooLong = (error: unknown): boolean => ["55P03", "57014"].includes((error as { code?: string }).code ?? "");

async function convertAll(
  convertBatch: (size: number) => Outcome | Promise<Outcome>,
  targetMs: number,
  { maxBatchRows = MAX_BATCH_ROWS, pause = pauseFor, signal }: HistoryUpgradeOptions,
): Promise<Outcome> {
  let size = Math.min(FIRST_BATCH_ROWS, maxBatchRows);
  while (!signal.aborted) {
    const started = performance.now();
    let ended = false;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: each batch starts at the position the one before it saved.
      const outcome = await convertBatch(size);
      if (outcome.kind !== "later") {
        return outcome;
      }
    } catch (error) {
      if (size === 1 || !tookTooLong(error)) {
        throw error;
      }
      ended = true;
    }
    const took = performance.now() - started;
    size = ended || took > targetMs ? Math.max(1, Math.floor(size / 2)) : Math.min(maxBatchRows, size * 2);
    // At least half of the time belongs to everyone else.
    await pause(Math.max(PAUSE_MS, took), signal);
  }
  return { kind: "later" };
}

function convertSqliteBatch(scope: SystemScope, raw: SqliteHandle, size: number): Outcome {
  requireSystemScope(scope);
  return raw
    .transaction((): Outcome => {
      const record = raw
        .prepare("SELECT status, cursor, changed_rows FROM storage_migration_ledger WHERE migration_id = ?")
        .get<{ changed_rows: number; cursor: string | null; status: string }>(HISTORY_TOKEN_NAMES_MIGRATION_ID);
      if (!record || record.status === "complete") {
        return { kind: "nothing" };
      }
      const rows = raw
        .prepare(
          `SELECT event_seq, object_id, object_type, token_id FROM spine_events
            WHERE event_seq > ? ORDER BY event_seq LIMIT ?`,
        )
        .all<HistoryRow>(Number(record.cursor ?? 0), size);
      const renamed = renamedRows(rows);
      const update = raw.prepare("UPDATE spine_events SET object_id = ?, token_id = ? WHERE event_seq = ?");
      for (const row of renamed) {
        update.run(row.object_id, row.token_id, row.event_seq);
      }
      const finished = rows.length < size;
      const now = new Date().toISOString();
      raw
        .prepare(
          `UPDATE storage_migration_ledger
              SET status = ?, cursor = ?, changed_rows = changed_rows + ?, started_at = COALESCE(started_at, ?),
                  updated_at = ?, completed_at = ?
            WHERE migration_id = ?`,
        )
        .run(
          finished ? "complete" : "running",
          String(rows.at(-1)?.event_seq ?? record.cursor ?? 0),
          renamed.length,
          now,
          now,
          finished ? now : null,
          HISTORY_TOKEN_NAMES_MIGRATION_ID,
        );
      return finished ? { changed: record.changed_rows + renamed.length, kind: "finished" } : { kind: "later" };
    })
    .immediate();
}

async function convertPostgresBatch(scope: SystemScope, client: Client, size: number): Promise<Outcome> {
  requireSystemScope(scope);
  await client.query("BEGIN");
  try {
    const [record] = (
      await client.query<{ changed_rows: string; cursor: string | null; status: string }>(
        `SELECT status, cursor, changed_rows::text AS changed_rows FROM storage_migration_ledger
          WHERE migration_id = $1 FOR UPDATE`,
        [HISTORY_TOKEN_NAMES_MIGRATION_ID],
      )
    ).rows;
    if (!record || record.status === "complete") {
      await client.query("COMMIT");
      return { kind: "nothing" };
    }
    const { rows } = await client.query<HistoryRow>(
      `SELECT event_seq::text AS event_seq, object_id, object_type, token_id FROM spine_events
        WHERE event_seq > $1::bigint ORDER BY spine_events.event_seq LIMIT $2`,
      [record.cursor ?? "0", size],
    );
    const renamed = renamedRows(rows);
    if (renamed.length > 0) {
      await client.query(
        `UPDATE spine_events SET object_id = renamed.object_id, token_id = renamed.token_id
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS renamed(event_seq, object_id, token_id)
          WHERE spine_events.event_seq = renamed.event_seq`,
        [renamed.map((row) => row.event_seq), renamed.map((row) => row.object_id), renamed.map((row) => row.token_id)],
      );
    }
    const nowIso = new Date().toISOString();
    await advancePostgresMigrationCursor(client, HISTORY_TOKEN_NAMES_MIGRATION_ID, {
      changedRows: renamed.length,
      cursor: String(rows.at(-1)?.event_seq ?? record.cursor ?? 0),
      nowIso,
    });
    const finished = rows.length < size;
    if (finished) {
      await completePostgresMigration(client, HISTORY_TOKEN_NAMES_MIGRATION_ID, { nowIso });
    }
    await client.query("COMMIT");
    return finished ? { changed: Number(record.changed_rows) + renamed.length, kind: "finished" } : { kind: "later" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

interface LedgerRecord {
  readonly completed_at: string | null;
  readonly cursor: string | null;
  readonly status: string;
}

/** The one read a start costs when there is nothing to rewrite. */
async function readRecord(): Promise<LedgerRecord | undefined> {
  const select = "SELECT status, cursor, completed_at FROM storage_migration_ledger WHERE migration_id = ";
  if (isPostgresStorageBackend()) {
    return (await postgresQuery<LedgerRecord>(`${select}$1`, [HISTORY_TOKEN_NAMES_MIGRATION_ID])).rows[0];
  }
  const raw = getDb();
  return raw.prepare(`${select}?`).get<LedgerRecord>(HISTORY_TOKEN_NAMES_MIGRATION_ID);
}

async function convertPostgres(scope: SystemScope, options: HistoryUpgradeOptions): Promise<Outcome> {
  // Its own connection: the work can take minutes and must not hold a place in a pool that people's requests use.
  const databaseUrl = getPostgresDatabaseUrl();
  // The same refusal as every other connection: a test may only write to a database marked as a test database.
  if (testDatabaseAdmissionRequired()) {
    await assertTestDatabaseMarker(databaseUrl);
  }
  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  client.on("error", () => undefined);
  try {
    await client.connect();
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      POSTGRES_HISTORY_UPGRADE_LOCK,
    );
    if (!lock.rows[0]?.locked) {
      return { kind: "later" };
    }
    const claimed = await claimPostgresMigration(client, HISTORY_TOKEN_NAMES_MIGRATION_ID, {
      leaseDurationMs: RETRY_MS,
      leaseOwner: `pid:${process.pid}`,
      nowIso: new Date().toISOString(),
    });
    return claimed
      ? await convertAll((size) => convertPostgresBatch(scope, client, size), TARGET_BATCH_MS.postgres, options)
      : { kind: "nothing" };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function attempt(options: HistoryUpgradeOptions): Promise<Outcome> {
  const record = await readRecord();
  if (!record || record.status === "complete") {
    return { kind: "nothing" };
  }
  if (isPostgresStorageBackend()) {
    return await convertPostgres(EVERYONE, options);
  }
  const raw = getDb();
  return await convertAll((size) => convertSqliteBatch(EVERYONE, raw, size), TARGET_BATCH_MS.sqlite, options);
}

/**
 * Do the rewrite until it is complete or `signal` aborts. Never rejects. When another server on the same database does
 * the work, look again later: if that server stops, this one goes on.
 */
export async function upgradeHistoryTokenNames(options: HistoryUpgradeOptions): Promise<void> {
  const { log, pause = pauseFor, signal } = options;
  let failing = false;
  while (!signal.aborted) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: an attempt starts only after the one before it ended.
      const outcome = await attempt(options);
      if (outcome.kind === "finished") {
        log.info(`[PDPP] History from earlier versions is updated: ${outcome.changed} events changed.`);
      }
      if (outcome.kind !== "later") {
        return;
      }
      failing = false;
    } catch (error) {
      // The code only: a database error can quote the values of the row it is about.
      if (!(failing || signal.aborted)) {
        log.warn(
          `[PDPP] Updating the history from earlier versions stopped (${(error as { code?: string }).code ?? "error"}); it goes on later.`,
        );
      }
      failing = true;
    }
    await pause(RETRY_MS, signal);
  }
}

async function newestEventSeq(scope: SystemScope): Promise<number> {
  requireSystemScope(scope);
  const sql = "SELECT MAX(event_seq) AS newest FROM spine_events WHERE event_seq IS NOT NULL";
  if (isPostgresStorageBackend()) {
    return Number((await postgresQuery<{ newest: string | null }>(sql)).rows[0]?.newest ?? 0);
  }
  const raw = getDb();
  return Number(raw.prepare(sql).get<{ newest: number | null }>()?.newest ?? 0);
}

/** For the owner's server checks. Null when this database never held history from an older version. */
export async function readHistoryUpgradeState(): Promise<HistoryUpgradeState | null> {
  const record = await readRecord();
  if (!record) {
    return null;
  }
  if (record.status === "complete") {
    return { completed_at: record.completed_at, state: "done" };
  }
  const newest = Math.max(1, await newestEventSeq(EVERYONE));
  return { percent: Math.min(99, Math.floor((100 * Number(record.cursor ?? 0)) / newest)), state: "running" };
}
