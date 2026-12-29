// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
// biome-ignore lint/correctness/noUnresolvedImports: Biome's Node module registry does not yet recognize node:sqlite; Node and tsc resolve the built-in module.
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The operating-system calls a durable sync makes, so a test can stand in another platform. */
export interface SyncIo {
  close(fd: number): void;
  fsync(fd: number): void;
  open(path: string, flags: string): number;
  platform: NodeJS.Platform;
}

const REAL_SYNC_IO: SyncIo = { close: closeSync, fsync: fsyncSync, open: openSync, platform: process.platform };

/**
 * Flush a file to disk. Windows refuses to flush a handle opened read-only, so the file is opened for update: "r+"
 * changes nothing in the file.
 */
export function syncFileDurably(path: string, io: SyncIo = REAL_SYNC_IO): void {
  const fd = io.open(path, "r+");
  try {
    io.fsync(fd);
  } finally {
    io.close(fd);
  }
}

/** Flush a directory entry. Windows cannot open a directory like a file, and its file system journals the entry itself. */
export function syncDirectoryDurably(path: string, io: SyncIo = REAL_SYNC_IO): void {
  if (io.platform === "win32") {
    return;
  }
  const fd = io.open(path, "r");
  try {
    io.fsync(fd);
  } finally {
    io.close(fd);
  }
}

const SQLITE_HEADER = "SQLite format 3\u0000";
const MAX_LEGACY_ENTRIES_PER_ROOT = 64;
const LEGACY_SQLITE_FILE_PATTERN = /(?:\.sqlite|\.db|\.json)$/;
const LEGACY_MIGRATION_FILE_PATTERN = /\.migration-[^/]+\.tmp$/;
const DEFAULT_QUEUE_FILE_NAME = "collector-runner-queue.sqlite";
export interface CollectorStatePathInput {
  /** Test hook that simulates a legacy collector write after canonical installation. */
  afterMigrationInstall?: (() => void) | undefined;
  /** Test hook that simulates a failure right after the retirement fence's transaction commits, inside the reconcile. */
  afterFenceCommit?: (() => void) | undefined;
  /** Test seam: the calls that flush the published queue file and its directory. */
  syncIo?: SyncIo | undefined;
  /** Test hook that simulates a crash after the legacy retirement fence commits. */
  afterRetirementFence?: (() => void) | undefined;
  /** Test hook that simulates another process acting on the queue right after this run linked the canonical name. */
  afterUnderscoreQueueLink?: (() => void) | undefined;
  /** Test hook that simulates another process creating the canonical queue after the existence check and before the publish. */
  beforeSnapshotPublish?: (() => void) | undefined;
  /** Test hook that simulates another collector acting on an underscore-named queue just before this run folds it. */
  beforeUnderscoreQueueFold?: (() => void) | undefined;
  /** Test hook that simulates another process removing the old queue name before unlink. */
  beforeUnderscoreQueueUnlink?: (() => void) | undefined;
  /** Test hook that simulates a legacy collector write after the first snapshot. */
  beforeMigrationReconcile?: (() => void) | undefined;
  /** A queue path supplied by an operator or profile. */
  configuredPath?: string | null | undefined;
  /** Whether `configuredPath` came from an explicit queue configuration. */
  configuredPathIsExplicit?: boolean | undefined;
  connectorId?: string | null | undefined;
  /** Additional bounded legacy roots, primarily for deterministic tests. */
  legacyRoots?: readonly string[] | undefined;
  /** Injectable module URL used to locate the old package-relative store. */
  moduleUrl?: string | URL | undefined;
  /** The source identity that must remain isolated from other lanes. */
  sourceInstanceId?: string | null | undefined;
  /** Injectable platform state root for deterministic tests. */
  stateRoot?: string | undefined;
}

export class CollectorStateResolutionError extends Error {
  readonly code: "legacy_state_ambiguous" | "legacy_state_unreadable" | "legacy_state_migration_failed";

  constructor(code: CollectorStateResolutionError["code"], message: string, options: ErrorOptions = {}) {
    super(message, options);
    this.name = "CollectorStateResolutionError";
    this.code = code;
  }
}

/**
 * Resolve the platform's per-user state root. This intentionally has no cwd or
 * module-path input: package lifecycle must not change where durable work is
 * stored.
 */
export function defaultCollectorStateRoot(
  input: { env?: Readonly<Record<string, string | undefined>>; home?: string; platform?: NodeJS.Platform } = {}
): string {
  const env = input.env ?? process.env;
  const home = input.home ?? homedir();
  const platform = input.platform ?? process.platform;
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  if (xdgStateHome && isAbsolute(xdgStateHome) && platform !== "win32" && platform !== "darwin") {
    return xdgStateHome;
  }
  if (platform === "win32") {
    return env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support");
  }
  return join(home, ".local", "state");
}

/** Directory used by the canonical local-collector durable outbox. */
export function collectorStateDirectory(stateRoot = defaultCollectorStateRoot()): string {
  return join(stateRoot, "pdpp", "collectors");
}

/**
 * Compute the canonical source-aware path without touching the filesystem.
 * Source ids are encoded as one filename segment, so a connector cannot escape
 * the state directory even if a future server emits a separator.
 */
export function canonicalCollectorQueuePath(input: {
  connectorId?: string | null | undefined;
  sourceInstanceId?: string | null | undefined;
  stateRoot?: string | undefined;
}): string {
  const directory = collectorStateDirectory(input.stateRoot);
  const sourceInstanceId = input.sourceInstanceId?.trim();
  const connectorId = input.connectorId?.trim();
  if (!sourceInstanceId) {
    return join(directory, DEFAULT_QUEUE_FILE_NAME);
  }
  const sourceSegment = safeStatePathSegment(sourceInstanceId);
  const fileName = connectorId
    ? `${safeStatePathSegment(connectorId)}.${sourceSegment}.sqlite`
    : `collector-runner-queue.${sourceSegment}.sqlite`;
  return join(directory, fileName);
}

/** SQLite sidecar suffixes that travel with a database file. */
const QUEUE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function hasUnfoldedSidecars(path: string): boolean {
  return ["-wal", "-journal"].some((suffix) => (statSync(`${path}${suffix}`, { throwIfNoEntry: false })?.size ?? 0) > 0);
}

function unsettledLegacyQueue(path: string): CollectorStateResolutionError {
  return new CollectorStateResolutionError(
    "legacy_state_migration_failed",
    `could not confirm that the legacy queue ${path} has no uncheckpointed writes; stop the older collector before trying again`
  );
}

/**
 * Fold a queue's write-ahead log into the main database file so the main file
 * alone holds every committed row, and keep every other connection out until
 * the caller releases it: a row written after the fold would sit in a sidecar
 * of a name the caller is about to drop. The file must already exist: the open
 * uses SQLite's `mode=rw`, which never creates it, so a source another process
 * has just moved away is reported as `missing` instead of being recreated empty.
 * `unprovable` means the fold cannot be proven: the file is not a readable
 * database, another process has it open (a running collector), or a sidecar
 * still has content afterwards. Callers then leave the file where it is.
 */
function foldAndLockQueue(path: string): { release: () => void } | "missing" | "unprovable" {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
    // With this locking mode the file lock the transaction takes is kept until
    // the connection closes, and it keeps out readers too.
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE; COMMIT");
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    // The `-shm` index is not used under this lock and holds no rows.
    const folded = !row?.busy && !hasUnfoldedSidecars(path);
    if (folded) {
      const held = db;
      db = undefined;
      return { release: () => held.close() };
    }
    return "unprovable";
  } catch {
    return existsSync(path) ? "unprovable" : "missing";
  } finally {
    db?.close();
  }
}

/**
 * One-time migration of a queue file named before connector ids were manifest
 * keys. An older collector named the queue with the underscore spelling
 * (`claude_code.<source>.sqlite`); the same queue is now
 * `claude-code.<source>.sqlite`. When only the underscore-named file exists, its
 * write-ahead log is first folded into the main file, so the main file is
 * complete on its own, and then the main file is renamed. Empty sidecars left
 * behind are removed. If the fold cannot be proven (the file is held by a
 * running collector, or unreadable), nothing is renamed and no row is lost.
 * When the hyphen-named file exists it is authoritative and the
 * underscore-named file is left untouched; if that file still holds pending
 * rows for the source, every run warns with the path to deliver them from.
 * A second run finds nothing to do, and nothing reads the old spelling
 * anywhere else.
 *
 * Two collectors can start together and both see the legacy file and no
 * canonical one, so the checks alone do not make the move safe. One process
 * owns the move through the same handoff lock as {@link migrateLegacyStore};
 * a second one stops with a named error. Every change to the legacy or
 * canonical name, including dropping the old name after a link, happens under
 * that lock; outside it this function only reads and warns.
 *
 * The lock binds only collectors that run this code. An older collector does
 * not take it, and this code does not make that collector's own migration safe:
 * its check-then-rename can still replace the canonical file. What the steps
 * below do is limit this code's own damage when something outside the lock
 * changes the state under it: the legacy file is opened without creating it,
 * and the canonical name is installed with a hard link, which fails when the
 * name exists instead of replacing the file there.
 */
interface UnderscoreQueueHooks {
  afterLink?: (() => void) | undefined;
  beforeFold?: (() => void) | undefined;
  beforeUnlink?: (() => void) | undefined;
}

function migrateUnderscoreSpelledQueue(
  canonicalPath: string,
  connectorId: string | null | undefined,
  sourceInstanceId: string,
  stateRoot: string,
  hooks: UnderscoreQueueHooks
): void {
  const trimmed = connectorId?.trim();
  if (!trimmed?.includes("-")) {
    return;
  }
  const legacyPath = canonicalCollectorQueuePath({
    connectorId: trimmed.replaceAll("-", "_"),
    sourceInstanceId,
    stateRoot,
  });
  if (legacyPath === canonicalPath) {
    return;
  }
  if (!existsSync(legacyPath)) {
    // A process could have stopped just after unlinking on Windows. Do not
    // open the new name while a write might still live under the old one.
    if (hasUnfoldedSidecars(legacyPath)) throw unsettledLegacyQueue(legacyPath);
    return;
  }
  // Two different files: nothing to change, only to report. When both names are
  // one file a move is unfinished, and only the lock owner may finish it.
  if (existsSync(canonicalPath) && !isSameFile(canonicalPath, legacyPath)) {
    warnAboutUnderscoreQueue(canonicalPath, legacyPath, sourceInstanceId);
    return;
  }
  const lockPath = `${canonicalPath}.handoff.lock`;
  let lock: MigrationLock;
  try {
    lock = acquireMigrationLock(lockPath);
  } catch (error) {
    if (error instanceof CollectorStateResolutionError) {
      throw error;
    }
    // biome-ignore lint/style/useErrorCause: CollectorStateResolutionError forwards the cause through its custom constructor.
    throw new CollectorStateResolutionError(
      "legacy_state_migration_failed",
      `could not take the lock to move the legacy queue ${legacyPath} to ${canonicalPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  try {
    moveUnderscoreSpelledQueue(canonicalPath, legacyPath, sourceInstanceId, hooks);
  } finally {
    releaseMigrationLock(lock);
  }
}

function moveUnderscoreSpelledQueue(
  canonicalPath: string,
  legacyPath: string,
  sourceInstanceId: string,
  hooks: UnderscoreQueueHooks
): void {
  // The state the caller checked may have changed before the lock was taken.
  if (!existsSync(legacyPath)) {
    if (hasUnfoldedSidecars(legacyPath)) throw unsettledLegacyQueue(legacyPath);
    requireQueueAtCanonicalPath(canonicalPath, legacyPath);
    return;
  }
  if (existsSync(canonicalPath)) {
    settleLegacyQueueBesideCanonical(canonicalPath, legacyPath, sourceInstanceId, hooks.beforeUnlink);
    return;
  }
  hooks.beforeFold?.();
  const fold = foldAndLockQueue(legacyPath);
  if (fold === "missing") {
    requireQueueAtCanonicalPath(canonicalPath, legacyPath);
    return;
  }
  if (fold === "unprovable") {
    return;
  }
  let held = true;
  // Windows cannot remove an open queue or sidecar.
  const removesOpenFiles = process.platform !== "win32";
  const release = () => {
    if (held) {
      held = false;
      fold.release();
    }
  };
  try {
    if (removesOpenFiles) {
      for (const suffix of QUEUE_SIDECAR_SUFFIXES) {
        rmSync(`${legacyPath}${suffix}`, { force: true });
      }
    }
    try {
      linkSync(legacyPath, canonicalPath);
    } catch (error) {
      release();
      if (isAlreadyExistsError(error)) {
        settleLegacyQueueBesideCanonical(canonicalPath, legacyPath, sourceInstanceId, hooks.beforeUnlink);
        return;
      }
      if (isNotFoundError(error)) {
        requireQueueAtCanonicalPath(canonicalPath, legacyPath);
        return;
      }
      throw error;
    }
    if (!removesOpenFiles) release();
    hooks.afterLink?.();
    if (isSameFile(canonicalPath, legacyPath)) {
      if (!removesOpenFiles) {
        // A writer may have used the old name after we closed it. Read that
        // name again before dropping it.
        settleLegacyQueueBesideCanonical(canonicalPath, legacyPath, sourceInstanceId, hooks.beforeUnlink);
      } else {
        finishUnderscoreQueueMove(canonicalPath, legacyPath, release, hooks.beforeUnlink);
      }
      return;
    } else if (existsSync(legacyPath)) {
      throw new CollectorStateResolutionError(
        "legacy_state_migration_failed",
        `the canonical queue ${canonicalPath} is not the legacy queue ${legacyPath} that was moved to it; the legacy queue was left in place`
      );
    }
    // The old name was dropped by someone else. The move is complete only if the
    // canonical queue is a usable queue.
    release();
    if (hasUnfoldedSidecars(legacyPath)) throw unsettledLegacyQueue(legacyPath);
    requireQueueAtCanonicalPath(canonicalPath, legacyPath);
  } finally {
    release();
  }
}

/**
 * Remove the sidecars that a released queue left behind. One that holds rows, or
 * that another process has opened since the release, stays.
 */
function dropRowlessSidecars(path: string): void {
  for (const suffix of QUEUE_SIDECAR_SUFFIXES) {
    const sidecar = `${path}${suffix}`;
    try {
      // The `-shm` index holds no rows.
      if (suffix === "-shm" || statSync(sidecar).size === 0) {
        rmSync(sidecar, { force: true });
      }
    } catch {
      // Gone already, or in use.
    }
  }
}

/** The caller has folded the old log and still owns the handoff. */
function unlinkSettledQueue(canonicalPath: string, legacyPath: string, beforeUnlink?: () => void): boolean {
  if (hasUnfoldedSidecars(legacyPath)) throw unsettledLegacyQueue(legacyPath);
  const oldFile = statSync(legacyPath, { throwIfNoEntry: false });
  beforeUnlink?.();
  let removed = true;
  try {
    unlinkSync(legacyPath);
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw new CollectorStateResolutionError(
        "legacy_state_migration_failed",
        `could not remove the old queue name ${legacyPath}`,
        { cause: error }
      );
    }
    removed = false;
  }
  // Windows refuses the unlink while a writer is open. A writer that died
  // immediately before unlink may have left a log. Restore the old name so a
  // later attempt can fold that log before opening the canonical queue.
  if (hasUnfoldedSidecars(legacyPath)) {
    const newFile = statSync(canonicalPath, { throwIfNoEntry: false });
    if (oldFile && newFile?.dev === oldFile.dev && newFile.ino === oldFile.ino && !existsSync(legacyPath)) {
      try {
        linkSync(canonicalPath, legacyPath);
      } catch (error) {
        if (!isAlreadyExistsError(error)) {
          throw new CollectorStateResolutionError(
            "legacy_state_migration_failed",
            `could not restore the old queue name ${legacyPath}; its log was retained`,
            { cause: error }
          );
        }
      }
    }
    throw unsettledLegacyQueue(legacyPath);
  }
  dropRowlessSidecars(legacyPath);
  return removed;
}

function finishUnderscoreQueueMove(
  canonicalPath: string, legacyPath: string, release: () => void, beforeUnlink?: () => void
): void {
  const releaseBeforeUnlink = process.platform === "win32";
  if (releaseBeforeUnlink) release();
  let removed: boolean;
  try {
    removed = unlinkSettledQueue(canonicalPath, legacyPath, beforeUnlink);
  } finally {
    if (!releaseBeforeUnlink) release();
  }
  if (!removed) requireQueueAtCanonicalPath(canonicalPath, legacyPath);
}

/**
 * A legacy queue beside the canonical one is left alone and reported, with one
 * exception: when both names are the same file, a move that linked the new
 * name was interrupted before it dropped the old one. Dropping it finishes
 * that move and loses nothing. Call it holding the handoff lock whenever the
 * two names can be one file.
 */
function settleLegacyQueueBesideCanonical(
  canonicalPath: string, legacyPath: string, sourceInstanceId: string, beforeUnlink?: () => void
): void {
  if (isSameFile(canonicalPath, legacyPath)) {
    const fold = foldAndLockQueue(legacyPath);
    if (fold === "missing") {
      if (hasUnfoldedSidecars(legacyPath)) throw unsettledLegacyQueue(legacyPath);
      requireQueueAtCanonicalPath(canonicalPath, legacyPath);
      return;
    }
    if (fold === "unprovable") throw unsettledLegacyQueue(legacyPath);
    finishUnderscoreQueueMove(canonicalPath, legacyPath, fold.release, beforeUnlink);
    return;
  }
  warnAboutUnderscoreQueue(canonicalPath, legacyPath, sourceInstanceId);
}

function warnAboutUnderscoreQueue(canonicalPath: string, legacyPath: string, sourceInstanceId: string): void {
  warnLegacyQueuePending({
    canonicalPath,
    legacyPath,
    situation: `the legacy queue ${legacyPath} exists beside the canonical local collector queue ${canonicalPath}`,
    sourceInstanceId,
  });
}

/**
 * The legacy queue is gone. That is a finished move only when a usable queue now
 * sits at the canonical path: another collector moved it there. Anything else
 * means the rows are not where they should be, and the run must say so.
 */
function requireQueueAtCanonicalPath(canonicalPath: string, legacyPath: string): void {
  if (existsSync(canonicalPath) && isSqliteDatabase(canonicalPath) && hasOutboxTable(canonicalPath)) {
    return;
  }
  throw new CollectorStateResolutionError(
    "legacy_state_migration_failed",
    `the legacy queue ${legacyPath} disappeared while it was being moved, and there is no usable queue at ${canonicalPath}`
  );
}

function isSameFile(first: string, second: string): boolean {
  try {
    const a = statSync(first);
    const b = statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function hasOutboxTable(path: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    return Boolean(
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'local_device_outbox'").get()
    );
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * Resolve the local collector's durable outbox path.
 *
 * Explicit paths are returned before any default lookup. For an unconfigured
 * source-aware default, the resolver first uses the canonical user-state path,
 * then looks through a small set of known legacy roots. A stable legacy store
 * is used in place; a package-local legacy store is reconciled into a
 * consistent SQLite snapshot, retires the migrated source in the old
 * database, and installs the snapshot at the canonical path. Old pathnames
 * are never removed, except that an underscore-spelled queue file is renamed
 * once to its hyphen name (see {@link migrateUnderscoreSpelledQueue}).
 */
export function resolveCollectorQueuePath(input: CollectorStatePathInput = {}): string {
  const { configuredPath, configuredPathIsExplicit } = input;
  const isExplicit = configuredPathIsExplicit ?? Boolean(configuredPath?.trim());
  if (isExplicit && typeof configuredPath === "string") {
    return configuredPath;
  }

  const stateRoot = input.stateRoot ?? defaultCollectorStateRoot();
  const stateDirectory = collectorStateDirectory(stateRoot);
  const historicalStableDirectory =
    input.stateRoot === undefined && process.platform !== "win32"
      ? join(homedir(), ".local", "state", "pdpp", "collectors")
      : undefined;
  const canonicalPath = canonicalCollectorQueuePath({
    connectorId: input.connectorId,
    sourceInstanceId: input.sourceInstanceId,
    stateRoot,
  });
  const sourceInstanceId = input.sourceInstanceId?.trim();
  if (!sourceInstanceId) {
    return canonicalPath;
  }

  migrateUnderscoreSpelledQueue(
    canonicalPath,
    input.connectorId,
    sourceInstanceId,
    stateRoot,
    { afterLink: input.afterUnderscoreQueueLink, beforeFold: input.beforeUnderscoreQueueFold, beforeUnlink: input.beforeUnderscoreQueueUnlink }
  );

  if (existsSync(canonicalPath)) {
    // A fully installed canonical copy is authoritative. If it is an empty
    // database while another legacy store has rows, fail closed rather than
    // turning an interrupted/manual initialization into silent data loss.
    if (containsSourceRows(canonicalPath, sourceInstanceId)) {
      return canonicalPath;
    }
    const legacyMatches = findMatchingLegacyStores({
      canonicalPath,
      roots: legacyRoots({
        extraRoots: input.legacyRoots,
        historicalStableDirectory,
        packageDataRoot: packageDataRoot(input.moduleUrl),
        stateDirectory,
        stateRoot,
      }),
      sourceInstanceId,
    });
    if (legacyMatches.length > 0) {
      throw ambiguousLegacyState(canonicalPath, legacyMatches, sourceInstanceId);
    }
    return canonicalPath;
  }

  const matches = findMatchingLegacyStores({
    canonicalPath,
    roots: legacyRoots({
      extraRoots: input.legacyRoots,
      historicalStableDirectory,
      packageDataRoot: packageDataRoot(input.moduleUrl),
      stateDirectory,
      stateRoot,
    }),
    sourceInstanceId,
  });
  if (matches.length === 0) {
    return canonicalPath;
  }
  if (matches.length > 1) {
    throw ambiguousLegacyState(canonicalPath, matches, sourceInstanceId);
  }

  const [legacyPath] = matches;
  if (!legacyPath) {
    return canonicalPath;
  }
  if (isWithin(stateDirectory, legacyPath)) {
    return legacyPath;
  }
  return migrateLegacyStore(
    legacyPath,
    canonicalPath,
    sourceInstanceId,
    input.beforeMigrationReconcile,
    input.afterMigrationInstall,
    input.afterRetirementFence,
    input.beforeSnapshotPublish,
    input.afterFenceCommit,
    input.syncIo
  );
}

function legacyRoots(input: {
  extraRoots?: readonly string[] | undefined;
  historicalStableDirectory?: string | undefined;
  packageDataRoot: string;
  stateDirectory: string;
  stateRoot: string;
}): string[] {
  return deduplicatePaths([
    input.stateDirectory,
    ...(input.historicalStableDirectory ? [input.historicalStableDirectory] : []),
    join(input.stateRoot, "pdpp"),
    input.packageDataRoot,
    ...(input.extraRoots ?? []),
  ]);
}

function packageDataRoot(moduleUrl?: string | URL): string {
  const resolvedModuleUrl = moduleUrl ?? import.meta.url;
  const modulePath =
    typeof resolvedModuleUrl === "string" && !resolvedModuleUrl.startsWith("file:")
      ? resolvedModuleUrl
      : fileURLToPath(resolvedModuleUrl);
  // The built module is dist/local-collector/src/durable-state.js and the old
  // package-relative queue lived at dist/local-collector/.pdpp-data.
  return join(dirname(dirname(modulePath)), ".pdpp-data");
}

function findMatchingLegacyStores(input: {
  canonicalPath: string;
  roots: readonly string[];
  sourceInstanceId: string;
}): string[] {
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const root of input.roots) {
    for (const candidate of candidateFiles(root)) {
      if (candidate === input.canonicalPath || seen.has(candidate)) {
        continue;
      }
      seen.add(candidate);
      if (!isSqliteDatabase(candidate)) {
        continue;
      }
      if (containsSourceRows(candidate, input.sourceInstanceId)) {
        matches.push(candidate);
      }
    }
  }
  return matches.sort((a, b) => a.localeCompare(b));
}

function candidateFiles(root: string): string[] {
  let entries: Array<{ isFile: () => boolean; name: string }>;
  try {
    entries = readdirSync(root, { encoding: "utf8", withFileTypes: true });
  } catch (error) {
    if (isNotFoundError(error)) {
      return [];
    }
    // biome-ignore lint/style/useErrorCause: CollectorStateResolutionError forwards the cause through its custom constructor.
    throw new CollectorStateResolutionError(
      "legacy_state_unreadable",
      `could not inspect the local collector state directory ${root}`,
      { cause: error }
    );
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && LEGACY_SQLITE_FILE_PATTERN.test(entry.name))
    .map((entry) => join(root, entry.name))
    .filter((path) => !LEGACY_MIGRATION_FILE_PATTERN.test(path))
    .sort((a, b) => a.localeCompare(b));
  if (candidates.length > MAX_LEGACY_ENTRIES_PER_ROOT) {
    throw new CollectorStateResolutionError(
      "legacy_state_ambiguous",
      `legacy local collector state discovery exceeded its ${MAX_LEGACY_ENTRIES_PER_ROOT}-file bound in ${root}; pass --queue explicitly`
    );
  }
  return candidates;
}

function isSqliteDatabase(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    return bytesRead === header.length && header.toString("utf8") === SQLITE_HEADER;
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: CollectorStateResolutionError forwards the cause through its custom constructor.
    throw new CollectorStateResolutionError(
      "legacy_state_unreadable",
      `could not read legacy state candidate ${path}`,
      {
        cause: error,
      }
    );
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Read only the indexed source identity; payload JSON is never selected. */
function containsSourceRows(path: string, sourceInstanceId: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const table = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'local_device_outbox'")
      .get();
    if (!table) {
      return false;
    }
    return Boolean(
      db
        .prepare("SELECT 1 AS present FROM local_device_outbox WHERE source_instance_id = ? LIMIT 1")
        .get(sourceInstanceId)
    );
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: CollectorStateResolutionError forwards the cause through its custom constructor.
    throw new CollectorStateResolutionError(
      "legacy_state_unreadable",
      `could not inspect legacy local collector state candidate ${path}`,
      { cause: error }
    );
  } finally {
    db?.close();
  }
}

function migrateLegacyStore(
  legacyPath: string,
  canonicalPath: string,
  sourceInstanceId: string,
  beforeReconcile?: (() => void) | undefined,
  afterInstall?: (() => void) | undefined,
  afterRetirementFence?: (() => void) | undefined,
  beforeSnapshotPublish?: (() => void) | undefined,
  afterFenceCommit?: (() => void) | undefined,
  syncIo?: SyncIo | undefined
): string {
  mkdirSync(dirname(canonicalPath), { mode: 0o700, recursive: true });
  const temporaryPath = `${canonicalPath}.migration-${process.pid}-${randomUUID()}.tmp`;
  const lockPath = `${canonicalPath}.handoff.lock`;
  let lock: MigrationLock | undefined;
  let source: DatabaseSync | undefined;
  let fenced = false;
  try {
    ensureSameFilesystem(legacyPath, canonicalPath);
    lock = acquireMigrationLock(lockPath);
    const priorSnapshot = settlePriorAttempt(legacyPath, canonicalPath, sourceInstanceId);
    source = new DatabaseSync(legacyPath, { readOnly: true });
    source.exec("PRAGMA busy_timeout = 5000");
    const escapedPath = temporaryPath.replaceAll("'", "''");
    source.exec(`VACUUM INTO '${escapedPath}'`);
    source.close();
    source = undefined;
    if (process.platform !== "win32") {
      chmodSync(temporaryPath, 0o600);
    }

    beforeReconcile?.();
    if (
      reconcileLegacyWrites(legacyPath, temporaryPath, canonicalPath, sourceInstanceId, afterFenceCommit) ===
      "canonical_exists"
    ) {
      // No fence of this attempt exists to name the temporary snapshot, so it is safe to drop either way. An earlier
      // crashed attempt may have left this source fenced: that fence is lifted only once the winner is proven to
      // hold the legacy work.
      return abandonMigrationForExistingCanonical(legacyPath, canonicalPath, sourceInstanceId, temporaryPath, lock, false);
    }
    fenced = true;
    // The retirement row now names this attempt's snapshot, so the previous
    // attempt's snapshot is no longer the only witness. Until this point it was.
    if (priorSnapshot) {
      rmSync(priorSnapshot, { force: true });
    }

    syncFileDurably(temporaryPath);

    afterRetirementFence?.();
    const installed = installSnapshot(temporaryPath, canonicalPath, beforeSnapshotPublish, syncIo);
    if (installed !== "installed") {
      return abandonMigrationForExistingCanonical(legacyPath, canonicalPath, sourceInstanceId, temporaryPath, lock, true);
    }
    afterInstall?.();
    releaseMigrationLock(lock);
    rmSync(temporaryPath, { force: true });
    return canonicalPath;
  } catch (error) {
    source?.close();
    // Once the fence names the snapshot, the snapshot is the record that the
    // install has not happened: keep it, as a crash would, for the restart. The
    // fence commits inside reconcileLegacyWrites, so a step after the commit can
    // throw before `fenced` is set, and an ambiguous COMMIT error leaves it
    // unknown whether the row landed. Ask the legacy file, and keep the snapshot
    // whenever a retirement row names it or the file cannot say.
    if (!(fenced || retirementMayNameSnapshot(legacyPath, sourceInstanceId, temporaryPath))) {
      rmSync(temporaryPath, { force: true });
    }
    if (lock) {
      releaseMigrationLock(lock);
    }
    if (error instanceof CollectorStateResolutionError) {
      throw error;
    }
    // biome-ignore lint/style/useErrorCause: CollectorStateResolutionError forwards the cause through its custom constructor.
    throw new CollectorStateResolutionError(
      "legacy_state_migration_failed",
      `could not migrate the unique legacy local collector store for source '${sourceInstanceId}'; the original store was retained and --queue can select it explicitly`,
      { cause: error }
    );
  }
}

/**
 * Another process created the canonical queue while this migration ran. A queue that exists is not evidence that it
 * holds the legacy work, so the migration is abandoned only for a winner proven to hold every pending row, receipt and
 * supersession of the legacy queue for this source ({@link missingLegacyWork}). For such a winner the legacy store is
 * not retired, merged or deleted: the fence is lifted, the temporary snapshot dropped, the lock freed, and the
 * operator told.
 *
 * Otherwise nothing is lifted or dropped and the run stops with an error. Where this attempt's fence names the
 * snapshot (`fenceNamesSnapshot`), the snapshot is the record that nothing was published: dropping it would leave
 * the next start a row naming nothing, which it reads as "published, then lost" and refuses for good. Keeping it
 * means the migration can run again once the winner is gone. A snapshot no fence names is dropped either way.
 */
function abandonMigrationForExistingCanonical(
  legacyPath: string,
  canonicalPath: string,
  sourceInstanceId: string,
  temporaryPath: string,
  lock: MigrationLock,
  fenceNamesSnapshot: boolean
): string {
  requireWinnerHoldsLegacyWork(legacyPath, canonicalPath, sourceInstanceId, temporaryPath, fenceNamesSnapshot);
  // The snapshot is what a retirement row on the legacy file names. While that row may still be there, the snapshot
  // is the record that nothing was published. Drop it only once the row is confirmed gone.
  const fenceLifted = liftFenceOrWarn(legacyPath, sourceInstanceId);
  if (fenceLifted || !fenceNamesSnapshot) {
    rmSync(temporaryPath, { force: true });
  }
  // The same check as for a canonical file found before the migration started: an empty one is no authority while
  // the legacy file still holds this source's rows, so the canonical queue is not called in use.
  if (!containsSourceRows(canonicalPath, sourceInstanceId)) {
    throw ambiguousLegacyState(canonicalPath, [legacyPath], sourceInstanceId);
  }
  releaseMigrationLock(lock);
  process.stderr.write(
    `warning: a canonical local collector queue appeared at ${canonicalPath} while migrating the legacy queue ${legacyPath} for source '${sourceInstanceId}'. It holds every pending row, receipt and supersession of the legacy queue, so it is in use. The legacy queue was left writable and was not merged or deleted.\n`
  );
  return canonicalPath;
}

function requireWinnerHoldsLegacyWork(
  legacyPath: string,
  canonicalPath: string,
  sourceInstanceId: string,
  temporaryPath: string,
  fenceNamesSnapshot: boolean
): void {
  const missing = missingLegacyWork(legacyPath, canonicalPath, sourceInstanceId);
  if (missing.pending + missing.receipts + missing.supersessions === 0) {
    return;
  }
  const lacks = [
    `${missing.pending} pending row(s)`,
    `${missing.receipts} receipt(s)`,
    `${missing.supersessions} supersession(s)`,
  ].join(", ");
  const state = fenceNamesSnapshot
    ? `The legacy queue stays retired and its snapshot was kept at ${temporaryPath}, so the next start can migrate again once ${canonicalPath} is no longer at that path.`
    : "The legacy queue was left as it was.";
  throw new CollectorStateResolutionError(
    "legacy_state_ambiguous",
    `a canonical local collector queue appeared at ${canonicalPath} while migrating the legacy queue ${legacyPath} for source '${sourceInstanceId}', and it does not hold all of the legacy queue's work: it lacks or differs on ${lacks}. No file was merged or changed. ${state} Keep both files. Delivering the uploads in ${canonicalPath} does not show that its receipts, supersessions or other state are redundant, so reconcile that state with the legacy queue by hand, or keep a backup copy of ${canonicalPath}, before the next start.`
  );
}

/**
 * What the legacy queue holds for this source that the canonical queue does not hold in equal form. Equal means:
 *
 * - pending rows (`ready` or `leased`): the same id, source, kind, payload and body hash. Delivery state (status,
 *   attempts, lease, timestamps) is not compared: a canonical queue that has been delivering the row is not missing it.
 * - receipts and supersessions: every column both files have. The migration copies these verbatim and nothing rewrites
 *   them on insert, so a difference is a different fact, not a copy.
 *
 * A table the canonical queue lacks holds none of the legacy rows; a table the legacy queue lacks has nothing to hold.
 */
function missingLegacyWork(
  legacyPath: string,
  canonicalPath: string,
  sourceInstanceId: string
): { pending: number; receipts: number; supersessions: number } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(canonicalPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`ATTACH DATABASE ${sqlStringLiteral(legacyPath)} AS legacy`);
    const database = db;
    const hasTable = (schema: "legacy" | "main", table: string): boolean =>
      Boolean(database.prepare(`SELECT 1 AS present FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table));
    const sharedColumns = (table: string): string[] => {
      const names = (schema: "legacy" | "main"): string[] =>
        database
          .prepare(`SELECT name FROM ${schema}.pragma_table_info('${table}')`)
          .all()
          .map((row) => String(row.name));
      const winner = new Set(names("main"));
      return names("legacy").filter((name) => winner.has(name));
    };
    const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
    const count = (sql: string): number => Number(database.prepare(sql).get(sourceInstanceId)?.missing ?? 0);
    const outbox = "local_device_outbox";
    const receipts = "local_device_terminal_coverage_receipts";
    const supersessions = "local_device_terminal_commit_supersessions";
    const legacyCommits = `SELECT id FROM legacy.${outbox} WHERE source_instance_id = ?`;

    const countMissing = (table: string, legacyRows: string, equalOn?: readonly string[]): number => {
      if (!hasTable("main", table)) {
        return count(`SELECT COUNT(*) AS missing FROM legacy.${table} AS l WHERE ${legacyRows}`);
      }
      const same = (equalOn ?? sharedColumns(table)).map((name) => `w.${quote(name)} IS l.${quote(name)}`).join(" AND ");
      return count(
        `SELECT COUNT(*) AS missing FROM legacy.${table} AS l
          WHERE ${legacyRows}
            AND NOT EXISTS (SELECT 1 FROM main.${table} AS w WHERE ${same})`
      );
    };

    const result = { pending: 0, receipts: 0, supersessions: 0 };
    if (hasTable("legacy", outbox)) {
      result.pending = countMissing(
        outbox,
        "l.source_instance_id = ? AND l.status IN ('ready', 'leased')",
        ["id", "source_instance_id", "kind", "payload_json", "body_hash"]
      );
    }
    if (hasTable("legacy", receipts)) {
      result.receipts = countMissing(receipts, "l.source_instance_id = ?");
    }
    if (hasTable("legacy", supersessions) && hasTable("legacy", outbox)) {
      result.supersessions = countMissing(supersessions, `l.retired_terminal_commit_id IN (${legacyCommits})`);
    }
    return result;
  } catch (error) {
    throw new CollectorStateResolutionError(
      "legacy_state_unreadable",
      `could not compare the legacy queue ${legacyPath} with the canonical queue ${canonicalPath}`,
      { cause: error }
    );
  } finally {
    db?.close();
  }
}

/**
 * The canonical queue is authoritative, so a legacy queue beside it is never
 * drained by the resolver. Its pending rows are not lost, but only the
 * operator can deliver them; say where they are. This count is a diagnostic,
 * so a legacy file it cannot read does not stop resolution here. An empty
 * canonical queue is different: the legacy scan in resolveCollectorQueuePath
 * fails closed on a file it cannot open, because that file may hold the rows.
 */
function warnLegacyQueuePending(input: {
  canonicalPath: string;
  legacyPath: string;
  situation: string;
  sourceInstanceId: string;
}): void {
  const prefix = `warning: ${input.situation} for source '${input.sourceInstanceId}'. The legacy queue was left writable and was not merged or deleted.`;
  const deliver = `run with --queue ${input.legacyPath} to deliver them`;
  let pending: number;
  try {
    pending = countPendingSourceRows(input.legacyPath, input.sourceInstanceId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${prefix} It could not be read (${reason}), so it may still hold pending rows for this source; ${deliver}.\n`
    );
    return;
  }
  if (pending === 0) {
    return;
  }
  process.stderr.write(`${prefix} It holds ${pending} pending row(s) for this source; ${deliver}.\n`);
}

function countPendingSourceRows(path: string, sourceInstanceId: string): number {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    const table = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'local_device_outbox'")
      .get();
    if (!table) {
      return 0;
    }
    const row = db
      .prepare(
        "SELECT COUNT(*) AS pending FROM local_device_outbox WHERE source_instance_id = ? AND status IN ('ready', 'leased')"
      )
      .get(sourceInstanceId);
    return Number(row?.pending ?? 0);
  } finally {
    db?.close();
  }
}

/**
 * Fence the still-running legacy collector while reconciling writes that
 * landed after VACUUM INTO's snapshot. BEGIN IMMEDIATE waits for any current
 * writer, then prevents another writer until the rows are copied and a
 * trigger-enforced retirement fence is committed in the legacy database.
 * The canonical pathname is a separate complete snapshot; it never aliases
 * the legacy WAL main file or its path-derived sidecars.
 */
function reconcileLegacyWrites(
  legacyPath: string,
  temporaryPath: string,
  canonicalPath: string,
  sourceInstanceId: string,
  afterFenceCommit?: (() => void) | undefined
): "canonical_exists" | "reconciled" {
  let source: DatabaseSync | undefined;
  try {
    source = new DatabaseSync(legacyPath);
    source.exec("PRAGMA busy_timeout = 5000");
    source.exec("BEGIN IMMEDIATE");
    if (existsSync(canonicalPath)) {
      // Checked under the legacy write lock and before any fence is written.
      source.exec("ROLLBACK");
      return "canonical_exists";
    }
    const escapedPath = temporaryPath.replaceAll("'", "''");
    source.exec(`ATTACH DATABASE '${escapedPath}' AS migrated`);
    // VACUUM INTO can carry an earlier retirement fence into the snapshot
    // during crash recovery. The fence belongs only to the legacy pathname;
    // copying it to the canonical authority would retire the new writer too.
    source.exec(`
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_outbox_insert;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_outbox_update;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_outbox_delete;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_receipt_insert;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_receipt_update;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_receipt_delete;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_supersession_insert;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_supersession_update;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_supersession_delete;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_observed_insert;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_observed_update;
      DROP TRIGGER IF EXISTS migrated.pdpp_retire_observed_delete;
      DROP TABLE IF EXISTS migrated.pdpp_legacy_retirements;
    `);
    // The snapshot was taken before this write lock. A row the legacy worker
    // delivered, acknowledged, retried or pruned since then is in the snapshot in
    // its earlier state, and the locked legacy file is the authority on it: take
    // every column from it, and drop snapshot rows it no longer has, or the
    // canonical queue delivers them again.
    const sourceLiteral = sqlStringLiteral(sourceInstanceId);
    source.exec(`
      DELETE FROM migrated.local_device_outbox
       WHERE source_instance_id = ${sourceLiteral}
         AND id NOT IN (SELECT id FROM main.local_device_outbox WHERE source_instance_id = ${sourceLiteral});
      INSERT INTO migrated.local_device_outbox (
        id, source_instance_id, kind, status, payload_json, body_hash,
        attempt_count, next_attempt_at, lease_holder, lease_epoch,
        lease_until, last_error, acknowledged_at, created_at, updated_at
      )
      SELECT id, source_instance_id, kind, status, payload_json, body_hash,
             attempt_count, next_attempt_at, lease_holder, lease_epoch,
             lease_until, last_error, acknowledged_at, created_at, updated_at
        FROM main.local_device_outbox
       WHERE source_instance_id = ${sourceLiteral}
      ON CONFLICT(id) DO UPDATE SET
        source_instance_id = excluded.source_instance_id, kind = excluded.kind, status = excluded.status,
        payload_json = excluded.payload_json, body_hash = excluded.body_hash,
        attempt_count = excluded.attempt_count, next_attempt_at = excluded.next_attempt_at,
        lease_holder = excluded.lease_holder, lease_epoch = excluded.lease_epoch,
        lease_until = excluded.lease_until, last_error = excluded.last_error,
        acknowledged_at = excluded.acknowledged_at, created_at = excluded.created_at,
        updated_at = excluded.updated_at;
    `);
    requireCarriedTablesInSnapshot(source);
    const hasObservedStreamTable = source
      .prepare(
        "SELECT 1 AS present FROM migrated.sqlite_master WHERE type = 'table' AND name = 'local_device_observed_stream'"
      )
      .get();
    if (hasObservedStreamTable) {
      source.exec(`
        DELETE FROM migrated.local_device_observed_stream WHERE source_instance_id = ${sourceLiteral};
        INSERT INTO migrated.local_device_observed_stream (outbox_id, source_instance_id, stream)
        SELECT outbox_id, source_instance_id, stream
          FROM main.local_device_observed_stream
         WHERE source_instance_id = ${sourceLiteral}
      `);
    }
    carryPerSourceTables(source, sourceLiteral);
    installRetirementFence(source, sourceInstanceId, canonicalPath, temporaryPath);
    source.exec("COMMIT");
    afterFenceCommit?.();
    source.exec("DETACH DATABASE migrated");
    return "reconciled";
  } catch (error) {
    try {
      source?.exec("ROLLBACK");
    } catch {
      // Preserve the original migration failure.
    }
    throw error;
  } finally {
    source?.close();
  }
}

/**
 * The fence covers every carried table the locked legacy file has, so each of them must also exist in the snapshot, or
 * its rows would be fenced and never carried. A collector that predates the snapshot can create a table after it. Stop
 * before the fence commits: the snapshot is discarded, the legacy file stays writable, and the next start takes a
 * new snapshot.
 */
function requireCarriedTablesInSnapshot(source: DatabaseSync): void {
  const present = (schema: "main" | "migrated", table: string): boolean =>
    Boolean(source.prepare(`SELECT 1 AS present FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table));
  for (const table of [
    "local_device_observed_stream",
    "local_device_terminal_coverage_receipts",
    "local_device_terminal_commit_supersessions",
  ]) {
    if (present("main", table) && !present("migrated", table)) {
      throw new Error(`the legacy queue gained table ${table} after the snapshot was taken`);
    }
  }
}

/**
 * The other per-source tables of the queue file, for the same reason as the outbox rows above: a legacy
 * acknowledgement that committed after the snapshot wrote them in the legacy file, and the fence only stops writes
 * after it commits.
 *
 * - `local_device_terminal_coverage_receipts` (one row per source) is written in the same transaction as the
 *   acknowledgement of a terminal commit. Without it, the canonical queue holds the acknowledged commit but an older
 *   or missing receipt, and pruning the commit then removes the last proof of that run's coverage.
 * - `local_device_terminal_commit_supersessions` (append-only) records which rejected terminal commits an accepted
 *   one replaced. Without a row, a replaced commit counts as active work again.
 *
 * Both are taken from the locked legacy file, which is the authority, as the outbox rows are. A table the legacy
 * file lacks is skipped. Only columns present in both files are copied.
 */
function carryPerSourceTables(source: DatabaseSync, sourceLiteral: string): void {
  const columns = (schema: "main" | "migrated", table: string): string[] =>
    source
      .prepare(`SELECT name FROM ${schema}.pragma_table_info('${table}')`)
      .all()
      .map((row) => String(row.name));
  const shared = (table: string): string | null => {
    const migrated = new Set(columns("migrated", table));
    const names = columns("main", table).filter((name) => migrated.has(name));
    return names.length > 0 ? names.join(", ") : null;
  };
  const receipts = "local_device_terminal_coverage_receipts";
  const receiptColumns = shared(receipts);
  if (receiptColumns) {
    source.exec(`
      DELETE FROM migrated.${receipts} WHERE source_instance_id = ${sourceLiteral};
      INSERT INTO migrated.${receipts} (${receiptColumns})
      SELECT ${receiptColumns} FROM main.${receipts} WHERE source_instance_id = ${sourceLiteral};
    `);
  }
  const supersessions = "local_device_terminal_commit_supersessions";
  const supersessionColumns = shared(supersessions);
  if (supersessionColumns) {
    // The legacy file is the authority: drop what the snapshot holds for this source's commits, as for receipts.
    source.exec(`
      DELETE FROM migrated.${supersessions}
       WHERE retired_terminal_commit_id IN (
         SELECT id FROM migrated.local_device_outbox WHERE source_instance_id = ${sourceLiteral}
       );
      INSERT OR IGNORE INTO migrated.${supersessions} (${supersessionColumns})
      SELECT ${supersessionColumns} FROM main.${supersessions}
       WHERE retired_terminal_commit_id IN (
         SELECT id FROM main.local_device_outbox WHERE source_instance_id = ${sourceLiteral}
       );
    `);
  }
}

/**
 * A migration lock has two parts, and both are needed while collectors that
 * predate the kernel lock can still run against the same state root:
 *
 * - The kernel lock, an exclusive SQLite lock on `<path>.os-lock`. The operating
 *   system drops it when its holder exits, however it exits, so a killed
 *   collector cannot leave it behind. It excludes every collector that has this
 *   code, and it is why a marker one of them left can be removed without a race.
 * - The marker file `<path>`, created exclusively with the owner pid first.
 *   Released collectors take only this and never take over a marker that exists.
 *   Taking it as well makes old and new collectors exclude each other: whichever
 *   holds it, the other stops with {@link MigrationLockHeldError}. A marker a
 *   released collector left behind is never removed by this code: see
 *   `publishMarker`.
 *
 * Drop the marker, and with it `publishMarker`, `describeMarkerOwner` and
 * `KERNEL_LOCKED_MARKER_TAG`, when no collector that takes only the marker can still be run against a state
 * root: when the oldest collector version the app and the published package
 * still support is this change or later. There is no state-format version an
 * old collector refuses, so that version floor is the only signal there is.
 */
const OS_LOCK_SUFFIX = ".os-lock";

/**
 * Written last in a marker published by a collector that holds the kernel lock.
 * Once the kernel lock is ours, the collector that wrote such a marker has
 * exited, and no released collector ever changes it.
 */
const KERNEL_LOCKED_MARKER_TAG = "os-lock";

/** Test seams for the moments another collector can change the marker. */
export interface MarkerRaceHooks {
  afterMarkerExists?: (() => void) | undefined;
  afterMarkerRead?: (() => void) | undefined;
}

/** A migration lock this process holds: the kernel lock's open connection and the marker it published. */
export interface MigrationLock {
  readonly database: DatabaseSync;
  readonly marker: string;
  readonly markerContent: string;
  readonly path: string;
}

/**
 * Another process holds a migration lock. This is the one message source for a
 * refused lock: it names the lock file, and every migration path lets it
 * through unchanged.
 */
export class MigrationLockHeldError extends CollectorStateResolutionError {
  readonly lockPath: string;

  constructor(lockPath: string, options: ErrorOptions & { hint?: string } = {}) {
    super(
      "legacy_state_migration_failed",
      `legacy state handoff is already in progress: another collector holds ${lockPath} (${
        options.hint ?? "run again once it has finished"
      })`,
      options
    );
    this.name = "MigrationLockHeldError";
    this.lockPath = lockPath;
  }
}

/**
 * Take the single-owner lock for a migration: the kernel lock first, then the
 * marker, held until {@link releaseMigrationLock}. A second holder gets
 * {@link MigrationLockHeldError}; it does not wait. The kernel lock file stays on
 * disk between holders: it is the thing the lock is on, and removing it would let
 * two processes lock two different files. The marker is removed on release.
 */
export function acquireMigrationLock(path: string, hooks: MarkerRaceHooks = {}): MigrationLock {
  const lockFile = `${path}${OS_LOCK_SUFFIX}`;
  const database = new DatabaseSync(lockFile, { timeout: 0 });
  try {
    database.exec("PRAGMA locking_mode = EXCLUSIVE");
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if (isSqliteBusy(error)) {
      throw new MigrationLockHeldError(lockFile, { cause: error });
    }
    throw error;
  }
  try {
    return { database, marker: path, markerContent: publishMarker(path, hooks), path: lockFile };
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Create the marker exclusively, with its content already in place: the content
 * is written to a private file and linked to the marker name, so a collector
 * killed here leaves either no marker or a complete one, never an empty one that
 * nothing could tell from a live owner.
 *
 * Removing a marker is safe only for a marker that cannot change while it is
 * read and then removed. Released collectors create the marker exclusively and
 * remove only a marker holding their own content, so an untagged marker can be
 * removed and replaced by a different one between any two steps: it is never
 * removed here, whatever its owner appears to be doing. A tagged marker was
 * written by a collector holding the kernel lock, which this one holds, so
 * nobody else creates or removes it. Anything else is refused, and the error
 * says what to do. A marker that is gone when read is not a reason to remove
 * anything: the exclusive create is simply tried again. The protocol, with
 * crashes and interleavings, is model-checked: see the PR description.
 */
function publishMarker(path: string, hooks: MarkerRaceHooks): string {
  const content = `${process.pid} ${randomUUID()} ${KERNEL_LOCKED_MARKER_TAG}\n`;
  const privatePath = `${path}.${process.pid}-${randomUUID()}.tmp`;
  writeFileSync(privatePath, content, { flag: "wx", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < MARKER_PUBLISH_ATTEMPTS; attempt++) {
      try {
        linkSync(privatePath, path);
        return content;
      } catch (error) {
        if (!isAlreadyExistsError(error)) {
          throw error;
        }
      }
      hooks.afterMarkerExists?.();
      const existing = readMarker(path);
      hooks.afterMarkerRead?.();
      if (existing === null) {
        continue;
      }
      if (!isKernelLockedMarker(existing)) {
        throw new MigrationLockHeldError(path, { hint: describeMarkerOwner(existing) });
      }
      rmSync(path, { force: true });
    }
    throw new MigrationLockHeldError(path);
  } finally {
    rmSync(privatePath, { force: true });
  }
}

/** Enough tries for a marker that disappears once, and for a stale tagged one, without spinning on a busy root. */
const MARKER_PUBLISH_ATTEMPTS = 4;

/** The marker's content, or null when it is gone. An unreadable marker counts as held. */
function readMarker(path: string): string | null {
  try {
    return readFileSync(path, { encoding: "utf8" });
  } catch (error) {
    if (isNotFoundError(error)) {
      return null;
    }
    throw new MigrationLockHeldError(path, { cause: error });
  }
}

function isKernelLockedMarker(content: string): boolean {
  return content.trim().split(/\s+/)[2] === KERNEL_LOCKED_MARKER_TAG;
}

/**
 * Words for the operator about a marker a released collector wrote. The pid
 * probe only informs the message; nothing decides on it, because a pid that is
 * gone cannot say whether another collector has since created a new marker.
 */
function describeMarkerOwner(content: string): string {
  const pid = Number(content.trim().split(/\s+/)[0]);
  if (!(Number.isInteger(pid) && pid > 0)) {
    return "its owner is not recorded; if no collector is running, delete this file and run again";
  }
  try {
    process.kill(pid, 0);
    return `process ${pid} holds it and is running`;
  } catch (error) {
    if (isNodeError(error) && error.code === "ESRCH") {
      return `process ${pid} held it and is no longer running; if no collector is running, delete this file and run again`;
    }
    return `process ${pid} holds it`;
  }
}

/** SQLite reports a lock held elsewhere as SQLITE_BUSY (5), possibly with extended bits above the low byte. */
function isSqliteBusy(error: unknown): boolean {
  return typeof error === "object" && error !== null && "errcode" in error && Number(error.errcode) % 256 === 5;
}

/** Remove the marker only when it still holds this process's own content, then free the kernel lock. */
export function releaseMigrationLock(lock: MigrationLock): void {
  if (!lock.database.isOpen) {
    return;
  }
  try {
    if (readFileSync(lock.marker, { encoding: "utf8" }) === lock.markerContent) {
      rmSync(lock.marker, { force: true });
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  } finally {
    lock.database.close();
  }
}

function installSnapshot(
  temporaryPath: string,
  canonicalPath: string,
  beforeSnapshotPublish?: (() => void) | undefined,
  syncIo?: SyncIo
): "canonical_exists" | "installed" {
  if (existsSync(canonicalPath)) {
    // The canonical file appeared after this migration's fence committed. The caller decides what to do with the fence.
    return "canonical_exists";
  }
  beforeSnapshotPublish?.();
  // Publish without replacing: a rename would silently overwrite a canonical file that another process created
  // after the check above, outside the handoff lock. A link fails with EEXIST instead, and both files stay.
  try {
    linkSync(temporaryPath, canonicalPath);
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
    return "canonical_exists";
  }
  // Make the new name durable before the old one goes: a power loss between the two must not persist the unlink alone.
  syncDirectoryDurably(dirname(canonicalPath), syncIo);
  unlinkSync(temporaryPath);
  if (process.platform !== "win32") {
    chmodSync(canonicalPath, 0o600);
  }
  syncFileDurably(canonicalPath, syncIo);
  syncDirectoryDurably(dirname(canonicalPath), syncIo);
  return "installed";
}

/**
 * An authoritative canonical queue exists, so a fence that cannot be lifted must not stop the run: the canonical queue
 * works, and only the legacy file stays refused. Say so, and say where the fence is.
 */
function liftFenceOrWarn(legacyPath: string, sourceInstanceId: string): boolean {
  try {
    liftRetirementFence(legacyPath, sourceInstanceId);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `warning: could not lift the retirement fence on ${legacyPath} for source '${sourceInstanceId}' (${reason}). The canonical queue is in use; the legacy queue stays refused until the fence is lifted.\n`
    );
    return false;
  }
}

/** Remove this source's retirement row; drop the triggers only when no other source remains retired. */
function liftRetirementFence(legacyPath: string, sourceInstanceId: string): void {
  const db = new DatabaseSync(legacyPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    try {
      const fenced = db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pdpp_legacy_retirements'")
        .get();
      if (!fenced) {
        db.exec("COMMIT");
        return;
      }
      db.prepare("DELETE FROM pdpp_legacy_retirements WHERE source_instance_id = ?").run(sourceInstanceId);
      const remaining = db.prepare("SELECT 1 AS present FROM pdpp_legacy_retirements LIMIT 1").get();
      if (!remaining) {
        db.exec(`
          DROP TRIGGER IF EXISTS pdpp_retire_outbox_insert;
          DROP TRIGGER IF EXISTS pdpp_retire_outbox_update;
          DROP TRIGGER IF EXISTS pdpp_retire_outbox_delete;
          DROP TRIGGER IF EXISTS pdpp_retire_receipt_insert;
          DROP TRIGGER IF EXISTS pdpp_retire_receipt_update;
          DROP TRIGGER IF EXISTS pdpp_retire_receipt_delete;
          DROP TRIGGER IF EXISTS pdpp_retire_supersession_insert;
          DROP TRIGGER IF EXISTS pdpp_retire_supersession_update;
          DROP TRIGGER IF EXISTS pdpp_retire_supersession_delete;
          DROP TRIGGER IF EXISTS pdpp_retire_observed_insert;
          DROP TRIGGER IF EXISTS pdpp_retire_observed_update;
          DROP TRIGGER IF EXISTS pdpp_retire_observed_delete;
        `);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function ensureSameFilesystem(legacyPath: string, canonicalPath: string): void {
  const legacyDevice = statSync(dirname(legacyPath)).dev;
  const canonicalDevice = statSync(dirname(canonicalPath)).dev;
  if (legacyDevice !== canonicalDevice) {
    throw new Error("legacy state handoff crosses filesystems; refusing a non-atomic migration");
  }
}

function installRetirementFence(
  source: DatabaseSync,
  sourceInstanceId: string,
  canonicalPath: string,
  snapshotPath: string
): void {
  const sourceLiteral = sqlStringLiteral(sourceInstanceId);
  const canonicalLiteral = sqlStringLiteral(canonicalPath);
  const snapshotLiteral = sqlStringLiteral(snapshotPath);
  source.exec(`
    CREATE TABLE IF NOT EXISTS pdpp_legacy_retirements (
      source_instance_id TEXT PRIMARY KEY,
      canonical_path TEXT NOT NULL,
      retired_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      snapshot_path TEXT
    );
  `);
  if (!retirementHasSnapshotColumn(source)) {
    // A fence written before the snapshot was recorded.
    source.exec("ALTER TABLE pdpp_legacy_retirements ADD COLUMN snapshot_path TEXT");
  }
  source.exec(`
    CREATE TRIGGER IF NOT EXISTS pdpp_retire_outbox_insert
      BEFORE INSERT ON local_device_outbox
      WHEN EXISTS (SELECT 1 FROM pdpp_legacy_retirements WHERE source_instance_id = NEW.source_instance_id)
      BEGIN SELECT RAISE(ABORT, 'legacy collector state retired; use canonical path'); END;
    CREATE TRIGGER IF NOT EXISTS pdpp_retire_outbox_update
      BEFORE UPDATE ON local_device_outbox
      WHEN EXISTS (SELECT 1 FROM pdpp_legacy_retirements WHERE source_instance_id = OLD.source_instance_id OR source_instance_id = NEW.source_instance_id)
      BEGIN SELECT RAISE(ABORT, 'legacy collector state retired; use canonical path'); END;
    CREATE TRIGGER IF NOT EXISTS pdpp_retire_outbox_delete
      BEFORE DELETE ON local_device_outbox
      WHEN EXISTS (SELECT 1 FROM pdpp_legacy_retirements WHERE source_instance_id = OLD.source_instance_id)
      BEGIN SELECT RAISE(ABORT, 'legacy collector state retired; use canonical path'); END;
    INSERT INTO pdpp_legacy_retirements (source_instance_id, canonical_path, snapshot_path)
      VALUES (${sourceLiteral}, ${canonicalLiteral}, ${snapshotLiteral})
      ON CONFLICT(source_instance_id) DO UPDATE SET
        canonical_path = excluded.canonical_path, snapshot_path = excluded.snapshot_path;
  `);
  fenceCarriedTables(source);
}

const FENCE_REFUSAL = "legacy collector state retired; use canonical path";

/**
 * Every table the reconcile carries to the canonical queue also refuses writes once the fence commits, or the carry
 * and the fence would disagree about which file is authoritative. A table the legacy file lacks has nothing to fence.
 *
 * - Receipts and the observed-stream index are keyed by source.
 * - Supersessions carry no source column: the source is that of the outbox row they retire. A retire of a commit this
 *   file no longer holds names no source and is not refused; it has nothing to carry either.
 */
function fenceCarriedTables(source: DatabaseSync): void {
  const hasTable = (name: string): boolean =>
    Boolean(source.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const retiredSource = (column: string): string =>
    `SELECT 1 FROM pdpp_legacy_retirements WHERE source_instance_id = ${column}`;
  const retiredCommit = (column: string): string =>
    `SELECT 1 FROM local_device_outbox AS o JOIN pdpp_legacy_retirements AS r ON r.source_instance_id = o.source_instance_id WHERE o.id = ${column}`;
  const trigger = (name: string, event: string, table: string, condition: string): string => `
    CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON ${table}
      WHEN EXISTS (${condition})
      BEGIN SELECT RAISE(ABORT, '${FENCE_REFUSAL}'); END;`;
  if (hasTable("local_device_terminal_coverage_receipts")) {
    const table = "local_device_terminal_coverage_receipts";
    source.exec(`
      ${trigger("pdpp_retire_receipt_insert", "INSERT", table, retiredSource("NEW.source_instance_id"))}
      ${trigger("pdpp_retire_receipt_update", "UPDATE", table, `${retiredSource("OLD.source_instance_id")} UNION ALL ${retiredSource("NEW.source_instance_id")}`)}
      ${trigger("pdpp_retire_receipt_delete", "DELETE", table, retiredSource("OLD.source_instance_id"))}
    `);
  }
  if (hasTable("local_device_observed_stream")) {
    const table = "local_device_observed_stream";
    source.exec(`
      ${trigger("pdpp_retire_observed_insert", "INSERT", table, retiredSource("NEW.source_instance_id"))}
      ${trigger("pdpp_retire_observed_update", "UPDATE", table, `${retiredSource("OLD.source_instance_id")} UNION ALL ${retiredSource("NEW.source_instance_id")}`)}
      ${trigger("pdpp_retire_observed_delete", "DELETE", table, retiredSource("OLD.source_instance_id"))}
    `);
  }
  if (hasTable("local_device_terminal_commit_supersessions")) {
    const table = "local_device_terminal_commit_supersessions";
    source.exec(`
      ${trigger("pdpp_retire_supersession_insert", "INSERT", table, retiredCommit("NEW.retired_terminal_commit_id"))}
      ${trigger("pdpp_retire_supersession_update", "UPDATE", table, `${retiredCommit("OLD.retired_terminal_commit_id")} UNION ALL ${retiredCommit("NEW.retired_terminal_commit_id")}`)}
      ${trigger("pdpp_retire_supersession_delete", "DELETE", table, retiredCommit("OLD.retired_terminal_commit_id"))}
    `);
  }
}

function retirementHasSnapshotColumn(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 AS present FROM pragma_table_info('pdpp_legacy_retirements') WHERE name = 'snapshot_path'").get()
  );
}

/**
 * Decide what an earlier attempt left behind, from the legacy file's retirement
 * row, never from whether the canonical file exists. The row is written in the
 * transaction that fences the legacy writer and names the snapshot that will
 * become the canonical file. Publishing links the snapshot to the canonical name
 * and then removes the snapshot's own name. The snapshot still existing with no
 * canonical file is the record that nothing was published; a crash between the
 * link and the removal leaves both names, and a canonical file is checked first.
 *
 * - No row: nothing was attempted. Migrate.
 * - Row, and the named snapshot still exists: the attempt stopped before it
 *   published, and the legacy file still holds every row. Migrate again, and
 *   return the snapshot: it is the only witness until the new attempt's own
 *   retirement row is committed, so the caller removes it only then. Removing it
 *   first would let a second interruption leave a row naming nothing, which a
 *   third start would read as "published".
 * - Row, no snapshot and no canonical file: the snapshot was published and the
 *   canonical file was lost afterwards. The legacy rows may already have been
 *   delivered and acknowledged there, so migrating again would deliver them
 *   twice. A row that names no snapshot (written before snapshots were named)
 *   or one whose snapshot was removed by someone else cannot be told apart, so
 *   they stop the same way. Stop and say what to do.
 */
function settlePriorAttempt(legacyPath: string, canonicalPath: string, sourceInstanceId: string): string | null {
  if (existsSync(canonicalPath)) {
    return null;
  }
  const recorded = readRetirement(legacyPath, sourceInstanceId);
  if (!recorded) {
    return null;
  }
  if (recorded.snapshotPath && existsSync(recorded.snapshotPath)) {
    return recorded.snapshotPath;
  }
  throw new CollectorStateResolutionError(
    "legacy_state_migration_failed",
    `the legacy queue ${legacyPath} for source '${sourceInstanceId}' records a migration that has started, and the file it was migrating into (${canonicalPath}) is missing. This cannot prove that the migration did not already publish a queue that delivered rows, so the legacy queue was not migrated again: its pending rows may already have been delivered. Restore ${canonicalPath} from a backup, or accept that those rows may be delivered a second time by running with --queue ${shellQuote(legacyPath)}`
  );
}

/** True when the legacy file's retirement row for this source names `snapshotPath`, or when it cannot be read. */
function retirementMayNameSnapshot(legacyPath: string, sourceInstanceId: string, snapshotPath: string): boolean {
  try {
    return readRetirement(legacyPath, sourceInstanceId)?.snapshotPath === snapshotPath;
  } catch {
    return true;
  }
}

function readRetirement(legacyPath: string, sourceInstanceId: string): { snapshotPath: string | null } | null {
  const db = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const table = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pdpp_legacy_retirements'")
      .get();
    if (!table) {
      return null;
    }
    const snapshotColumn = retirementHasSnapshotColumn(db) ? "snapshot_path" : "NULL AS snapshot_path";
    const row = db
      .prepare(`SELECT ${snapshotColumn} FROM pdpp_legacy_retirements WHERE source_instance_id = ?`)
      .get(sourceInstanceId);
    if (!row) {
      return null;
    }
    return { snapshotPath: typeof row.snapshot_path === "string" ? row.snapshot_path : null };
  } finally {
    db.close();
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function ambiguousLegacyState(
  canonicalPath: string,
  matches: readonly string[],
  sourceInstanceId: string
): CollectorStateResolutionError {
  return new CollectorStateResolutionError(
    "legacy_state_ambiguous",
    `ambiguous local collector state for source '${sourceInstanceId}': ${matches.length} nonempty legacy stores match; pass --queue explicitly. Canonical path is ${canonicalPath}`
  );
}

function safeStatePathSegment(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function deduplicatePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((path) => path.trim() !== ""))];
}

function isWithin(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === "" || !(relativePath.startsWith("..") || isAbsolute(relativePath));
}

function isNotFoundError(error: unknown): boolean {
  return isNodeError(error) && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return isNodeError(error) && error.code === "EEXIST";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
