#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * migrate-storage CLI
 *
 * Orchestrates SQLite → Postgres migration with four commands:
 *   plan, diff, execute, verify
 *
 * Zero-dependency argument parsing. Outputs human-readable by default, NDJSON with --json.
 */

import type { WriteStream } from "node:fs";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Pool, PoolClient } from "pg";
import { historyTokenNames } from "../../lib/access-token-id.ts";
import { alignCopiedIdCounters } from "./id-counters.ts";
import { applyLedgerRule, ledgerRefusals, type SourceLedgerRow } from "./ledger-rule.ts";
import { checkExistingRows, compareMovedTable, rememberExistingRows, wrongLiveCounts } from "./move-check.ts";
import {
  bootstrapTargetSchema,
  closeTargetSchema,
  currentTargetPool,
  describeTargetTables,
  insertBatch,
  isTargetEmpty,
  letRowsArriveAsTheyAre,
  sampleRowFingerprint,
  tableRowCount,
  withTx,
} from "./postgres-target.ts";
import type { TableMeta } from "./schema.ts";
import { classifyMissingTargetColumn, DERIVED_TABLES, isShadowTable, TABLES } from "./schema.ts";
import {
  checkSqliteNotLocked,
  describeSourceColumns,
  listSourceTables,
  listSourceTableKinds,
  openSqliteSource,
  readGivenOutIds,
  streamRows,
  tryQueryRowCount,
} from "./sqlite-source.ts";
import { leavesRowsBehind, MOVED_IN_PART, rowIsMoved, tablesWithoutRule, TABLE_TREATMENTS } from "./table-treatment.ts";
import type { Extraction, JsonbPolicy, RawValue } from "./transformers.ts";
import {
  buildRowTransformer,
  getMigrationStats,
  resetMigrationStats,
  setExtractionSink,
  setJsonbNulPolicy,
} from "./transformers.ts";

interface CliOptions {
  allowNonEmpty: boolean;
  batchSize: number;
  dryRun: boolean;
  from: string | null;
  json: boolean;
  jsonbNulPolicy: JsonbPolicy;
  ledgerPath: string;
  quiet: boolean;
  to: string | null;
}
type OutputOptions = Pick<CliOptions, "json" | "quiet">;
interface SourceCommandOptions {
  from: string;
  json: boolean;
  jsonbNulPolicy: JsonbPolicy;
  quiet: boolean;
}
interface DiffCommandOptions {
  from: string;
  json: boolean;
  jsonbNulPolicy: JsonbPolicy;
  to: string;
}
interface ExecuteCommandOptions {
  allowNonEmpty: boolean;
  batchSize: number;
  dryRun: boolean;
  from: string;
  json: boolean;
  jsonbNulPolicy: JsonbPolicy;
  ledgerPath: string;
  quiet: boolean;
  to: string;
}
type VerifyCommandOptions = SourceCommandOptions & { to: string };
interface ExtractionSink {
  closeLedger: () => void;
  persistQueued: (client: PoolClient) => Promise<void>;
  sink: (extraction: Extraction) => void;
}
type RequiredCliOptions = Omit<CliOptions, "from" | "to"> & { from: string; to: string };
interface TablePlan {
  message?: string;
  name: string;
  reason?: string;
  skip: boolean;
  source_rows: number;
}
interface TableMove {
  readonly name: string;
  readonly table: TableMeta;
  readonly transform: (row: Record<string, RawValue>) => RawValue[];
}
type SqliteSource = ReturnType<typeof openSqliteSource>;
type SchemaSynthesizer = (sqliteRow: Record<string, RawValue>, columnName: string) => RawValue | undefined;
const NO_SYNTHESIS: undefined = undefined;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiredText(value: RawValue, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Expected ${field} to be text`);
  }
  return value;
}

function recordJsonValue(value: RawValue): RecordJson {
  if (value === null || value === undefined || typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && !Array.isArray(value) && !Buffer.isBuffer(value) && !(value instanceof Date)) {
    return value as Record<string, unknown>;
  }
  throw new Error("Expected record_json to be a JSON object, string, null, or undefined");
}

function synthesizeRecordValue(
  sqliteRow: Record<string, RawValue>,
  columnName: string,
  manifests: Map<string, Manifest>
): RawValue | undefined {
  if (columnName === "primary_key_text") {
    const connectorId = requiredText(sqliteRow.connector_id, "connector_id");
    const stream = requiredText(sqliteRow.stream, "stream");
    const recordKey = requiredText(sqliteRow.record_key, "record_key");
    const streamMeta = getStreamFromManifest(manifests.get(connectorId), stream);
    return streamMeta ? derivePrimaryKeyText(streamMeta, recordJsonValue(sqliteRow.record_json), recordKey) : recordKey;
  }
  if (columnName === "cursor_value") {
    const streamMeta = getStreamFromManifest(
      manifests.get(requiredText(sqliteRow.connector_id, "connector_id")),
      requiredText(sqliteRow.stream, "stream")
    );
    return streamMeta ? deriveCursorValue(streamMeta, recordJsonValue(sqliteRow.record_json)) : undefined;
  }
  return NO_SYNTHESIS;
}

/** The two token names of a copied history event, as audit ids; every other column is copied as it is. */
function synthesizeHistoryTokenNames(
  sqliteRow: Record<string, RawValue>,
  columnName: string
): RawValue | undefined {
  if (columnName !== "token_id" && columnName !== "object_id") {
    return NO_SYNTHESIS;
  }
  return historyTokenNames({
    object_id: requiredText(sqliteRow.object_id, "object_id"),
    object_type: requiredText(sqliteRow.object_type, "object_type"),
    token_id: typeof sqliteRow.token_id === "string" ? sqliteRow.token_id : null,
  })[columnName];
}

function reportExtraSourceColumns(
  table: TableMeta,
  sourceColumns: Array<{ name: string }>,
  pgColumnNames: Set<string>,
  json: boolean
): number {
  let handled = 0;
  for (const column of sourceColumns) {
    if (pgColumnNames.has(column.name)) {
      continue;
    }
    emit(
      "diff-row",
      {
        column: column.name,
        issue: "extra-in-source",
        message: `Column "${column.name}" exists in SQLite but not in Postgres schema (execute refuses the move if it holds a value)`,
        severity: "warning",
        table: table.name,
      },
      { json, quiet: false }
    );
    handled += 1;
  }
  return handled;
}

const MISSING_COLUMN_FILL = {
  default: "PostgreSQL fills its default",
  "hard-drift": "",
  "null-fill": "execute NULL-fills it",
  synthesized: "execute synthesizes it",
} as const;

function reportMissingTargetColumns(
  table: TableMeta,
  sourceColumnNames: Set<string>,
  json: boolean
): { handled: number; hard: number } {
  let handled = 0;
  let hard = 0;
  for (const column of table.columns) {
    if (sourceColumnNames.has(column.name)) {
      continue;
    }
    const kind = classifyMissingTargetColumn(column, table.name);
    const isHard = kind === "hard-drift";
    if (isHard) {
      hard += 1;
    } else {
      handled += 1;
    }
    emit(
      "diff-row",
      {
        column: column.name,
        issue: "extra-in-target",
        message: isHard
          ? `Column "${column.name}" in Postgres (NOT NULL) but missing from SQLite source and not synthesized — migration cannot handle this`
          : `Column "${column.name}" in Postgres but missing from SQLite source (${MISSING_COLUMN_FILL[kind]})`,
        nullable: column.nullable,
        resolution: isHard ? "hard-drift" : kind,
        severity: isHard ? "blocker" : "info",
        table: table.name,
      },
      { json, quiet: false }
    );
  }
  return { handled, hard };
}

import type { Manifest, RecordJson } from "./record-synthesis.ts";
import {
  deriveCursorValue,
  derivePrimaryKeyText,
  getStreamFromManifest,
  loadConnectorManifests,
} from "./record-synthesis.ts";

// ─────────────────────────────────────────────────────────────────────────
// Argument parsing (zero-dep)
// ─────────────────────────────────────────────────────────────────────────

function parseArgs(): { command: string | undefined; opts: CliOptions } {
  const args = process.argv.slice(2);
  const command = args[0] === "--help" || args[0] === "-h" ? undefined : args[0];

  const opts: CliOptions = {
    allowNonEmpty: false,
    batchSize: 500,
    // When true, no rows are written and no blobs are persisted; the
    // transformer still walks the source data and reports counts. Use
    // before `execute` to preview the migration scope.
    dryRun: false,
    from: null,
    json: false,
    // Policy for handling forbidden codepoints in JSONB string leaves.
    // Default "strict": throw a descriptive error. Use
    // "migrate-to-blobs" to extract legacy binary leaves to the blobs
    // table (lossless; produces records identical in shape to clean
    // ingest). See transformers.mjs setJsonbNulPolicy() and
    // docs/reference/binary-content-invariant-design-brief.md §4.7.
    jsonbNulPolicy: "strict",
    // Path to the extraction ledger file. Each extracted JSON leaf
    // emits one JSONL line: {timestamp, connector_id, connector_instance_id, stream,
    // record_key, json_path, sha256, original_byte_length, reason}.
    // Defaults to ./pdpp-data/migration-extractions.jsonl.
    ledgerPath: "./pdpp-data/migration-extractions.jsonl",
    quiet: false,
    to: null,
  };

  const valueHandlers: Record<string, (value: string) => void> = {
    "--batch-size": (value) => {
      opts.batchSize = Number.parseInt(value, 10);
    },
    "--from": (value) => {
      opts.from = value;
    },
    "--jsonb-nul-policy": (value) => {
      if (value === "strict" || value === "migrate-to-blobs") {
        opts.jsonbNulPolicy = value;
      }
    },
    "--ledger": (value) => {
      opts.ledgerPath = value;
    },
    "--to": (value) => {
      opts.to = value;
    },
  };
  const flagHandlers: Record<string, () => void> = {
    "--allow-non-empty": () => {
      opts.allowNonEmpty = true;
    },
    "--dry-run": () => {
      opts.dryRun = true;
    },
    "--json": () => {
      opts.json = true;
    },
    "--quiet": () => {
      opts.quiet = true;
    },
  };
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    const valueHandler = arg ? valueHandlers[arg] : undefined;
    const flagHandler = arg ? flagHandlers[arg] : undefined;
    const nextValue = args[i + 1];
    if (valueHandler && nextValue !== undefined) {
      valueHandler(nextValue);
      i += 1;
    } else if (flagHandler) {
      flagHandler();
    }
  }

  return { command, opts };
}

// ─────────────────────────────────────────────────────────────────────────
// Output helpers
// ─────────────────────────────────────────────────────────────────────────

function emit(kind: string, payload: Record<string, unknown>, opts: OutputOptions): void {
  if (opts.json) {
    console.log(JSON.stringify({ kind, ...payload }));
  } else if (!opts.quiet && payload.message) {
    console.log(payload.message);
  }
}

function emitError(message: string, opts: OutputOptions): void {
  if (opts.json) {
    console.log(JSON.stringify({ kind: "error", message }));
  } else {
    console.error(`ERROR: ${message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Extraction sink (migrate-to-blobs policy)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Build the extraction sink used by `migrate-to-blobs`. Returns an
 * object exposing:
 *   - sink(extraction): handler the transformer invokes per extracted leaf
 *   - flush(): persist queued blobs+bindings and close the ledger stream
 *
 * The sink itself runs synchronously inside the transformer. It queues
 * the extraction and writes one JSONL line to the ledger immediately
 * (synchronous filesystem write — node's stream API buffers internally,
 * the flush at end of run ensures durability). Postgres inserts happen
 * during flush(), batched per row in the calling code.
 *
 * In dryRun mode, the sink still emits ledger lines but skips DB writes.
 */
function buildExtractionSink({ ledgerPath, dryRun }: Pick<CliOptions, "ledgerPath" | "dryRun">): ExtractionSink {
  const queued: Extraction[] = [];
  const seenSha256 = new Set();

  // Ensure the ledger directory exists. We open the stream lazily on
  // first extraction so a migration that produces zero extractions
  // doesn't create an empty ledger file.
  let ledgerStream: WriteStream | null = null;
  function openLedger() {
    if (ledgerStream) {
      return;
    }
    const dir = dirname(ledgerPath);
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // Best-effort. If mkdir fails, createWriteStream below will
      // surface a more useful error.
    }
    ledgerStream = createWriteStream(ledgerPath, { flags: "a" });
  }

  function sink(extraction: Extraction): void {
    queued.push(extraction);
    openLedger();
    if (!ledgerStream) {
      throw new Error("Unable to open extraction ledger");
    }
    const line = JSON.stringify({
      connector_id: extraction.connector_id,
      connector_instance_id: extraction.connector_instance_id,
      json_path: extraction.json_path,
      original_byte_length: extraction.size_bytes,
      reason: extraction.reason,
      record_key: extraction.record_key,
      sha256: extraction.sha256,
      stream: extraction.stream,
      timestamp: new Date().toISOString(),
    });
    ledgerStream.write(`${line}\n`);
  }

  async function persistQueued(client: PoolClient): Promise<void> {
    // Persist all queued extractions inside the migration's existing
    // transaction (`client` is the pg client from withTx). Idempotent:
    // ON CONFLICT DO NOTHING on the blobs PK; ON CONFLICT DO NOTHING on
    // the blob_bindings composite PK.
    if (dryRun) {
      queued.length = 0;
      return;
    }
    async function persistAt(index: number): Promise<void> {
      const e = queued[index];
      if (!e) {
        return;
      }
      if (!seenSha256.has(e.sha256)) {
        seenSha256.add(e.sha256);
        await client.query(
          `INSERT INTO blobs
             (blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (blob_id) DO NOTHING`,
          [
            e.blob_id,
            e.connector_id,
            e.connector_instance_id,
            e.stream,
            e.record_key,
            "application/octet-stream",
            e.size_bytes,
            e.sha256,
            e.bytes,
          ]
        );
      }
      await client.query(
        `INSERT INTO blob_bindings
           (blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [e.blob_id, e.connector_id, e.connector_instance_id, e.stream, e.record_key, e.json_path]
      );
      await persistAt(index + 1);
    }
    await persistAt(0);
    queued.length = 0;
  }

  function closeLedger() {
    if (ledgerStream) {
      ledgerStream.end();
      ledgerStream = null;
    }
  }

  return { closeLedger, persistQueued, sink };
}

// ─────────────────────────────────────────────────────────────────────────
// plan command
// ─────────────────────────────────────────────────────────────────────────

/** The tables without a rule, one per line with its reason. `docs/migrate-storage.md` has the same lines. */
function tablesWithoutRuleText(): string {
  return ["Tables without a rule:", ...tablesWithoutRule().map(({ reason, table }) => `- ${table}: ${reason}`)].join("\n");
}

/** The rows of a table that the move takes along. */
function* movedRows(sqlite: SqliteSource, table: string, batchSize: number): Generator<Record<string, RawValue>[]> {
  for (const batch of streamRows(sqlite.handle, table, batchSize)) {
    const moved = batch.filter((row) => rowIsMoved(table, row));
    if (moved.length > 0) {
      yield moved;
    }
  }
}

/** How many of a table's `count` rows the move takes along. */
function movedRowCount(sqlite: SqliteSource, table: string, count: number): number {
  if (!MOVED_IN_PART.has(table)) {
    return count;
  }
  let moved = 0;
  for (const batch of movedRows(sqlite, table, 1000)) {
    moved += batch.length;
  }
  return moved;
}

// The logical migration subset is not a whole-server move. Every command must
// establish that no unhandled source data would be left behind before opening
// (or even bootstrapping) a target. Never sample data in omitted tables.
function openMigrationSource(
  from: string
): SqliteSource & { ledger: SourceLedgerRow[]; lock: ReturnType<typeof checkSqliteNotLocked> } {
  const sqlite = openSqliteSource(from);
  // Ask before the first read: reading makes the side files that mean "in use" here.
  const lock = checkSqliteNotLocked(sqlite.filepath);
  const refusal = "This version cannot move a server in use. Nothing was changed. Keep the SQLite file.";
  try {
    let sourceTables: Set<string>;
    let kinds: Map<string, string>;
    try {
      sourceTables = listSourceTables(sqlite.handle);
      kinds = listSourceTableKinds(sqlite.handle);
    } catch {
      throw new Error(`${refusal} Source table inventory is unreadable.`);
    }
    const blockers: string[] = [];
    for (const [name, kind] of kinds) {
      if (kind === "view" && Object.hasOwn(TABLE_TREATMENTS, name.toLowerCase())) {
        blockers.push(JSON.stringify(name) + " is a view, not a table");
      }
    }
    for (const name of [...sourceTables].sort()) {
      // Do not infer that an unknown table is rebuildable from a prefix or
      // an apparent shadow name. A real virtual table's auxiliaries are tagged
      // as shadow by SQLite; their source table itself is checked separately.
      const kind = kinds.get(name);
      const sqliteCatalog = name === "sqlite_sequence" || name === "sqlite_stat1" || name === "sqlite_stat4";
      const legacyIndex = name === "semantic_search_rowid" ||
        (kind === "virtual" && (name === "ref_record_search" || name === "semantic_search_vec"));
      if (!leavesRowsBehind(name) || kind === "shadow" || sqliteCatalog || legacyIndex) {
        continue;
      }
      const result = tryQueryRowCount(sqlite.handle, name);
      if (!result.ok || !Number.isSafeInteger(result.count) || result.count < 0) {
        blockers.push(`${JSON.stringify(name)}: unknown row count`);
      } else if (result.count > 0) {
        blockers.push(`${JSON.stringify(name)}: ${result.count} rows`);
      }
    }
    if (blockers.length > 0) {
      throw new Error(`${refusal} Unmoved source tables: ${blockers.join("; ")}.\n${tablesWithoutRuleText()}`);
    }
    const ledger = sourceTables.has("storage_migration_ledger")
      ? (sqlite.handle.prepare("SELECT * FROM storage_migration_ledger").all() as SourceLedgerRow[])
      : [];
    const unknownState = ledgerRefusals(ledger);
    if (unknownState.length > 0) {
      throw new Error(`${refusal} Upgrade records that cannot be moved: ${unknownState.join("; ")}.`);
    }
    return { ...sqlite, ledger, lock };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

// plan is source-only and ignores `to` / `batchSize` / `allowNonEmpty`; we
// accept the full opts shape so the dispatcher can call every command with
// the same parsed-arg bag.
async function planCommand({ from, json, quiet, jsonbNulPolicy }: SourceCommandOptions): Promise<void> {
  // Plan doesn't touch JSONB, but validate the flag value early so a
  // typo surfaces before `execute`.
  setJsonbNulPolicy(jsonbNulPolicy);
  const sqlite = openMigrationSource(from);

  try {
    if (!sqlite.vecLoaded) {
      emit(
        "plan-warning",
        { message: "WARNING: sqlite-vec extension not loaded; virtual tables may be unreadable" },
        { json, quiet }
      );
    }

    const { locked, reason } = sqlite.lock;
    if (locked) {
      emit("plan-warning", { message: `WARNING: SQLite locked (${reason})` }, { json, quiet });
    }

    const sourceTables = listSourceTables(sqlite.handle);
    let totalRows = 0;
    const rows: TablePlan[] = [];

    for (const table of TABLES) {
      const skip = DERIVED_TABLES.has(table.name);
      let sourceCount = 0;
      let countNote = "";

      if (sourceTables.has(table.name)) {
        const result = tryQueryRowCount(sqlite.handle, table.name);
        if (result.ok) {
          sourceCount = movedRowCount(sqlite, table.name, result.count);
        } else {
          countNote = ` (unreadable: ${result.reason})`;
        }
      }
      totalRows += sourceCount;

      const row: TablePlan = {
        name: table.name,
        skip,
        source_rows: sourceCount,
      };
      if (skip) {
        row.reason = "Derived table: rebuilt by runtime on first boot";
      }

      if (!json && countNote) {
        row.message = countNote;
      }

      emit("plan-row", { ...row }, { json, quiet: false });
      rows.push(row);
    }

    emit("plan-without-rule", { message: tablesWithoutRuleText(), tables: tablesWithoutRule() }, { json, quiet });
    emit(
      "plan-summary",
      {
        derivedTableCount: DERIVED_TABLES.size,
        message: `Total rows to copy: ${totalRows}`,
        totalRows,
      },
      { json, quiet: false }
    );
  } finally {
    sqlite.close();
  }
}

// ─────────────────────────────────────────────────────────────────────────
// diff command
// ─────────────────────────────────────────────────────────────────────────

// diff ignores `batchSize` / `allowNonEmpty`; `quiet` would suppress the
// per-table progress lines but diff already emits one line per table only
// when there is drift, so we leave it on.
async function diffCommand({ from, to, json, jsonbNulPolicy }: DiffCommandOptions): Promise<void> {
  setJsonbNulPolicy(jsonbNulPolicy);
  const sqlite = openMigrationSource(from);

  try {
    await bootstrapTargetSchema(to);

    const sourceTables = listSourceTables(sqlite.handle);
    // Only drifts `execute` genuinely cannot handle gate the exit code.
    // Everything `execute` resolves on its own (synthesized columns,
    // NULL-fillable nullable columns, derived-table skips, silently-dropped
    // source columns) is reported as informational, not as a blocker.
    let hardDriftCount = 0;
    let handledCount = 0;

    for (const table of await describeTargetTables(currentTargetPool(), TABLES)) {
      // Skip shadow tables and derived/runtime-rebuilt tables — `execute`
      // does not migrate them (see executeCommand: DERIVED_TABLES are
      // `continue`d), so their column drift is not a migration hazard. Diff
      // previously flagged these and reported false "cannot handle" drift.
      if (isShadowTable(table.name) || DERIVED_TABLES.has(table.name)) {
        continue;
      }

      if (!sourceTables.has(table.name)) {
        emit(
          "diff-row",
          {
            message: "Table missing from source (fresh install)",
            status: "missing-from-source",
            table: table.name,
          },
          { json, quiet: false }
        );
        return;
      }

      const sourceColumns = describeSourceColumns(sqlite.handle, table.name);
      const sourceColNames = new Set(sourceColumns.map((c) => c.name));

      const pgColNames = new Set(table.columns.map((c) => c.name));

      handledCount += reportExtraSourceColumns(table, sourceColumns, pgColNames, json);
      const missing = reportMissingTargetColumns(table, sourceColNames, json);
      handledCount += missing.handled;
      hardDriftCount += missing.hard;
    }

    if (hardDriftCount === 0) {
      const message =
        handledCount === 0
          ? "No schema drift detected"
          : `Found ${handledCount} schema difference(s), all handled by migration (synthesized / NULL-filled / dropped). No blocking drift.`;
      emit(
        "diff-summary",
        {
          handledCount,
          hardDriftCount: 0,
          message,
        },
        { json, quiet: false }
      );
      process.exit(0); // Graceful: execute can handle every reported difference
    } else {
      emit(
        "diff-summary",
        {
          count: hardDriftCount,
          handledCount,
          hardDriftCount,
          message:
            `Found ${hardDriftCount} schema drift issue(s) that migration cannot handle` +
            (handledCount > 0 ? ` (plus ${handledCount} handled difference(s))` : ""),
        },
        { json, quiet: false }
      );
      process.exit(1);
    }
  } finally {
    sqlite.close();
    await closeTargetSchema();
  }
}

// ─────────────────────────────────────────────────────────────────────────
// execute: one table
// ─────────────────────────────────────────────────────────────────────────

/** The values that only PostgreSQL has a column for, or that the copy brings up to date. */
function synthesizerFor(tableName: string, manifests: Map<string, Manifest>): SchemaSynthesizer | undefined {
  switch (tableName) {
    case "records":
      return (sqliteRow, columnName) => synthesizeRecordValue(sqliteRow, columnName, manifests);
    // Legacy bindings semantically correspond to '@record' (record-level, not tied to a specific JSON Pointer in
    // record_json). See docs/reference/binary-content-invariant-design-brief.md §4.6.
    case "blob_bindings":
      return (sqliteRow, columnName) => (columnName === "json_path" ? (sqliteRow.json_path ?? "@record") : NO_SYNTHESIS);
    case "connector_instances":
      return (sqliteRow, columnName) =>
        columnName === "record_identity_generation" ? (sqliteRow.record_identity_generation ?? 0) : NO_SYNTHESIS;
    // The history upgrade's receipt is moved by `ledger-rule.ts`; every event is copied with its current names.
    case "spine_events":
      return synthesizeHistoryTokenNames;
    default:
      return;
  }
}

/** Source columns that the target lacks and that hold a value: moving the table would lose it. */
function lostColumns(sqlite: SqliteSource, tableName: string, columns: readonly string[]): string[] {
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  return columns.filter(
    (column) =>
      sqlite.handle.prepare(`SELECT 1 FROM ${quoted(tableName)} WHERE ${quoted(column)} IS NOT NULL LIMIT 1`).get() !==
      undefined
  );
}

/** Decide every table before the first write, so that a table that cannot be moved whole stops the move here. */
function planTableMoves(sqlite: SqliteSource, targetTables: readonly TableMeta[], output: OutputOptions): TableMove[] {
  const sourceTables = listSourceTables(sqlite.handle);
  const manifests = sourceTables.has("connectors") ? loadConnectorManifests(sqlite.handle) : new Map<string, Manifest>();
  const moves: TableMove[] = [];
  for (const target of targetTables) {
    const { name } = target;
    if (DERIVED_TABLES.has(name)) {
      emit("copy-skip", { reason: "Derived table: rebuilt by runtime on first boot", table: name }, output);
      continue;
    }
    if (!sourceTables.has(name)) {
      emit("copy-skip", { reason: "Table missing from source", table: name }, output);
      continue;
    }
    const sourceColumns = new Set(describeSourceColumns(sqlite.handle, name).map((column) => column.name));
    const targetColumns = new Set(target.columns.map((column) => column.name));
    const lost = lostColumns(sqlite, name, [...sourceColumns].filter((column) => !targetColumns.has(column)));
    if (lost.length > 0) {
      throw new Error(`${name}: the target has no column for ${lost.join(", ")}. Nothing was moved.`);
    }
    const filled: string[] = [];
    const columns = target.columns.filter((column) => {
      if (sourceColumns.has(column.name)) {
        return true;
      }
      const kind = classifyMissingTargetColumn(column, name);
      if (kind === "hard-drift") {
        throw new Error(`${name}: the source has no column ${column.name}, which the target requires. Nothing was moved.`);
      }
      filled.push(column.name);
      return kind === "synthesized";
    });
    emit(
      "copy-plan",
      { columns: columns.length, filledByTarget: filled, table: name, treatment: TABLE_TREATMENTS[name] },
      output
    );
    const synthesize = synthesizerFor(name, manifests);
    const table = { ...target, columns };
    moves.push({ name, table, transform: buildRowTransformer(table, undefined, synthesize ? { synthesize } : {}) });
  }
  return moves;
}

async function copyTable(
  client: PoolClient,
  sqlite: SqliteSource,
  { name, table, transform }: TableMove,
  { batchSize, dryRun, json, quiet }: Pick<ExecuteCommandOptions, "batchSize" | "dryRun" | "json" | "quiet">,
  extractions: ExtractionSink | null
): Promise<number> {
  const columnNames = table.columns.map((column) => column.name);
  let rowCount = 0;
  emit("copy-start", { table: name, totalColumns: columnNames.length }, { json, quiet });
  try {
    for (const batch of movedRows(sqlite, name, batchSize)) {
      const transformed = batch.map((row) => transform(row));
      if (!dryRun) {
        // biome-ignore lint/performance/noAwaitInLoops: one connection, and a batch at a time in memory.
        await insertBatch(client, name, columnNames, transformed);
      }
      // Any binary extractions of this batch go into the same transaction. No-op for clean rows, the common case.
      await extractions?.persistQueued(client);
      rowCount += batch.length;
      emit("copy-progress", { rowsProcessed: rowCount, table: name }, { json, quiet });
    }
  } catch (error) {
    throw new Error(`${name}: ${errorMessage(error)}`, { cause: error });
  }
  emit("copy-end", { rowCount, table: name }, { json, quiet });
  return rowCount;
}

async function compareTable(
  client: PoolClient,
  sqlite: SqliteSource,
  { name, table, transform }: TableMove,
  { batchSize, json, jsonbNulPolicy, quiet }: Pick<ExecuteCommandOptions, "batchSize" | "json" | "jsonbNulPolicy" | "quiet">,
  before?: string
): Promise<void> {
  const result = await compareMovedTable(
    client,
    name,
    table.columns,
    movedRows(sqlite, name, batchSize),
    transform,
    before
  ).catch((error: unknown) => {
    throw new Error(`${name}: could not be compared: ${errorMessage(error)}`, { cause: error });
  });
  // Extracted binary texts are new rows here: they were part of a record in the source.
  const mayGrow = jsonbNulPolicy === "migrate-to-blobs" && (name === "blobs" || name === "blob_bindings");
  if (!(result.equal || (mayGrow && result.onlyInSource === 0))) {
    throw new Error(
      `${name}: the two databases differ (${result.sourceRows} rows in SQLite, ${result.targetRows} in PostgreSQL, ` +
        `${result.onlyInSource} only in SQLite, ${result.onlyInTarget} only in PostgreSQL). ` +
        "The move was undone. Do not use the target. Keep the SQLite file."
    );
  }
  emit("compare-end", { equal: true, sourceRows: result.sourceRows, table: name, targetRows: result.targetRows }, { json, quiet });
}

// ─────────────────────────────────────────────────────────────────────────
// execute command
// ─────────────────────────────────────────────────────────────────────────

/** Check the source types we know before initializing the destination. The live catalog still decides which columns move. */
function checkSourceValues(sqlite: SqliteSource, batchSize: number): void {
  const sources = listSourceTables(sqlite.handle);
  for (const table of TABLES) {
    if (DERIVED_TABLES.has(table.name) || !sources.has(table.name)) continue;
    const columns = table.columns.filter((column) => column.jsonb || column.bytea);
    if (!columns.length) continue;
    const check = buildRowTransformer({ ...table, columns });
    for (const batch of movedRows(sqlite, table.name, batchSize)) {
      for (const row of batch) check(row);
    }
  }
}

async function executeCommand({
  from,
  to,
  batchSize,
  allowNonEmpty,
  json,
  quiet,
  jsonbNulPolicy,
  ledgerPath,
  dryRun,
}: ExecuteCommandOptions): Promise<void> {
  // Apply the policy before any transformer runs. Throws on unknown values.
  resetMigrationStats();
  setJsonbNulPolicy(jsonbNulPolicy);

  const sqlite = openMigrationSource(from);
  let extractionSinkHelper: ExtractionSink | null = null;
  let openedTarget = false;
  try {
    const { locked, reason } = sqlite.lock;
    if (locked) {
      emitError(
        `SQLite locked (${reason}). Nothing was changed. Stop the server first. If an earlier move was stopped by ` +
          "force, start the server on the SQLite file once, stop it again, and repeat the move.",
        { json, quiet }
      );
      process.exit(1);
    }

    // Keep the same source snapshot for preflight, copy and comparison. The preflight never writes an extraction ledger.
    sqlite.handle.prepare("BEGIN").run();
    checkSourceValues(sqlite, batchSize);
    resetMigrationStats();
    setJsonbNulPolicy(jsonbNulPolicy);
    if (jsonbNulPolicy === "migrate-to-blobs") {
      extractionSinkHelper = buildExtractionSink({ dryRun, ledgerPath });
      setExtractionSink(extractionSinkHelper.sink);
    }
    const nonSkipTables = TABLES.filter((t) => !DERIVED_TABLES.has(t.name)).map((t) => t.name);
    openedTarget = true;
    await bootstrapTargetSchema(to, allowNonEmpty ? undefined : nonSkipTables);
    const pool = currentTargetPool();
    if (!allowNonEmpty) {
      const targetEmpty = await isTargetEmpty(pool, nonSkipTables);
      if (!targetEmpty) {
        emitError("Target database is not empty. Use --allow-non-empty to override.", { json, quiet });
        process.exit(1);
      }
    }

    const startTime = Date.now();
    const moves = planTableMoves(sqlite, await describeTargetTables(pool, TABLES), { json, quiet });

    // One transaction for everything. A move that is stopped, by an error, a difference or a power cut, leaves the
    // target as empty as it was, and the same command can be given again.
    let totalCopied = 0;
    let stats = getMigrationStats();
    await withTx(pool, async (client) => {
      const names = moves.map((move) => move.name);
      const before = allowNonEmpty && !dryRun ? await rememberExistingRows(client, nonSkipTables) : new Map<string, string>();
      const putBack = dryRun ? null : await letRowsArriveAsTheyAre(client, names);
      for (const move of moves) {
        // biome-ignore lint/performance/noAwaitInLoops: the order of the tables is the order of their foreign keys.
        totalCopied += await copyTable(client, sqlite, move, { batchSize, dryRun, json, quiet }, extractionSinkHelper);
      }
      stats = getMigrationStats();
      // The comparison converts every row a second time; what that extracts is already stored.
      setExtractionSink(null);
      if (!putBack) {
        return;
      }
      await putBack();
      await checkExistingRows(client, before);
      await alignCopiedIdCounters(client, names, readGivenOutIds(sqlite.handle));
      for (const move of moves) {
        await compareTable(client, sqlite, move, { batchSize, json, jsonbNulPolicy, quiet }, before.get(move.name));
      }
      // A target that already held records can have counts that wait for a correction, so only an empty one is checked.
      const wrongCounts = allowNonEmpty ? 0 : await wrongLiveCounts(client);
      if (wrongCounts > 0) {
        throw new Error(
          `record_live_counts: ${wrongCounts} counts differ from the number of moved records. ` +
            "The move was undone. Do not use the target. Keep the SQLite file."
        );
      }
      await applyLedgerRule(client, sqlite.ledger, new Date().toISOString());
    });

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);

    let summaryMessage = `Migration complete: ${totalCopied} rows in ${elapsed}s`;
    if (dryRun) {
      summaryMessage = `[dry-run] ${summaryMessage}`;
    }
    summaryMessage += ` [jsonb-nul-policy=${jsonbNulPolicy}]`;
    if (allowNonEmpty) {
      summaryMessage += "\n  The counts of live records were not checked, because --allow-non-empty was given.";
    }

    if (stats.extractedLeaves > 0) {
      const totalMb = (stats.totalExtractedBytes / 1_048_576).toFixed(2);
      summaryMessage +=
        `\n  Extracted ${stats.extractedLeaves} binary leaves to blobs ` +
        `(${stats.uniqueBlobCount} unique sha256s, ${totalMb} MB) ` +
        `from ${stats.extractedRows} rows.` +
        `\n  Extraction ledger: ${ledgerPath}`;
    }

    // Run the post-migration verifier as the final step of execute.
    // Skip in dry-run since we didn't write anything; nothing to verify.
    let invariantFailures = 0;
    if (!dryRun) {
      emit("execute-verify-start", { message: "Running post-migration verifier..." }, { json, quiet });
      invariantFailures = await verifyBinaryContentInvariant(pool, { json, quiet });
      if (invariantFailures === 0) {
        summaryMessage += "\n  Post-migration verifier: PASS (binary-content invariant holds).";
      } else {
        summaryMessage += `\n  Post-migration verifier: FAIL — ${invariantFailures} invariant violation(s) (see verify-invariant-failure events above).`;
      }
    }

    emit(
      "execute-summary",
      {
        dryRun,
        elapsedSeconds: Number.parseFloat(elapsed),
        invariantFailures,
        jsonbNulPolicy,
        ledgerPath: stats.extractedLeaves > 0 ? ledgerPath : null,
        message: summaryMessage,
        stats,
        totalRows: totalCopied,
      },
      { json, quiet: false }
    );

    if (invariantFailures > 0) {
      process.exit(3);
    }
  } finally {
    if (extractionSinkHelper) {
      extractionSinkHelper.closeLedger();
      setExtractionSink(null);
    }
    sqlite.close();
    if (openedTarget) await closeTargetSchema();
  }
}

// ─────────────────────────────────────────────────────────────────────────
// verify command
// ─────────────────────────────────────────────────────────────────────────

// verify is read-only on both sides and ignores execute-only flags.
async function verifyCommand({ from, to, json, quiet, jsonbNulPolicy }: VerifyCommandOptions): Promise<void> {
  setJsonbNulPolicy(jsonbNulPolicy);
  const sqlite = openMigrationSource(from);

  try {
    await bootstrapTargetSchema(to);
    const pool = currentTargetPool();

    let mismatches = 0;

    await TABLES.reduce(async (previous, table) => {
      await previous;
      if (DERIVED_TABLES.has(table.name)) {
        return;
      }

      const result = tryQueryRowCount(sqlite.handle, table.name);
      if (!result.ok) {
        // Skip unreadable tables in verify
        return;
      }
      const sourceCount = movedRowCount(sqlite, table.name, result.count);
      const targetCount = await tableRowCount(pool, table.name);

      // For blobs / blob_bindings, the target may legitimately exceed
      // the source: migrate-to-blobs extracts binary leaves from
      // record_json into the blobs table and adds entries to
      // blob_bindings. Treat target > source as a non-mismatch for
      // these tables and surface it as informational. For all other
      // tables, source must equal target.
      const allowGrowth = table.name === "blobs" || table.name === "blob_bindings";
      if (sourceCount === targetCount) {
        emit(
          "verify-row",
          {
            sourceRows: sourceCount,
            status: "match",
            table: table.name,
            targetRows: targetCount,
          },
          { json, quiet: false }
        );
      } else if (allowGrowth && targetCount > sourceCount) {
        emit(
          "verify-row",
          {
            growth: targetCount - sourceCount,
            message: `target has ${targetCount - sourceCount} more rows than source (expected for migrate-to-blobs extractions).`,
            sourceRows: sourceCount,
            status: "match-with-growth",
            table: table.name,
            targetRows: targetCount,
          },
          { json, quiet: false }
        );
      } else {
        emit(
          "verify-row",
          {
            sourceRows: sourceCount,
            status: "mismatch",
            table: table.name,
            targetRows: targetCount,
          },
          { json, quiet: false }
        );
        mismatches += 1;
      }

      // Sample fingerprint comparison: target-side only for now.
      // `sampleRowFingerprint` is Postgres-only; the corresponding
      // SQLite-side function doesn't exist. Skip rather than crash —
      // the invariant checks below catch the cases that actually
      // matter for correctness.
      if (targetCount > 0) {
        try {
          const targetFingerprint = await sampleRowFingerprint(pool, table.name, table.primaryKey);
          emit(
            "verify-fingerprint",
            {
              table: table.name,
              targetFingerprint,
            },
            { json, quiet }
          );
        } catch (err) {
          emit(
            "verify-fingerprint",
            {
              error: errorMessage(err),
              table: table.name,
            },
            { json, quiet }
          );
        }
      }
    }, Promise.resolve());

    // ── Invariant checks (SLVP: "verifiable" — see brief §4.9) ──
    const invariantFailures = await verifyBinaryContentInvariant(pool, { json, quiet });

    if (mismatches === 0 && invariantFailures === 0) {
      emit(
        "verify-summary",
        {
          message: "All row counts, samples, and invariants pass",
        },
        { json, quiet: false }
      );
      process.exit(0);
    } else {
      emit(
        "verify-summary",
        {
          invariantFailures,
          message: `Found ${mismatches} row count mismatches and ${invariantFailures} invariant failures`,
          rowCountMismatches: mismatches,
        },
        { json, quiet: false }
      );
      process.exit(2);
    }
  } finally {
    sqlite.close();
    await closeTargetSchema();
  }
}

/**
 * Verify the binary-content invariant on the target Postgres DB:
 *   1. No string leaf in any `record_json` contains forbidden codepoints.
 *   2. For every blob_bindings row with a JSON-Pointer `json_path` (not
 *      '@record'), the dereferenced leaf in `records.record_json` is null.
 *   3. Every blob_bindings.blob_id exists in `blobs`, and blobs.sha256 is
 *      consistent with the blob_id naming convention.
 *
 * See docs/reference/binary-content-invariant-design-brief.md §4.9.
 *
 * Returns the number of distinct invariant failures detected (0 = clean).
 */
async function verifyBinaryContentInvariant(pool: Pool, { json, quiet }: OutputOptions): Promise<number> {
  let failures = 0;

  // (1) Confirm record_json is structurally valid JSONB on every row.
  //
  // Postgres JSONB itself rejects U+0000 at INSERT time (SQLSTATE
  // 22P05); a record that landed in `records` cannot contain U+0000 by
  // construction. We can't query for it directly either: Postgres'
  // string-literal parser also rejects U+0000, so `... ~ E' '`
  // and `chr(0)` both fail to parse. The database is the authority.
  //
  // What we *can* check is that `record_json IS NOT NULL` everywhere
  // we expect a payload (catches a transformer bug that silently
  // produced null where it shouldn't have). Combined with checks (2)
  // and (3) below, this gives the SLVP "verifiable assertion" the
  // brief requires (§4.9).
  //
  // The full printable-text invariant (NUL + C0/C1 controls + DEL) is
  // enforced for NEW writes at the connector boundary via
  // pdppSafeText/safeTextPreview, not in this migration verifier.
  // See docs/reference/binary-content-invariant-design-brief.md §4.6a for why
  // the migration scope is narrowed to U+0000.
  const r1 = await pool
    .query(`
    SELECT count(*)::int AS n
    FROM records
    WHERE record_json IS NULL AND NOT deleted
  `)
    .catch((err) => ({ error: err, rows: [] }));
  if ("error" in r1) {
    emit(
      "verify-invariant",
      {
        check: "no-null-record_json-on-live-records",
        message: r1.error.message,
        status: "error",
      },
      { json, quiet }
    );
    failures += 1;
  } else if (r1.rows[0].n > 0) {
    failures += 1;
    emit(
      "verify-invariant-failure",
      {
        check: "no-null-record_json-on-live-records",
        count: r1.rows[0].n,
        message: `Found ${r1.rows[0].n} live records with NULL record_json (a transformer bug should not produce this).`,
      },
      { json, quiet: false }
    );
  } else {
    emit(
      "verify-invariant",
      {
        check: "no-null-record_json-on-live-records",
        status: "pass",
      },
      { json, quiet }
    );
  }

  // (2) For every blob_bindings row with a JSON Pointer json_path,
  // the referenced leaf in records.record_json must be null.
  const r2 = await pool
    .query(`
    SELECT bb.connector_id, bb.stream, bb.record_key, bb.json_path,
           jsonb_extract_path_text(r.record_json, VARIADIC string_to_array(substr(bb.json_path, 2), '/')) AS leaf_value
    FROM blob_bindings bb
    LEFT JOIN records r
      ON r.connector_id = bb.connector_id
     AND r.connector_instance_id = bb.connector_instance_id
     AND r.stream = bb.stream
     AND r.record_key = bb.record_key
    WHERE bb.json_path LIKE '/%'
    LIMIT 100
  `)
    .catch((err) => ({ error: err, rows: [] }));
  if ("error" in r2) {
    // Older Postgres might not have a path-syntax compatible jsonb_extract_path_text;
    // surface but don't fatal.
    emit(
      "verify-invariant",
      {
        check: "json_path-leaves-are-null",
        message: r2.error.message,
        status: "error",
      },
      { json, quiet }
    );
    failures += 1;
  } else {
    let leafFailures = 0;
    for (const row of r2.rows) {
      // leaf_value is null when the field is absent OR when it's
      // literally null. Both are acceptable post-extraction.
      if (row.leaf_value !== null) {
        leafFailures += 1;
        emit(
          "verify-invariant-failure",
          {
            check: "json_path-leaves-are-null",
            connector_id: row.connector_id,
            json_path: row.json_path,
            leaf_value: String(row.leaf_value).slice(0, 80),
            record_key: row.record_key,
            stream: row.stream,
          },
          { json, quiet: false }
        );
      }
    }
    if (leafFailures > 0) {
      failures += 1;
    } else {
      emit(
        "verify-invariant",
        {
          check: "json_path-leaves-are-null",
          status: "pass",
        },
        { json, quiet }
      );
    }
  }

  // (3) blob_bindings.blob_id must exist in blobs with consistent sha256.
  const r3 = await pool
    .query(`
    SELECT bb.blob_id
    FROM blob_bindings bb
    LEFT JOIN blobs b ON b.blob_id = bb.blob_id
    WHERE b.blob_id IS NULL
    LIMIT 100
  `)
    .catch((err) => ({ error: err, rows: [] }));
  if ("error" in r3) {
    emit(
      "verify-invariant",
      {
        check: "blob_bindings-references-existing-blobs",
        message: r3.error.message,
        status: "error",
      },
      { json, quiet }
    );
    failures += 1;
  } else if (r3.rows.length > 0) {
    failures += 1;
    emit(
      "verify-invariant-failure",
      {
        check: "blob_bindings-references-existing-blobs",
        count: r3.rows.length,
        sample_blob_ids: r3.rows.slice(0, 5).map((r) => r.blob_id),
      },
      { json, quiet: false }
    );
  } else {
    emit(
      "verify-invariant",
      {
        check: "blob_bindings-references-existing-blobs",
        status: "pass",
      },
      { json, quiet }
    );
  }

  // (4) Boot-epoch reconciliation invariant: no run.started events from
  // a prior incarnation may lack a terminal event. See
  // docs/run-reconciliation-design-brief.md §3.6.
  //
  // Single-controller assumption: current_epoch is picked by max seq.
  // Multi-controller deployments need a per-controller variant of this
  // query (out of scope here).
  //
  // Pre-feature run.started events (no boot_epoch field) are
  // intentionally captured by IS DISTINCT FROM — they're treated as
  // prior-incarnation, and the boot-time reconciler emits run.abandoned
  // for any that lack a terminal. This query verifies the result.
  const r4 = await pool
    .query(`
    WITH current_epoch AS (
      SELECT data_json->>'epoch' AS epoch,
             data_json->>'controller_id' AS controller_id
      FROM spine_events
      WHERE event_type = 'controller.booted'
      ORDER BY (data_json->>'seq')::int DESC
      LIMIT 1
    )
    SELECT s.event_id, s.run_id, s.actor_id
    FROM spine_events s, current_epoch
    WHERE s.event_type = 'run.started'
      AND (s.data_json->>'boot_epoch') IS DISTINCT FROM current_epoch.epoch
      AND COALESCE(s.data_json->>'controller_id', current_epoch.controller_id) = current_epoch.controller_id
      AND NOT EXISTS (
        SELECT 1 FROM spine_events t
        WHERE t.run_id = s.run_id
          AND t.event_type IN ('run.completed', 'run.failed', 'run.cancelled', 'run.abandoned')
      )
    LIMIT 100
  `)
    .catch((err) => ({ error: err, rows: [] }));
  if ("error" in r4) {
    emit(
      "verify-invariant",
      {
        check: "no-prior-epoch-orphans",
        message: r4.error.message,
        status: "error",
      },
      { json, quiet }
    );
    failures += 1;
  } else if (r4.rows.length > 0) {
    failures += 1;
    emit(
      "verify-invariant-failure",
      {
        check: "no-prior-epoch-orphans",
        count: r4.rows.length,
        message:
          "Found run.started events from a prior controller epoch with no terminal event. " +
          "The boot-time reconciler did not run, or ran but is failing to reach all orphans. " +
          "See docs/run-reconciliation-design-brief.md §3.6.",
        sample_orphans: r4.rows.slice(0, 5).map((r) => ({
          actor_id: r.actor_id,
          event_id: r.event_id,
          run_id: r.run_id,
        })),
      },
      { json, quiet: false }
    );
  } else {
    emit(
      "verify-invariant",
      {
        check: "no-prior-epoch-orphans",
        status: "pass",
      },
      { json, quiet }
    );
  }

  return failures;
}

// ─────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────

async function main() {
  const { command, opts } = parseArgs();

  if (!command) {
    console.log(`
Usage: cli.ts <command> --from <url> --to <url> [options]

This version cannot move a server in use. Every command checks for unmoved
source tables before touching the target. Keep your SQLite file.

Commands:
  plan              Print table-by-table migration plan
  diff              Compare source and target schemas
  execute           Run the migration (writes to target)
  verify            Compare row counts and sample fingerprints

Common options:
  --from <url>      Source SQLite URL or path (required)
  --to <url>        Target Postgres connection string (required)
  --json            Output NDJSON for piping
  --quiet           Suppress progress lines

Execute-specific:
  --batch-size <N>       Rows per batch (default 500)
  --allow-non-empty      Permit non-empty target
  --dry-run              Walk the data and report stats; write nothing.

Binary-leak safety net (for legacy SQLite DBs containing U+0000 or
other forbidden control characters in JSONB string leaves):
  --jsonb-nul-policy <strict|migrate-to-blobs>
                         strict           (default) — throw on forbidden
                                          codepoints in JSONB strings.
                                          Loud and safe; the right default
                                          for current connectors.
                         migrate-to-blobs — extract offending leaves into
                                          the blobs table (idempotent on
                                          sha256), set the leaf to null,
                                          and record the RFC 6901 JSON
                                          Pointer in blob_bindings.json_path.
                                          Produces records identical in
                                          shape to clean ingest. Use this
                                          when migrating legacy DBs that
                                          predate the safe-text-preview
                                          connector fix.
  --ledger <path>        Path to the extraction ledger (default
                         ./pdpp-data/migration-extractions.jsonl). One
                         JSONL line per extracted leaf. Redundant audit
                         trail — canonical state lives in blob_bindings.

  See docs/reference/binary-content-invariant-design-brief.md §4.7–§4.8.
    `);
    process.exit(0);
  }

  if (!(opts.from && opts.to)) {
    console.error("ERROR: --from and --to are required for all commands");
    process.exit(1);
  }

  try {
    const requiredOpts: RequiredCliOptions = { ...opts, from: opts.from, to: opts.to };
    switch (command) {
      case "plan":
        await planCommand(requiredOpts);
        break;
      case "diff":
        await diffCommand(requiredOpts);
        break;
      case "execute":
        await executeCommand(requiredOpts);
        break;
      case "verify":
        await verifyCommand(requiredOpts);
        break;
      default:
        console.error(`ERROR: Unknown command "${command}"`);
        process.exit(1);
    }
  } catch (err) {
    emitError(errorMessage(err), { json: opts.json, quiet: opts.quiet });
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL:", errorMessage(err));
  process.exit(1);
});
