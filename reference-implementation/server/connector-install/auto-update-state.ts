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
import { readStoredTime } from "../../vendor/display/src/time/read-stored-time.ts";
import type { ConnectorInstallRecord } from "./index.ts";
import { checkConfinedFile, readConfinedFile } from "./local-source.ts";
import type { ManualUpdateBatch, ManualUpdateBatchStore } from "./update-batch.ts";
import { UPDATE_RULE, type UpdateHoldReason, type UpdateVerdict } from "./update-classifier.ts";

export type AutoUpdatePhaseName =
  /** An update installed on its own; waiting for the first sync of each source after it. */
  | "verifying-first-sync"
  /** DataConnect went back to the previous version; waiting for the first sync after that. */
  | "verifying-rollback-sync";

/**
 * The reasons a stored record names in `reason`: the ones an older server can read. A newer reason is stored as
 * `unknown` with its name in `why`. `new_streams` is only read; the rule before numbers held every added stream.
 */
const STORED_HOLD_REASONS = ["sign_in", "permissions", "new_streams", "removed_streams", "unknown"] as const;
type StoredHoldReason = (typeof STORED_HOLD_REASONS)[number];
const isStored = (reason: string): reason is StoredHoldReason => (STORED_HOLD_REASONS as readonly string[]).includes(reason);

export interface HeldUpdate {
  readonly at: string | null;
  readonly digest: string;
  /** Legacy rows without a base are reclassified on the next unattended round. */
  readonly fromDigest?: string;
  readonly kinds: readonly string[];
  readonly reason: StoredHoldReason;
  /** The rule that judged it (`UPDATE_RULE`). Absent on records written before the rule had a number. */
  readonly rule?: number;
  readonly version: string | null;
  readonly why?: UpdateHoldReason;
}

/** The record of an update the classifier holds. */
export function heldUpdate(
  at: string,
  digests: { readonly fromDigest: string; readonly toDigest: string },
  version: string | null,
  verdict: Extract<UpdateVerdict, { action: "hold" }>
): HeldUpdate {
  const { kinds, reason } = verdict;
  const named = isStored(reason) ? { reason } : { reason: "unknown" as const, why: reason };
  return { at, digest: digests.toDigest, fromDigest: digests.fromDigest, kinds, ...named, rule: UPDATE_RULE, version };
}

export interface SkippedDigest {
  readonly at: string | null;
  /** Why it was skipped. `two_tries`: two rollbacks and the older version failed between them, so the update may be innocent. Unset reads as `stopped_sync`. */
  readonly cause?: "stopped_sync" | "two_tries";
  readonly digest: string;
  /** Owners of the sources whose sync the release stopped. Unset on older records: then nobody is told it stopped their sync. */
  readonly ownerSubjectIds?: readonly string[];
  readonly version: string | null;
}

/** The first settled run of one source after a swap. It is written once and never replaced. */
export interface FirstRunEvidence {
  readonly runId: string | null;
  readonly startedAt: string | null;
  readonly status: "failed" | "succeeded";
}

/** A swap that was started and has not been finished. Written before the install is activated. */
export interface SwapIntent {
  /** Sources whose first run failed on the updated release, captured before rollback. */
  readonly affectedSourceIds?: readonly string[] | undefined;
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
  /** Absent on older rows and on rollbacks without source-specific evidence. */
  readonly affectedSourceIds?: readonly string[] | undefined;
  readonly digest: string;
  readonly evidence: Readonly<Record<string, FirstRunEvidence>>;
  /** The digest this phase's swap replaced. For a first-sync phase, the one rollback goes back to. */
  readonly fromDigest: string;
  readonly name: AutoUpdatePhaseName;
  readonly previousSucceeded: Readonly<Record<string, boolean>>;
  /** ISO time the swap started. A run started at or after it ran on `digest`: the swap needs the lifecycle lock, no run is in flight. */
  readonly since: string;
  /** Time the unattended update installed, kept through rollback. Null means the date is unknown. */
  readonly updatedAt: string | null;
  readonly version: string | null;
}

export interface ConnectorAutoUpdateState {
  /** Unattended installs per digest. At most two. The second waits until the version before it synced successfully again. */
  attempts?: Readonly<Record<string, { /** Sources whose restored sync must recover before an unattended retry. */ readonly affectedSourceIds?: readonly string[]; readonly awaitingOldSuccess: boolean; readonly count: number; /** After a rollback the older version failed too. Kept, so a skip after a second rollback says which case it was. */ readonly olderFailed?: boolean; /** The digest that was restored and failed too. Only a sync on it, after it was activated, clears the wait. */ readonly restoredDigest?: string; /** When the old version was found failing too: only a sync after this time clears the wait. */ readonly since?: string }>> | undefined;
  /** Updates whose automatic install failed (not one postponed by a held lock). Settings says so until that version or a newer one installs. */
  failedAttempt?: { readonly at: string | null; readonly digest: string; readonly fromDigest?: string; readonly rule?: number; readonly version: string | null } | undefined;
  /** The update held for the owner: the one the classifier would not install on its own. */
  held?: HeldUpdate | undefined;
  intent?: SwapIntent | undefined;
  /** A first sync failed after an update and rollback itself failed: that update may be the cause. */
  maybeCause?: { readonly at: string | null; readonly digest: string; /** As on `SkippedDigest`: whose sync failed. */ readonly ownerSubjectIds?: readonly string[] } | undefined;
  /** Reconciliation found state it could not place. No unattended swap happens for this connector until the owner updates by hand. */
  blocked?: { readonly at: string | null; readonly reason: string } | undefined;
  phase?: AutoUpdatePhase | undefined;
  /** The previous-install history row: the install the last swap replaced. Rollback restores it. */
  previous?: ConnectorInstallRecord | undefined;
  /** Rollbacks per digest rolled back from. A second rollback of one digest skips it. */
  rollbacks?: Readonly<Record<string, number>> | undefined;
  /** The set of digests never offered or installed again. A newer digest is not in it, so it stays eligible. */
  skipped?: readonly SkippedDigest[] | undefined;
  /** Time of the last install of this connector, manual or automatic; null when unknown. */
  updatedAt?: string | null | undefined;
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
  readonly manualBatch?: ManualUpdateBatchStore;
  /** Readable state; only the owner's display may include independently validated skips from an unreadable row. */
  all: (view?: "display") => Promise<Record<string, ConnectorAutoUpdateState>>;
  /** Replaces one connector's state when its version is still `expectedVersion`. False when another writer got there first. `undefined` removes it. */
  compareAndWrite: (connectorId: string, expectedVersion: number, state: ConnectorAutoUpdateState | undefined) => Promise<boolean>;
  connector: (connectorId: string) => Promise<ConnectorAutoUpdateState>;
  /** The owner's switch. An unreadable switch reads as off: nothing installs unattended on a guess. */
  enabled: () => Promise<boolean>;
  /**
   * Runs `activate` only while the switch is on, and keeps `setEnabled` from finishing in the middle of it. Once
   * `setEnabled(false)` has returned, no activation that this admitted is still to come: it either ran before the
   * switch was changed or sees it off and does not run. Resolves `{ admitted: false }` without running when it is off.
   * One process: the gate is in memory.
   */
  admitWhileEnabled: <T>(activate: () => Promise<T>) => Promise<{ readonly admitted: true; readonly value: T } | { readonly admitted: false }>;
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
const MANUAL_BATCH_KEY = "manual-update-batch";
const CONNECTOR_PREFIX = "connector:";
const MAX_CONFLICT_RETRIES = 8;

type Validator = (value: unknown) => boolean;
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text: Validator = (value) => typeof value === "string" && value.trim() !== "";
export function readAutoUpdateInstantMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const time = readStoredTime(value);
  return time.kind === "instant" ? time.ms : null;
}

// These dates describe facts. A bad date does not erase the fact itself.
const displayTime = (value: unknown): string | null =>
  typeof value === "string" && readAutoUpdateInstantMs(value) !== null ? value : null;

// Check decision timestamps without changing the saved value a compare-and-swap may name.
function requireDecisionTime(key: string, value: string): void {
  if (readAutoUpdateInstantMs(value) === null) throw new AutoUpdateStateUnreadableError(key);
}
const digest: Validator = (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
const bool: Validator = (value) => typeof value === "boolean";
const count: Validator = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const versionString: Validator = (value) => value === null || text(value);
const optional = (check: Validator): Validator => (value) => value === undefined || check(value);
const oneOf = (...values: readonly unknown[]): Validator => (value) => values.includes(value);
const eachValue = (check: Validator): Validator => (value) => object(value) && Object.values(value).every(check);
const arrayOf = (check: Validator): Validator => (value) => Array.isArray(value) && value.every(check);
const fields = (shape: Readonly<Record<string, Validator>>): Validator => (value) =>
  object(value) && Object.entries(shape).every(([key, check]) => check(value[key]));

const previousRecord = fields({
  activatedAt: text, bindings: object, configDigest: text, connectorId: text, digest,
  entrypointPath: text, entrypointSha256: text, manifest: object, manifestPath: text,
  manifestSha256: text, provenancePath: text, provenanceSha256: text,
  registry: oneOf("ghcr.io"), repository: text, root: text, sourceDeclarationSha256: optional(text),
  tier: versionString, version: versionString,
});
const candidateFields = { digest, fromDigest: optional(digest), rule: optional(count), version: versionString };
const skippedDigest = fields({
  digest, cause: optional(oneOf("stopped_sync", "two_tries")), ownerSubjectIds: optional(arrayOf(text)), version: versionString,
});
const connectorFields: Readonly<Record<string, Validator>> = {
  attempts: optional(eachValue(fields({ affectedSourceIds: optional(arrayOf(text)), awaitingOldSuccess: bool, count, olderFailed: optional(bool), restoredDigest: optional(digest), since: optional(text) }))),
  blocked: optional(fields({ reason: text })),
  failedAttempt: optional(fields(candidateFields)),
  held: optional(fields({ ...candidateFields, kinds: arrayOf(text), reason: oneOf(...STORED_HOLD_REASONS), why: optional(text) })),
  intent: optional(fields({
    affectedSourceIds: optional(arrayOf(text)),
    fromDigest: digest, kind: oneOf("auto", "rollback"), previousSucceeded: eachValue(bool),
    replaced: optional(previousRecord), startedAt: text, toDigest: digest, toVersion: versionString,
  })),
  maybeCause: optional(fields({ digest, ownerSubjectIds: optional(arrayOf(text)) })),
  phase: optional(fields({
    affectedSourceIds: optional(arrayOf(text)),
    digest, evidence: eachValue(fields({
      runId: (value) => value === null || text(value), status: oneOf("failed", "succeeded"),
    })),
    fromDigest: digest, name: oneOf("verifying-first-sync", "verifying-rollback-sync"),
    previousSucceeded: eachValue(bool), since: text, version: versionString,
  })),
  previous: optional(previousRecord),
  rollbacks: optional(eachValue(count)),
  skipped: optional(arrayOf(skippedDigest)),
  updatedAt: () => true,
  updatedVersion: optional(versionString),
};

function parseObject(key: string, json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    if (object(value)) return value;
  } catch (cause) {
    throw new AutoUpdateStateUnreadableError(key, cause);
  }
  throw new AutoUpdateStateUnreadableError(key);
}

function parseState(key: string, json: string): ConnectorAutoUpdateState {
  const value = parseObject(key, json);
  if (!Object.keys(value).every((field) => Object.hasOwn(connectorFields, field) && connectorFields[field]?.(value[field]))) {
    throw new AutoUpdateStateUnreadableError(key);
  }
  const state = value as ConnectorAutoUpdateState;
  if (state.blocked) state.blocked = { ...state.blocked, at: displayTime(state.blocked.at) };
  // Only an answer of the rule in use now stands. What another rule held or refused is judged again, once.
  if (state.held) state.held = state.held.rule === UPDATE_RULE ? { ...state.held, at: displayTime(state.held.at) } : undefined;
  if (state.failedAttempt) {
    state.failedAttempt = state.failedAttempt.rule === UPDATE_RULE
      ? { ...state.failedAttempt, at: displayTime(state.failedAttempt.at) }
      : undefined;
  }
  if (state.maybeCause) state.maybeCause = { ...state.maybeCause, at: displayTime(state.maybeCause.at) };
  if (state.skipped) state.skipped = normalizeSkippedDates(state.skipped);
  if (Object.hasOwn(value, "updatedAt")) state.updatedAt = displayTime(value.updatedAt);
  if (state.intent) {
    requireDecisionTime(key, state.intent.startedAt);
    if (state.intent.replaced) requireDecisionTime(key, state.intent.replaced.activatedAt);
  }
  if (state.phase) {
    requireDecisionTime(key, state.phase.since);
    state.phase = {
      ...state.phase,
      evidence: Object.fromEntries(Object.entries(state.phase.evidence).map(([id, run]) => [
        id, { ...run, startedAt: displayTime(run.startedAt) },
      ])),
      updatedAt: displayTime(state.phase.updatedAt),
    };
  }
  if (state.previous) requireDecisionTime(key, state.previous.activatedAt);
  for (const attempt of Object.values(state.attempts ?? {})) {
    if (attempt.since !== undefined) requireDecisionTime(key, attempt.since);
  }
  return state;
}

function normalizeSkippedDates(skipped: readonly SkippedDigest[]): SkippedDigest[] {
  return skipped.map((entry) => ({ ...entry, at: displayTime(entry.at) }));
}

function readSkippedForDisplay(key: string, json: string): SkippedDigest[] {
  try {
    const skipped = parseObject(key, json).skipped;
    return Array.isArray(skipped) ? normalizeSkippedDates(skipped.filter(skippedDigest) as SkippedDigest[]) : [];
  } catch {
    return [];
  }
}

function createStore(rows: RowBackend): AutoUpdateStateStore {
  // The owner switch and an activation take turns, so an acknowledged Off is not followed by a new activation.
  let gate: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const turn = gate.then(run, run);
    gate = turn.catch(() => undefined);
    return turn;
  };
  const read = async (connectorId: string): Promise<VersionedAutoUpdateState> => {
    const key = `${CONNECTOR_PREFIX}${connectorId}`;
    try {
      const row = await rows.get(key);
      if (row === null) return { state: {}, version: 0 };
      if (typeof row.json !== "string" || !Number.isSafeInteger(row.version) || row.version < 1) {
        throw new AutoUpdateStateUnreadableError(key);
      }
      return { state: parseState(key, row.json), version: row.version };
    } catch (cause) {
      if (cause instanceof AutoUpdateStateUnreadableError) throw cause;
      throw new AutoUpdateStateUnreadableError(key, cause);
    }
  };
  const compareAndWrite: AutoUpdateStateStore["compareAndWrite"] = (connectorId, expectedVersion, state) =>
    rows.put(`${CONNECTOR_PREFIX}${connectorId}`, state === undefined ? null : JSON.stringify(state), expectedVersion);
  const store: AutoUpdateStateStore = {
    manualBatch: {
      async read() {
        const row = await rows.get(MANUAL_BATCH_KEY);
        if (!row) return { batch: null, version: 0 };
        const parsed = parseObject(MANUAL_BATCH_KEY, row.json);
        const failureReasons = new Set([
          "busy", "interrupted", "no_target", "not_installed", "registry", "release_changed",
          "source_collision", "source_identity", "unknown", "verification",
          "not_started", "not_allowed", "sync_running", "timeout",
          "download_address_refused", "download_proxy_sign_in", "download_refused",
        ]);
        if (
          !Number.isSafeInteger(row.version) || row.version < 1 ||
          !text(parsed.id) || !text(parsed.person) || !Array.isArray(parsed.rows) ||
          parsed.rows.length === 0 || parsed.rows.length > 100 ||
          !parsed.rows.every((item: unknown) =>
            object(item) && text(item.connector_id) &&
            (item.digest === undefined || digest(item.digest)) &&
            (item.status === "waiting" || item.status === "updating" || item.status === "done" ||
              (item.status === "failed" && typeof item.reason === "string" && failureReasons.has(item.reason))))
        ) throw new AutoUpdateStateUnreadableError(MANUAL_BATCH_KEY);
        return { batch: parsed as unknown as ManualUpdateBatch, version: row.version };
      },
      compareAndWrite: (version, batch) => rows.put(MANUAL_BATCH_KEY, JSON.stringify(batch), version),
    },
    async all(view) {
      const out: Record<string, ConnectorAutoUpdateState> = {};
      for (const row of await rows.list()) {
        if (!row.key.startsWith(CONNECTOR_PREFIX)) continue;
        const connectorId = row.key.slice(CONNECTOR_PREFIX.length);
        try {
          out[connectorId] = parseState(row.key, row.json);
        } catch {
          // Operations never see a partial row. The UI may still suppress a known skipped release.
          if (view !== "display") continue;
          const skipped = readSkippedForDisplay(row.key, row.json);
          if (skipped.length) out[connectorId] = { skipped };
        }
      }
      return out;
    },
    compareAndWrite,
    async connector(connectorId) {
      return (await read(connectorId)).state;
    },
    admitWhileEnabled: <T>(activate: () => Promise<T>) =>
      inTurn(async () => ((await store.enabled()) ? { admitted: true as const, value: await activate() } : { admitted: false as const })),
    async enabled() {
      try {
        const row = await rows.get(OWNER_KEY);
        if (!row) return true;
        const value = parseObject(OWNER_KEY, row.json);
        if (typeof value.autoInstall !== "boolean" || row.version < 1 || !Number.isSafeInteger(row.version)) {
          throw new AutoUpdateStateUnreadableError(OWNER_KEY);
        }
        return value.autoInstall;
      } catch {
        console.warn("[connector-auto-update] Unattended installs are off: owner update state unreadable.");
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
    setEnabled: (enabled) =>
      inTurn(async () => {
        for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
          // biome-ignore lint/performance/noAwaitInLoops: Each retry must see the freshest row.
          const row = await rows.get(OWNER_KEY);
          if (await rows.put(OWNER_KEY, JSON.stringify({ autoInstall: enabled }), row?.version ?? 0)) return;
        }
        throw new AutoUpdateStateConflictError(OWNER_KEY);
      }),
  };
  return store;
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
    if (!object(shape) || !object(shape.rows)) {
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

/** The database store: SQLite or Postgres, whichever backs the install records. Its SQL lives in server/stores. */
export function createDbAutoUpdateStateStore(): AutoUpdateStateStore {
  // Loaded on first use, so the file store (and the tests that use it) never loads a database.
  const rows = async () => (await import("../stores/connector-auto-update-store.ts")).createAutoUpdateStateRows();
  return createStore({
    get: async (key) => (await rows()).get(key),
    list: async () => (await rows()).list(),
    put: async (key, json, expectedVersion) => (await rows()).put(key, json, expectedVersion),
  });
}

export function createAutoUpdateStateStore(dataDir: string, useFile: boolean): AutoUpdateStateStore {
  return useFile ? createFileAutoUpdateStateStore(dataDir) : createDbAutoUpdateStateStore();
}

/** Whether `digest` is in the connector's skipped set. */
export function isSkippedDigest(state: ConnectorAutoUpdateState, digest: string): boolean {
  return (state.skipped ?? []).some((entry) => entry.digest === digest);
}

/** Newest by known instant for the owner summary. Without dates keep a stable entry; membership never uses this order. */
export function newestSkipped(state: ConnectorAutoUpdateState): SkippedDigest | undefined {
  let newest: SkippedDigest | undefined;
  let newestMs: number | null = null;
  for (const entry of state.skipped ?? []) {
    const ms = readAutoUpdateInstantMs(entry.at);
    if (!newest || (ms !== null && (newestMs === null || ms > newestMs))) {
      newest = entry;
      newestMs = ms;
    }
  }
  return newest;
}
