// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compareStrings } from "./compare-strings.ts";
import type { Diagnosis, DiagnosticDescriptors, ObservationSnapshot } from "./observations.ts";
import {
  deriveDiagnosis,
  isObservationIdSyntax,
  isObservedFact,
  isRuntimeDefect,
  validateDiagnosticDescriptors,
} from "./observations.ts";

/** Per source on this device, plus a global bound across sources sharing the state directory. */
export const OBSERVATION_RUNS_PER_SOURCE = 8;
export const OBSERVATION_RUNS_PER_DIRECTORY = 32;
export const OBSERVATION_RECORD_MAX_BYTES = 1024 * 1024;

// Stable, separate from all durable outbox and blob-spool names and cleanup paths.
const STORE_DIR = "collector-observations";
const STORE_FILE = "runs.sqlite";
const APPLICATION_ID = 1_346_654_287; // PDPO
const MAX_DATABASE_BYTES = 40 * 1024 * 1024;
const TRAILING_SLASHES_RE = /\/+$/u;

export interface LocalObservationIdentity {
  readonly baseUrl: string;
  readonly connectorId: string;
  readonly deviceId: string;
  /** Existing collector-owned durable state path, not a path supplied by a frame. */
  readonly queuePath: string;
  readonly sourceInstanceId: string;
}

export interface LocalObservationRecordInput {
  readonly descriptors: DiagnosticDescriptors;
  readonly doneBasis: readonly string[];
  readonly runId: string;
  readonly snapshot: ObservationSnapshot;
}

export interface LocalObservationRecord extends LocalObservationRecordInput {
  readonly diagnosis: Diagnosis;
  readonly recordedAt: string;
}

type ErrorCode = "storage_unavailable" | "record_invalid" | "record_oversize" | "record_conflict";

export class LocalObservationStoreError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    // Never emit paths, identities, SQLite values or connector data to generic handling.
    super(`local observation store: ${code}`);
    this.code = code;
    this.name = "LocalObservationStoreError";
  }
}

function reject(code: ErrorCode): never {
  throw new LocalObservationStoreError(code);
}

function requireId(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || Buffer.byteLength(value) > 256) {
    return reject("record_invalid");
  }
  return value;
}

function scopedKey(input: LocalObservationIdentity): string {
  const url = URL.parse(input.baseUrl);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    Buffer.byteLength(url.pathname) > 2048
  ) {
    return reject("storage_unavailable");
  }
  const authority = url.origin + url.pathname.replace(TRAILING_SLASHES_RE, "");
  return createHash("sha256")
    .update(
      JSON.stringify([
        authority,
        requireId(input.deviceId),
        requireId(input.sourceInstanceId),
        requireId(input.connectorId),
      ])
    )
    .digest("hex");
}

function ifMissing(create: () => void): void {
  try {
    create();
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
}

function checkJournals(file: string, uid: number): void {
  // SQLite may recover a hot rollback journal, but no linked or foreign sidecar
  // may point that I/O outside the owner-local directory. We never use WAL.
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (
      sidecar &&
      (suffix !== "-journal" ||
        !sidecar.isFile() ||
        sidecar.uid !== uid ||
        sidecar.nlink !== 1 ||
        sidecar.mode % 0o1_0000 !== 0o600 ||
        sidecar.size > MAX_DATABASE_BYTES * 2)
    ) {
      reject("storage_unavailable");
    }
  }
}

function stateFile(queuePath: string, readOnly: boolean): string {
  // Node exposes owner/mode on POSIX, not the Windows ACL. Do not advertise on
  // a host where we cannot establish this owner-local storage boundary.
  const uid = process.getuid?.();
  if (uid === undefined || queuePath === ":memory:" || !queuePath.trim()) {
    return reject("storage_unavailable");
  }
  const parent = realpathSync(dirname(resolve(queuePath)));
  const directory = join(parent, STORE_DIR);
  if (!readOnly) {
    ifMissing(() => mkdirSync(directory, { mode: 0o700 }));
  }
  const policy = lstatSync(directory);
  if (!policy.isDirectory() || policy.uid !== uid || policy.mode % 0o1_0000 !== 0o700) {
    return reject("storage_unavailable");
  }
  const file = join(directory, STORE_FILE);
  if (!readOnly) {
    ifMissing(() => closeSync(openSync(file, "wx", 0o600)));
  }
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.uid !== uid ||
    stat.nlink !== 1 ||
    stat.mode % 0o1_0000 !== 0o600 ||
    stat.size > MAX_DATABASE_BYTES ||
    realpathSync(file) !== file
  ) {
    return reject("storage_unavailable");
  }
  checkJournals(file, uid);
  return file;
}

const ACTIONS = new Set<unknown>([
  "manual_action_required",
  "not_retriable",
  "refresh_credentials",
  "retry_by_runtime",
  "retry_on_connector_upgrade",
  "unknown",
  "update_selector",
  "upstream_unblock",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSuggestion(value: unknown): value is NonNullable<ObservationSnapshot["connector_suggestions"]>[number] {
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    value.attribution === "connector" &&
    ACTIONS.has(value.action) &&
    (value.origin === "skip_result" || value.origin === "done_error")
  );
}

function snapshotPayload(input: unknown): ObservationSnapshot {
  if (!isRecord(input)) {
    return reject("record_invalid");
  }
  const { facts, defects, truncated, connector_suggestions: suggestions } = input;
  if (
    typeof truncated !== "boolean" ||
    !Array.isArray(facts) ||
    facts.length > 256 ||
    !facts.every(isObservedFact) ||
    !Array.isArray(defects) ||
    defects.length > 8 ||
    !defects.every(isRuntimeDefect) ||
    (suggestions !== undefined &&
      (!Array.isArray(suggestions) || suggestions.length > 16 || !suggestions.every(isSuggestion)))
  ) {
    return reject("record_invalid");
  }
  return { defects, facts, truncated, ...(suggestions === undefined ? {} : { connector_suggestions: suggestions }) };
}

function basisPayload(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 256 || !value.every(isObservationIdSyntax)) {
    return reject("record_invalid");
  }
  return value;
}

function descriptorPayload(value: unknown): DiagnosticDescriptors {
  try {
    return validateDiagnosticDescriptors(value);
  } catch {
    return reject("record_invalid");
  }
}

function payload(input: LocalObservationRecordInput): string {
  const record = {
    descriptors: descriptorPayload(input.descriptors),
    doneBasis: basisPayload(input.doneBasis),
    snapshot: snapshotPayload(input.snapshot),
  };
  // Object key order is not part of a diagnostic fact; preserve array/record order.
  const encoded = JSON.stringify(record, (_key, entry: unknown) =>
    isRecord(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort(compareStrings)
            .map((name) => [name, entry[name]])
        )
      : entry
  );
  if (Buffer.byteLength(encoded) > OBSERVATION_RECORD_MAX_BYTES) {
    return reject("record_oversize");
  }
  return encoded;
}

interface ObservationRow {
  readonly payload_json: string;
  readonly recorded_at: string;
  readonly run_id: string;
}

function decode(row: ObservationRow): LocalObservationRecord {
  if (Buffer.byteLength(row.payload_json) > OBSERVATION_RECORD_MAX_BYTES) {
    return reject("record_oversize");
  }
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json);
  } catch {
    return reject("record_invalid");
  }
  if (!isRecord(value)) {
    return reject("record_invalid");
  }
  const descriptors = descriptorPayload(value.descriptors);
  const snapshot = snapshotPayload(value.snapshot);
  const doneBasis = basisPayload(value.doneBasis);
  return {
    descriptors,
    diagnosis: deriveDiagnosis({ basis: doneBasis, descriptors, facts: snapshot.facts }),
    doneBasis,
    recordedAt: row.recorded_at,
    runId: requireId(row.run_id),
    snapshot,
  };
}

const SQL = {
  existing: "SELECT payload_json FROM observation_runs WHERE scope = ? AND run_id = ?",
  get: "SELECT run_id, payload_json, recorded_at FROM observation_runs WHERE scope = ? AND run_id = ?",
  insert: "INSERT INTO observation_runs (scope, run_id, payload_json, recorded_at) VALUES (?, ?, ?, ?)",
  latest: "SELECT run_id, payload_json, recorded_at FROM observation_runs WHERE scope = ? ORDER BY seq DESC LIMIT 1",
  pruneDirectory:
    "DELETE FROM observation_runs WHERE seq IN (SELECT seq FROM observation_runs ORDER BY seq DESC LIMIT -1 OFFSET ?)",
  pruneSource:
    "DELETE FROM observation_runs WHERE seq IN (SELECT seq FROM observation_runs WHERE scope = ? ORDER BY seq DESC LIMIT -1 OFFSET ?)",
  schema: `
    CREATE TABLE observation_runs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL CHECK(length(scope) = 64),
      run_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      UNIQUE(scope, run_id)
    ) STRICT;
    CREATE INDEX observation_runs_scope ON observation_runs(scope, seq DESC);
    PRAGMA application_id = 1346654287;
    PRAGMA user_version = 1;
  `,
} as const;

function inWrite<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function isObservationDatabase(db: DatabaseSync): boolean {
  return (
    db.prepare("PRAGMA application_id").get()?.application_id === APPLICATION_ID &&
    db.prepare("PRAGMA user_version").get()?.user_version === 1
  );
}

function openDatabase(queuePath: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(stateFile(queuePath, readOnly), { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 25; PRAGMA temp_store = MEMORY;");
    // A reader must not initialize a database, repair the on-disk schema or
    // silently create a new store. SQLite refuses a read-only hot recovery.
    if (readOnly) {
      if (!isObservationDatabase(db)) {
        return reject("storage_unavailable");
      }
      db.prepare(SQL.latest);
      return db;
    }
    if (db.prepare("PRAGMA page_size").get()?.page_size !== 4096) {
      return reject("storage_unavailable");
    }
    // No WAL or file-backed temp tables. The rollback journal is bounded by
    // this database's pages, remains in the same private directory, and is
    // removed on normal commit. Free pages do not keep retired payloads.
    db.exec("PRAGMA synchronous = FULL;");
    inWrite(db, () => {
      const appId = db.prepare("PRAGMA application_id").get()?.application_id;
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (appId === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) {
        db.exec(SQL.schema);
      } else if (!(appId === APPLICATION_ID && version === 1)) {
        reject("storage_unavailable");
      }
    });
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;");
    // 10,240 x 4096 pages = 40 MiB. Refuse a different page layout.
    if (db.prepare("PRAGMA max_page_count = 10240").get()?.max_page_count !== 10_240) {
      reject("storage_unavailable");
    }
    db.prepare(SQL.latest);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Device-local only. No queue table, remote client, or general progress event refers to this store. */
export class LocalObservationStore {
  readonly #db: DatabaseSync;
  readonly #scope: string;
  readonly #readOnly: boolean;

  constructor(identity: LocalObservationIdentity, options?: { readonly readOnly?: true }) {
    try {
      this.#scope = scopedKey(identity);
      this.#readOnly = options?.readOnly === true;
      this.#db = openDatabase(identity.queuePath, this.#readOnly);
    } catch (error) {
      if (error instanceof LocalObservationStoreError) {
        throw error;
      }
      reject("storage_unavailable");
    }
  }

  close(): void {
    LocalObservationStore.#use(() => this.#db.close());
  }

  put(input: LocalObservationRecordInput): void {
    if (this.#readOnly) {
      reject("storage_unavailable");
    }
    const runId = requireId(input.runId);
    const encoded = payload(input);
    LocalObservationStore.#use(() =>
      inWrite(this.#db, () => {
        const old = this.#db.prepare(SQL.existing).get(this.#scope, runId);
        if (old) {
          if (old.payload_json !== encoded) {
            reject("record_conflict");
          }
          return;
        }
        this.#db.prepare(SQL.insert).run(this.#scope, runId, encoded, new Date().toISOString());
        this.#db.prepare(SQL.pruneSource).run(this.#scope, OBSERVATION_RUNS_PER_SOURCE);
        this.#db.prepare(SQL.pruneDirectory).run(OBSERVATION_RUNS_PER_DIRECTORY);
      })
    );
  }

  get(runId: string): LocalObservationRecord | null {
    return this.#read(SQL.get, this.#scope, requireId(runId));
  }

  latest(): LocalObservationRecord | null {
    return this.#read(SQL.latest, this.#scope);
  }

  #read(sql: typeof SQL.get | typeof SQL.latest, ...args: string[]): LocalObservationRecord | null {
    return LocalObservationStore.#use(() => {
      const row = this.#db.prepare(sql).get(...args);
      if (!row) {
        return null;
      }
      if (
        typeof row.payload_json !== "string" ||
        typeof row.run_id !== "string" ||
        typeof row.recorded_at !== "string"
      ) {
        return reject("record_invalid");
      }
      const { payload_json, run_id, recorded_at } = row;
      return decode({ payload_json, recorded_at, run_id });
    });
  }

  static #use<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof LocalObservationStoreError) {
        throw error;
      }
      return reject("storage_unavailable");
    }
  }
}

/** Explicit owner-local read; never called by upload, generic status, or telemetry. */
export function readLatestCollectorObservation(identity: LocalObservationIdentity): LocalObservationRecord | null {
  const store = new LocalObservationStore(identity, { readOnly: true });
  try {
    return store.latest();
  } finally {
    store.close();
  }
}
