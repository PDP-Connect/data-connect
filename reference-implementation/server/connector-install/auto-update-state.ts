// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable state of automatic connector updates. It lives in the database next to the install records
 * (table `connector_auto_update_state`, one row per connector plus one row for the owner's switch), in a
 * JSON file only when the install store is a file store (`PDPP_CONNECTOR_PRELOAD_DIR`).
 *
 * Every row carries a version. A write names the version it read and fails when another writer got there
 * first (compare-and-swap), so two writers never silently overwrite each other. A row that exists but cannot
 * be read is an error, never "no history": the updater then does nothing for that connector (it fails closed).
 * A row that does not exist is the default (switch on, nothing held, nothing skipped).
 *
 * Per connector the row holds, bound to digests: the previous-install history row that rollback reuses; the
 * write-ahead `intent` of a swap in flight (written before activation, cleared when the swap is done; startup
 * reconciliation settles it); the `phase` of an update waiting for its first syncs, with the first run of each
 * source as durable evidence; the per-digest unattended `attempts`; the `rollbacks` per digest; and the set of
 * `skipped` digests that are never offered or installed again.
 */
import { lstatSync, mkdirSync, realpathSync, renameSync, type Stats, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorInstallRecord } from "./index.ts";
import { checkConfinedFile, readConfinedFile } from "./local-source.ts";
import type { UpdateHoldReason } from "./update-classifier.ts";

export type AutoUpdatePhaseName =
  /** An update installed on its own; waiting for the first sync of each source after it. */
  | "verifying-first-sync"
  /** DataConnect went back to the previous version; waiting for the first sync after that. */
  | "verifying-rollback-sync";

export interface HeldUpdate {
  readonly at: string;
  readonly digest: string;
  readonly kinds: readonly string[];
  readonly reason: UpdateHoldReason;
  readonly version: string | null;
}

export interface SkippedDigest {
  readonly at: string;
  /** Why it was skipped. `two_tries`: two rollbacks and the older version failed between them, so the update may be innocent. Unset reads as `stopped_sync`. */
  readonly cause?: "stopped_sync" | "two_tries";
  readonly digest: string;
  readonly version: string | null;
}

/** The first settled run of one source after a swap. It is written once and never replaced. */
export interface FirstRunEvidence {
  readonly runId: string | null;
  readonly startedAt: string;
  readonly status: "failed" | "succeeded";
}

/** A swap that was started and has not been finished. Written before the install is activated. */
export interface SwapIntent {
  readonly fromDigest: string;
  readonly kind: "auto" | "rollback";
  /** The sync before the swap, per source: did it succeed. A failed first sync blames the update only if it did. */
  readonly previousSucceeded: Readonly<Record<string, boolean>>;
  /** The install the swap replaces. Kept here so a swap that stopped before it was finished can still become the history row. */
  readonly replaced?: ConnectorInstallRecord | undefined;
  readonly startedAt: string;
  readonly toDigest: string;
  readonly toVersion: string | null;
}

export interface AutoUpdatePhase {
  readonly digest: string;
  readonly evidence: Readonly<Record<string, FirstRunEvidence>>;
  /** The digest this phase's swap replaced. For a first-sync phase, the one rollback goes back to. */
  readonly fromDigest: string;
  readonly name: AutoUpdatePhaseName;
  readonly previousSucceeded: Readonly<Record<string, boolean>>;
  /** ISO time the swap started. A run started at or after it ran on `digest`: the swap needs the lifecycle lock, no run is in flight. */
  readonly since: string;
  /** ISO time the unattended update installed, kept through the rollback phase for the sentence. */
  readonly updatedAt: string;
  readonly version: string | null;
}

export interface ConnectorAutoUpdateState {
  /** Unattended installs per digest. At most two. The second waits until the version before it synced successfully again. */
  attempts?: Readonly<Record<string, { readonly awaitingOldSuccess: boolean; readonly count: number; /** After a rollback the older version failed too. Kept, so a skip after a second rollback says which case it was. */ readonly olderFailed?: boolean; /** When the old version was found failing too: only a sync after this time clears the wait. */ readonly since?: string }>> | undefined;
  /** Updates whose automatic install failed (not one postponed by a held lock). Settings says so until that version or a newer one installs. */
  failedAttempt?: { readonly at: string; readonly digest: string; readonly version: string | null } | undefined;
  /** The update held for the owner: the one the classifier would not install on its own. */
  held?: HeldUpdate | undefined;
  intent?: SwapIntent | undefined;
  /** A first sync failed after an update and rollback itself failed: that update may be the cause. */
  maybeCause?: { readonly at: string; readonly digest: string } | undefined;
  /** Reconciliation found state it could not place. No unattended swap happens for this connector until the owner updates by hand. */
  blocked?: { readonly at: string; readonly reason: string } | undefined;
  phase?: AutoUpdatePhase | undefined;
  /** The previous-install history row: the install the last swap replaced. Rollback restores it. */
  previous?: ConnectorInstallRecord | undefined;
  /** Rollbacks per digest rolled back from. A second rollback of one digest skips it. */
  rollbacks?: Readonly<Record<string, number>> | undefined;
  /** The set of digests never offered or installed again. A newer digest is not in it, so it stays eligible. */
  skipped?: readonly SkippedDigest[] | undefined;
  /** ISO time of the last install of this connector, manual or automatic. */
  updatedAt?: string | undefined;
  /** The version string installed at `updatedAt`. */
  updatedVersion?: string | null | undefined;
}

export interface VersionedAutoUpdateState {
  readonly state: ConnectorAutoUpdateState;
  readonly version: number;
}

export class AutoUpdateStateUnreadableError extends Error {
  readonly code = "auto_update_state_unreadable";
  constructor(key: string, cause?: unknown) {
    super(`Automatic update state "${key}" cannot be read.`, cause === undefined ? undefined : { cause });
    this.name = "AutoUpdateStateUnreadableError";
  }
}

export class AutoUpdateStateConflictError extends Error {
  readonly code = "auto_update_state_conflict";
  constructor(key: string) {
    super(`Automatic update state "${key}" changed while it was being updated.`);
    this.name = "AutoUpdateStateConflictError";
  }
}

export interface AutoUpdateStateStore {
  /** Every connector's state. Used by the owner's pages. */
  all: () => Promise<Record<string, ConnectorAutoUpdateState>>;
  /** Replaces one connector's state when its version is still `expectedVersion`. False when another writer got there first. `undefined` removes it. */
  compareAndWrite: (connectorId: string, expectedVersion: number, state: ConnectorAutoUpdateState | undefined) => Promise<boolean>;
  connector: (connectorId: string) => Promise<ConnectorAutoUpdateState>;
  /** The owner's switch. An unreadable switch reads as off: nothing installs unattended on a guess. */
  enabled: () => Promise<boolean>;
  /** Read-modify-write with retry on conflict. The mutation sees the freshest state and may return `undefined` to remove it. */
  mutate: (
    connectorId: string,
    change: (state: ConnectorAutoUpdateState) => ConnectorAutoUpdateState | undefined
  ) => Promise<ConnectorAutoUpdateState>;
  read: (connectorId: string) => Promise<VersionedAutoUpdateState>;
  setEnabled: (enabled: boolean) => Promise<void>;
}

/** One key, one JSON value, one version. File and database stores both satisfy it. */
interface RowBackend {
  get: (key: string) => Promise<{ json: string; version: number } | null>;
  list: () => Promise<{ json: string; key: string; version: number }[]>;
  /** Insert (expectedVersion 0) or replace (expectedVersion = stored version). Null `json` deletes. True when it applied. */
  put: (key: string, json: string | null, expectedVersion: number) => Promise<boolean>;
}

const OWNER_KEY = "owner";
const CONNECTOR_PREFIX = "connector:";
const MAX_CONFLICT_RETRIES = 8;

function parseState(key: string, json: string): ConnectorAutoUpdateState {
  try {
    const value: unknown = JSON.parse(json);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as ConnectorAutoUpdateState;
  } catch (cause) {
    throw new AutoUpdateStateUnreadableError(key, cause);
  }
  throw new AutoUpdateStateUnreadableError(key);
}

function createStore(rows: RowBackend): AutoUpdateStateStore {
  const read = async (connectorId: string): Promise<VersionedAutoUpdateState> => {
    const key = `${CONNECTOR_PREFIX}${connectorId}`;
    const row = await rows.get(key);
    return row ? { state: parseState(key, row.json), version: row.version } : { state: {}, version: 0 };
  };
  const compareAndWrite: AutoUpdateStateStore["compareAndWrite"] = (connectorId, expectedVersion, state) =>
    rows.put(`${CONNECTOR_PREFIX}${connectorId}`, state === undefined ? null : JSON.stringify(state), expectedVersion);
  return {
    async all() {
      const out: Record<string, ConnectorAutoUpdateState> = {};
      for (const row of await rows.list()) {
        if (!row.key.startsWith(CONNECTOR_PREFIX)) continue;
        try {
          out[row.key.slice(CONNECTOR_PREFIX.length)] = parseState(row.key, row.json);
        } catch {
          // An unreadable row is shown as no state; the updater itself fails closed on it.
        }
      }
      return out;
    },
    compareAndWrite,
    async connector(connectorId) {
      return (await read(connectorId)).state;
    },
    async enabled() {
      try {
        const row = await rows.get(OWNER_KEY);
        if (!row) return true;
        const value = parseState(OWNER_KEY, row.json) as { autoInstall?: unknown };
        return value.autoInstall !== false;
      } catch {
        return false;
      }
    },
    async mutate(connectorId, change) {
      for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
        // biome-ignore lint/performance/noAwaitInLoops: Each retry must see the freshest row.
        const { state, version } = await read(connectorId);
        const next = change(state);
        if (await compareAndWrite(connectorId, version, next)) return next ?? {};
      }
      throw new AutoUpdateStateConflictError(connectorId);
    },
    read,
    async setEnabled(enabled) {
      for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
        // biome-ignore lint/performance/noAwaitInLoops: Each retry must see the freshest row.
        const row = await rows.get(OWNER_KEY);
        if (await rows.put(OWNER_KEY, JSON.stringify({ autoInstall: enabled }), row?.version ?? 0)) return;
      }
      throw new AutoUpdateStateConflictError(OWNER_KEY);
    },
  };
}

interface FileShape {
  rows: Record<string, { json: string; version: number }>;
}

/** One JSON file in the data directory, for the file install store. Single process: read and write happen without an await between them. */
export function createFileAutoUpdateStateStore(dataDir: string): AutoUpdateStateStore {
  const filename = "connector-auto-update-state.json";
  const path = join(dataDir, filename);
  const load = (): FileShape => {
    let value: unknown;
    try {
      // This fixed, server-owned runtime file is data, not connector policy.
      // Only a missing initial path is a default row; a changed or unreadable file fails closed.
      let initial: Stats;
      try {
        initial = lstatSync(path);
      } catch (cause) {
        if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") return { rows: {} };
        throw cause;
      }
      if (!initial.isFile()) throw new AutoUpdateStateUnreadableError("file");
      const file = checkConfinedFile(realpathSync(dataDir), filename, "Automatic update state");
      if (file.stat.dev !== initial.dev || file.stat.ino !== initial.ino) {
        throw new AutoUpdateStateUnreadableError("file");
      }
      value = JSON.parse(readConfinedFile(file, initial.size).toString("utf8"));
    } catch (cause) {
      throw new AutoUpdateStateUnreadableError("file", cause);
    }
    const shape = value as Partial<FileShape> | null;
    if (!shape || typeof shape !== "object" || !shape.rows || typeof shape.rows !== "object") {
      throw new AutoUpdateStateUnreadableError("file");
    }
    return { rows: shape.rows };
  };
  const save = (file: FileShape): void => {
    mkdirSync(dataDir, { recursive: true });
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  };
  return createStore({
    get: (key) => Promise.resolve(load().rows[key] ?? null),
    list: () => Promise.resolve(Object.entries(load().rows).map(([key, row]) => ({ json: row.json, key, version: row.version }))),
    put: (key, json, expectedVersion) => {
      const file = load();
      if ((file.rows[key]?.version ?? 0) !== expectedVersion) return Promise.resolve(false);
      const rest = { ...file.rows };
      Reflect.deleteProperty(rest, key);
      save({ rows: json === null ? rest : { ...rest, [key]: { json, version: expectedVersion + 1 } } });
      return Promise.resolve(true);
    },
  });
}

type SqlRow = { json: string; key: string; version: number };
const DDL =
  "CREATE TABLE IF NOT EXISTS connector_auto_update_state (state_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL)";

/** The database store: SQLite or Postgres, whichever backs the install records. */
export function createDbAutoUpdateStateStore(): AutoUpdateStateStore {
  const sqlite = async () => {
    const db = await import("../../lib/db.ts");
    db.execDynamicSqlAcknowledged(DDL);
    return db;
  };
  const postgres = () => import("../postgres-storage.ts");
  return createStore({
    async get(key) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        const result = await pg.postgresQuery<SqlRow>(
          "SELECT state_json AS json, version FROM connector_auto_update_state WHERE state_key = $1",
          [key]
        );
        return result.rows[0] ? { json: result.rows[0].json, version: Number(result.rows[0].version) } : null;
      }
      const db = await sqlite();
      const row = [
        ...db.iterateDynamicSqlAcknowledged<SqlRow>(
          "SELECT state_json AS json, version FROM connector_auto_update_state WHERE state_key = ?",
          [key]
        ),
      ].at(0);
      return row ? { json: row.json, version: Number(row.version) } : null;
    },
    async list() {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        const result = await pg.postgresQuery<SqlRow>(
          "SELECT state_key AS key, state_json AS json, version FROM connector_auto_update_state"
        );
        return result.rows.map((row) => ({ json: row.json, key: row.key, version: Number(row.version) }));
      }
      const db = await sqlite();
      return [
        ...db.iterateDynamicSqlAcknowledged<SqlRow>(
          "SELECT state_key AS key, state_json AS json, version FROM connector_auto_update_state"
        ),
      ].map((row) => ({ json: row.json, key: row.key, version: Number(row.version) }));
    },
    async put(key, json, expectedVersion) {
      const pg = await postgres();
      if (pg.isPostgresStorageBackend()) {
        if (json === null) {
          const result = await pg.postgresQuery(
            "DELETE FROM connector_auto_update_state WHERE state_key = $1 AND version = $2",
            [key, expectedVersion]
          );
          return (result.rowCount ?? 0) > 0 || expectedVersion === 0;
        }
        const result =
          expectedVersion === 0
            ? await pg.postgresQuery(
                "INSERT INTO connector_auto_update_state(state_key, state_json, version, updated_at) VALUES ($1, $2, 1, clock_timestamp()::text) ON CONFLICT(state_key) DO NOTHING",
                [key, json]
              )
            : await pg.postgresQuery(
                "UPDATE connector_auto_update_state SET state_json = $2, version = version + 1, updated_at = clock_timestamp()::text WHERE state_key = $1 AND version = $3",
                [key, json, expectedVersion]
              );
        return (result.rowCount ?? 0) > 0;
      }
      const db = await sqlite();
      return db.writeTransaction(() => {
        const row = [
          ...db.iterateDynamicSqlAcknowledged<{ version: number }>(
            "SELECT version FROM connector_auto_update_state WHERE state_key = ?",
            [key]
          ),
        ].at(0);
        if ((row ? Number(row.version) : 0) !== expectedVersion) return false;
        if (json === null) {
          db.execDynamicSqlAcknowledged("DELETE FROM connector_auto_update_state WHERE state_key = ?", [key]);
        } else if (row) {
          db.execDynamicSqlAcknowledged(
            "UPDATE connector_auto_update_state SET state_json = ?, version = version + 1, updated_at = datetime('now') WHERE state_key = ?",
            [json, key]
          );
        } else {
          db.execDynamicSqlAcknowledged(
            "INSERT INTO connector_auto_update_state(state_key, state_json, version, updated_at) VALUES (?, ?, 1, datetime('now'))",
            [key, json]
          );
        }
        return true;
      });
    },
  });
}

export function createAutoUpdateStateStore(dataDir: string, useFile: boolean): AutoUpdateStateStore {
  return useFile ? createFileAutoUpdateStateStore(dataDir) : createDbAutoUpdateStateStore();
}

/** Whether `digest` is in the connector's skipped set. */
export function isSkippedDigest(state: ConnectorAutoUpdateState, digest: string): boolean {
  return (state.skipped ?? []).some((entry) => entry.digest === digest);
}

/** The newest skipped entry, for the sentences that name one date. */
export function newestSkipped(state: ConnectorAutoUpdateState): SkippedDigest | undefined {
  return [...(state.skipped ?? [])].sort((a, b) => b.at.localeCompare(a.at))[0];
}
