// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { registerSqliteFunctions, type SqliteFunctionHost } from "./sqlite-functions.ts"

export const DATABASE_ENCRYPTION_KEY_ENV = "PDPP_DATABASE_ENCRYPTION_KEY"
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii")
// https://sqlite.org/fileformat.html#the_rollback_journal
const JOURNAL_HEADER = Buffer.from("d9d505f920a163d7", "hex")
// A change that was cut leaves a -journal file, and the vault is complete only together with it.
const BACKUP_FILE_NAMES = ["", "-wal", "-shm", "-journal"] as const
// Further names a backup folder can have for a moment: the vault file while it is put back, and while it is compared.
const WHOLE_SUFFIX = "-whole"
const ALONE_SUFFIX = "-alone"
const CHANGE_LOCK_SUFFIX = ".change-lock"
// A folder with the first prefix is no longer needed once the vault beside it is proven good and
// holds every record of the folder. A folder with the second prefix can be the only good copy of the
// records, so nothing deletes it. "v2" tells them from folders made before the second prefix existed:
// any of those can be the only good copy. A folder with the third prefix is not a copy to rely on:
// it is not complete yet, or it is being deleted.
const ANY_FOLDER_PREFIX = ".pdpp-sqlite-encryption-"
const BACKUP_FOLDER_PREFIX = ".pdpp-sqlite-encryption-backup-v2-"
const KEPT_FOLDER_PREFIX = ".pdpp-sqlite-encryption-restore-v2-"
const UNUSED_FOLDER_PREFIX = ".pdpp-sqlite-encryption-unused-v2-"

export interface SqliteEncryptionDatabase {
  close: () => SqliteEncryptionDatabase
  exec: (source: string) => SqliteEncryptionDatabase
  function: SqliteFunctionHost["function"]
  key: (key: Buffer) => number
  pragma: (source: string, options?: { simple?: boolean }) => unknown
  prepare: (sql: string) => {
    all: <T = Record<string, unknown>>(...params: unknown[]) => T[]
    run: (...params: unknown[]) => unknown
    get: <T = Record<string, unknown>>(...params: unknown[]) => T | undefined
  }
  rekey: (key: Buffer) => number
  serialize: () => Buffer
}

export interface SqliteEncryptionDatabaseConstructor {
  new (filename: string | Buffer, options: { timeout: number }): SqliteEncryptionDatabase
}

export type SqliteEncryptionMigrationStep =
  | "backup-created"
  | "opened-plaintext"
  | "journal-mode-delete"
  | "rekey"
  | "journal-mode-wal"
  | "integrity-check"
  | "known-table-read"

export interface SqliteEncryptionOptions {
  encryptionKey?: string
  onEncryptionMigrationStep?: (step: SqliteEncryptionMigrationStep) => void
}

interface DatabaseBackup {
  directory: string
  path: string
  suffixes: string[]
}

export function resolveDatabaseEncryptionKey(
  value = process.env[DATABASE_ENCRYPTION_KEY_ENV]
): string | null {
  if (typeof value !== "string") {
    return null
  }
  const key = value.trim()
  return key.length > 0 ? key : null
}

export function hasPlaintextSqliteHeader(path: string): boolean {
  if (!existsSync(path) || statSync(path).size === 0) {
    return true
  }
  return readBytes(path, 0, SQLITE_HEADER.length).equals(SQLITE_HEADER)
}

function holdsContent(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0
}

/** Up to `length` bytes of the file at `path` from `position`; fewer when the file ends before. */
function readBytes(path: string, position: number, length: number): Buffer {
  const descriptor = openSync(path, "r")
  const bytes = Buffer.alloc(length)
  try {
    return bytes.subarray(0, readSync(descriptor, bytes, 0, length, position))
  } finally {
    closeSync(descriptor)
  }
}

/**
 * Whether a stop cut the change of the vault at `path` to an encrypted one. SQLite saves each page in the -journal file
 * before it changes it, the first page first. So a saved first page with SQLite's own header, beside a vault without it,
 * can only come from that change. Until SQLite has put the saved pages back, no key opens such a vault, also not the right
 * one. A wrong key for a finished vault never looks like this.
 */
function encryptionWasCut(path: string): boolean {
  const journal = path + "-journal"
  if (!existsSync(journal) || hasPlaintextSqliteHeader(path)) {
    return false
  }
  const header = readBytes(journal, 0, 28)
  if (header.length < 28 || !header.subarray(0, 8).equals(JOURNAL_HEADER)) {
    return false
  }
  // The header fills one sector. The first saved page follows it: its number, then its content.
  const first = readBytes(journal, header.readUInt32BE(20), 4 + SQLITE_HEADER.length)
  return (
    first.length === 4 + SQLITE_HEADER.length &&
    first.readUInt32BE(0) === 1 &&
    first.subarray(4).equals(SQLITE_HEADER)
  )
}

function digestFile(path: string): string {
  const hash = createHash("sha256")
  const descriptor = openSync(path, "r")
  const buffer = Buffer.allocUnsafe(64 * 1024)
  try {
    let bytesRead = 0
    do {
      bytesRead = readSync(descriptor, buffer, 0, buffer.length, null)
      if (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead))
      }
    } while (bytesRead > 0)
  } finally {
    closeSync(descriptor)
  }
  return hash.digest("hex")
}

function syncToDisk(path: string, flags: "r" | "r+"): void {
  const descriptor = openSync(path, flags)
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

/** Saves new and changed names in `directory`. Windows cannot open a folder for this. */
function syncFolder(directory: string): void {
  if (process.platform !== "win32") {
    syncToDisk(directory, "r")
  }
}

function copyAndVerify(sourcePath: string, backupPath: string): void {
  copyFileSync(sourcePath, backupPath)
  syncToDisk(backupPath, "r+")
  const sourceStat = statSync(sourcePath)
  const backupStat = statSync(backupPath)
  if (
    sourceStat.size !== backupStat.size ||
    digestFile(sourcePath) !== digestFile(backupPath)
  ) {
    throw new Error(
      "SQLite backup verification failed for " + basename(sourcePath)
    )
  }
}

// Another program, such as a virus scan, can hold a file for a moment, and Windows then refuses to rename or delete it.
const BUSY_FILE_CODES = new Set(["EACCES", "EBUSY", "EPERM"])
const BUSY_FILE_WAITS_MS = [50, 100, 200, 400, 800, 1500]

function isBusyFileError(error: unknown): boolean {
  return BUSY_FILE_CODES.has(String((error as NodeJS.ErrnoException | null)?.code))
}

/** Runs `change`, and again for about three seconds while another program holds the file. */
function whenFree(change: () => void): void {
  for (const wait of BUSY_FILE_WAITS_MS) {
    try {
      change()
      return
    } catch (error) {
      if (!isBusyFileError(error)) {
        throw error
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
  }
  change()
}

const COPY_CHUNK_BYTES = 1024 * 1024

/**
 * Copies a vault file to its place without a rename. Its header stays zeros until the rest is on the disk and equal to
 * the source, so that no start takes a file that a stop left unfinished for the vault: see `isUnfinishedCopy`.
 */
function copyHeaderLast(sourcePath: string, path: string): void {
  const size = statSync(sourcePath).size
  const withoutHeader = (from: string, position: number): Buffer => {
    const bytes = readBytes(from, position, COPY_CHUNK_BYTES)
    return position === 0 ? bytes.fill(0, 0, SQLITE_HEADER.length) : bytes
  }
  const descriptor = openSync(path, "w")
  try {
    for (let position = 0; position < size; position += COPY_CHUNK_BYTES) {
      writeWhole(descriptor, withoutHeader(sourcePath, position), position)
    }
    fsyncSync(descriptor)
    for (let position = 0; position < size; position += COPY_CHUNK_BYTES) {
      if (!withoutHeader(path, position).equals(withoutHeader(sourcePath, position))) {
        throw new Error("SQLite backup verification failed for " + basename(sourcePath))
      }
    }
    writeWhole(descriptor, readBytes(sourcePath, 0, SQLITE_HEADER.length), 0)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function writeWhole(descriptor: number, bytes: Buffer, position: number): void {
  for (let written = 0; written < bytes.length; ) {
    written += writeSync(descriptor, bytes, written, bytes.length - written, position + written)
  }
}

/** Whether the file at `path` is one that `copyHeaderLast` did not finish. Neither kind of vault begins with zeros. */
function isUnfinishedCopy(path: string): boolean {
  return holdsContent(path) && readBytes(path, 0, SQLITE_HEADER.length).every(byte => byte === 0)
}

/** Copies the files of the vault at `path` into a new folder with `prefix`. */
function copyVault(path: string, prefix: string): DatabaseBackup {
  const directory = mkdtempSync(join(dirname(path), prefix))
  const suffixes: string[] = []
  try {
    for (const suffix of BACKUP_FILE_NAMES) {
      const sourcePath = path + suffix
      if (!existsSync(sourcePath)) {
        continue
      }
      copyAndVerify(sourcePath, join(directory, basename(sourcePath)))
      suffixes.push(suffix)
    }
    syncFolder(directory)
    return { directory, path, suffixes }
  } catch (error) {
    deleteIfPossible(directory)
    throw error
  }
}

function createDatabaseBackup(path: string): DatabaseBackup {
  // The name says that the copy is not complete, until it is.
  const backup = copyVault(path, UNUSED_FOLDER_PREFIX)
  const named = withPrefix(backup.directory, UNUSED_FOLDER_PREFIX, BACKUP_FOLDER_PREFIX)
  try {
    whenFree(() => renameSync(backup.directory, named))
  } catch (error) {
    deleteIfPossible(backup.directory)
    if (!isBusyFileError(error)) {
      throw error
    }
    // The vault is untouched until the copy is complete, so this name too is safe from the start.
    const direct = copyVault(path, BACKUP_FOLDER_PREFIX)
    syncFolder(dirname(path))
    return direct
  }
  syncFolder(dirname(path))
  return { ...backup, directory: named }
}

/** Deletes a file or folder that nobody needs. What cannot be deleted stays, and nothing else depends on it. */
function deleteIfPossible(target: string): void {
  try {
    rmSync(target, { force: true, recursive: true })
  } catch {
    // Only the cleaning up is left undone.
  }
}

/** The folders beside the vault at `path` that have `prefix` and hold files of this vault. */
function foldersWithPrefix(path: string, prefix: string): string[] {
  const parent = dirname(path)
  if (!existsSync(parent)) {
    return []
  }
  return readdirSync(parent)
    .filter(name => name.startsWith(prefix))
    .map(name => join(parent, name))
    .filter(directory =>
      BACKUP_FILE_NAMES.some(suffix =>
        existsSync(join(directory, basename(path) + suffix))
      )
    )
}

/** The folders an interrupted change of the vault at `path` left beside it. */
function leftoverBackupFolders(path: string): string[] {
  return foldersWithPrefix(path, BACKUP_FOLDER_PREFIX)
}

/** Where the owner finds a copy of the vault at `path`, as a sentence for a message. Empty when there is none. */
function whereCopiesAre(path: string): string {
  const folders = foldersWithPrefix(path, ANY_FOLDER_PREFIX).filter(
    directory =>
      !basename(directory).startsWith(UNUSED_FOLDER_PREFIX) &&
      holdsContent(join(directory, basename(path)))
  )
  return folders.length === 0
    ? ""
    : " An earlier copy of the vault is in " +
        folders.join(" and in ") +
        ". Do not delete it."
}

function withPrefix(directory: string, from: string, to: string): string {
  return join(dirname(directory), to + basename(directory).slice(from.length))
}

/**
 * Renames a backup folder so that no later start looks at it again. Returns where it is now. A folder that cannot be
 * renamed is as safe as before: the next start compares it again, and deletes it only when the vault has all its rows.
 */
function keepBackupFolder(directory: string): string {
  const kept = withPrefix(directory, BACKUP_FOLDER_PREFIX, KEPT_FOLDER_PREFIX)
  try {
    renameSync(directory, kept)
  } catch {
    return directory
  }
  syncFolder(dirname(directory))
  return kept
}

/** For a vault that is missing, empty or damaged: a folder beside it can be the only good copy. */
function keepLeftoverBackupFolders(path: string): void {
  for (const directory of leftoverBackupFolders(path)) {
    keepBackupFolder(directory)
  }
}

/**
 * Puts the files of `backup` back and deletes its folder. The vault file itself goes first and
 * comes back last, whole: until then the vault is missing or has no header, and a start says so and
 * names the folder.
 */
function restoreDatabaseBackup(backup: DatabaseBackup): void {
  backup.directory = keepBackupFolder(backup.directory)
  for (const suffix of BACKUP_FILE_NAMES) {
    whenFree(() => rmSync(backup.path + suffix, { force: true }))
  }
  syncFolder(dirname(backup.path))
  for (const suffix of backup.suffixes.filter(suffix => suffix !== "")) {
    const sourcePath = backup.path + suffix
    copyAndVerify(join(backup.directory, basename(sourcePath)), sourcePath)
  }
  const whole = join(backup.directory, basename(backup.path) + WHOLE_SUFFIX)
  copyAndVerify(join(backup.directory, basename(backup.path)), whole)
  syncFolder(dirname(backup.path))
  try {
    whenFree(() => renameSync(whole, backup.path))
  } catch (error) {
    if (!isBusyFileError(error)) {
      throw error
    }
    deleteIfPossible(whole)
    copyHeaderLast(join(backup.directory, basename(backup.path)), backup.path)
  }
  syncFolder(dirname(backup.path))
  removeFolder(backup.directory)
}

/** Deletes a folder that is no longer needed. One that cannot be deleted waits for the next start. */
function removeFolder(directory: string): void {
  const prefix = [BACKUP_FOLDER_PREFIX, KEPT_FOLDER_PREFIX].find(each => basename(directory).startsWith(each))
  try {
    // First the name, so that a folder with only some of its files is not taken for a copy.
    const unused = prefix ? withPrefix(directory, prefix, UNUSED_FOLDER_PREFIX) : directory
    if (prefix) {
      whenFree(() => renameSync(directory, unused))
      syncFolder(dirname(directory))
    }
    rmSync(unused, { force: true, recursive: true })
  } catch {
    // The vault is complete; only the cleaning up waits.
  }
}

/**
 * Deletes the folders beside the vault at `path` that an earlier start did not finish or not delete. One with any other
 * file stays: it can be the unfinished copy of another vault.
 */
function removeUnusedFolders(path: string): void {
  const own = new Set([...BACKUP_FILE_NAMES, WHOLE_SUFFIX, ALONE_SUFFIX].map(suffix => basename(path) + suffix))
  for (const name of readdirSync(dirname(path)).filter(each => each.startsWith(UNUSED_FOLDER_PREFIX))) {
    const folder = join(dirname(path), name)
    if (namesIn(folder)?.every(file => own.has(file))) {
      removeFolder(folder)
    }
  }
}

/** The names in `folder`, or null when it cannot be read. */
function namesIn(folder: string): string[] | null {
  try {
    return readdirSync(folder)
  } catch {
    return null
  }
}

function quoted(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"'
}

/** Whether table `name` of the attached database `copy` has a row that the same table of the vault lacks. */
function lacksARow(raw: SqliteEncryptionDatabase, name: string): boolean {
  const table = quoted(name)
  const columns = raw
    .prepare("SELECT name, pk FROM pragma_table_info(?, 'copy')")
    .all<{ name: string; pk: number }>(name)
  const keys = columns.filter(column => column.pk > 0)
  const inCopy = (column: { name: string }) => `c.${quoted(column.name)}`
  const inVault = (column: { name: string }) => `v.${quoted(column.name)}`
  if (keys.length === 0) {
    // Without a key of its own a table can hold equal rows, and SQLite can number them again.
    const rows = (schema: string, column: (column: { name: string }) => string, alias: string) => {
      const values = columns.map(each => `${column(each)} COLLATE BINARY`).join(", ")
      return `SELECT ${values}, COUNT(*) FROM ${schema}.${table} ${alias} GROUP BY ${values}`
    }
    const missing = raw.prepare(`${rows("copy", inCopy, "c")} EXCEPT ${rows("main", inVault, "v")} LIMIT 1`)
    return missing.get() !== undefined
  }
  const sameKey = keys.map(key => `${inVault(key)} = ${inCopy(key)}`).join(" AND ")
  const differs = columns.map(each => `${inVault(each)} COLLATE BINARY IS NOT ${inCopy(each)}`).join(" OR ")
  const missing = raw.prepare(
    `SELECT 1 FROM copy.${table} c LEFT JOIN main.${table} v ON ${sameKey} WHERE ${inVault(keys[0]!)} IS NULL OR ${differs} LIMIT 1`
  )
  return missing.get() !== undefined
}

/**
 * Whether the open vault holds every row of the vault file at `copyPath`, unchanged. Only then is that copy not needed:
 * the vault can be another one, or an older one, that somebody put in its place. Anything that cannot be read says no.
 */
function holdsEveryRowOf(
  Database: SqliteEncryptionDatabaseConstructor,
  vault: { key: Buffer; path: string; timeout: number },
  copyPath: string,
  copyKey: string
): boolean {
  if (!holdsContent(copyPath)) {
    return false
  }
  let raw: SqliteEncryptionDatabase | null = null
  try {
    raw = new Database(vault.path, { timeout: vault.timeout })
    registerSqliteFunctions(raw)
    raw.key(vault.key)
    raw.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get()
    raw.prepare("ATTACH DATABASE ? AS copy KEY ?").run(copyPath, copyKey)
    // A virtual table keeps its rows in ordinary tables, which are compared. The names with sqlite_ are SQLite's own.
    const tables = raw
      .prepare("SELECT name FROM pragma_table_list WHERE schema = 'copy' AND type IN ('table', 'shadow')")
      .all<{ name: string }>()
      .filter(({ name }) => !name.startsWith("sqlite_"))
    for (const { name } of tables) {
      if (lacksARow(raw, name)) {
        return false
      }
    }
    return true
  } catch {
    return false
  } finally {
    raw?.close()
  }
}

/**
 * Whether the open vault holds every row of the file that a cut change left, as `folder` keeps it. The file is read
 * without its -journal file, under a second name: when another vault was put there, its rows are in the file alone.
 */
function holdsEveryRowOfCutVault(
  Database: SqliteEncryptionDatabaseConstructor,
  vault: { key: Buffer; path: string; timeout: number },
  folder: string
): boolean {
  const alone = join(folder, basename(vault.path) + ALONE_SUFFIX)
  try {
    linkSync(join(folder, basename(vault.path)), alone)
    return holdsEveryRowOf(Database, vault, alone, vault.key.toString("utf8"))
  } catch {
    return false
  } finally {
    deleteIfPossible(alone)
  }
}

/** Whether the open vault has everything that a backup folder holds, so that nobody needs the folder. */
function needsNoCopy(
  Database: SqliteEncryptionDatabaseConstructor,
  vault: { key: Buffer; path: string; timeout: number },
  folder: string
): boolean {
  const copyPath = join(folder, basename(vault.path))
  // Opened with its -journal file, the file of a cut change would lose what only that file holds.
  return hasPlaintextSqliteHeader(copyPath)
    ? holdsEveryRowOf(Database, vault, copyPath, "")
    : holdsEveryRowOfCutVault(Database, vault, folder)
}

function passesIntegrityCheck(raw: SqliteEncryptionDatabase): boolean {
  try {
    // The check computes the indexes again, and one of them can call these functions.
    registerSqliteFunctions(raw)
    return raw.pragma("integrity_check", { simple: true }) === "ok"
  } catch {
    // A damaged page can end the check with an error.
    return false
  }
}

function notifyMigrationStep(
  options: SqliteEncryptionOptions,
  step: SqliteEncryptionMigrationStep
): void {
  options.onEncryptionMigrationStep?.(step)
}

function migratePlaintextDatabase(
  Database: SqliteEncryptionDatabaseConstructor,
  path: string,
  timeout: number,
  key: Buffer,
  options: SqliteEncryptionOptions
): DatabaseBackup {
  const backup = createDatabaseBackup(path)
  let raw: SqliteEncryptionDatabase | null = null
  try {
    notifyMigrationStep(options, "backup-created")
    // Opened without the key, SQLite first undoes a change that was cut.
    raw = new Database(path, { timeout })
    // The integrity check below computes the indexes again, and one of them can call these functions.
    registerSqliteFunctions(raw)
    notifyMigrationStep(options, "opened-plaintext")
    const deleteJournalMode = raw.pragma("journal_mode = DELETE", {
      simple: true,
    })
    if (String(deleteJournalMode).toLowerCase() !== "delete") {
      throw new Error("SQLite did not enter DELETE journal mode before rekey")
    }
    notifyMigrationStep(options, "journal-mode-delete")
    raw.rekey(key)
    notifyMigrationStep(options, "rekey")
    const walJournalMode = raw.pragma("journal_mode = WAL", { simple: true })
    if (String(walJournalMode).toLowerCase() !== "wal") {
      throw new Error("SQLite did not restore WAL journal mode after rekey")
    }
    notifyMigrationStep(options, "journal-mode-wal")
    const integrity = raw.pragma("integrity_check", { simple: true })
    if (integrity !== "ok") {
      throw new Error("PRAGMA integrity_check returned " + String(integrity))
    }
    notifyMigrationStep(options, "integrity-check")
    raw.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get()
    notifyMigrationStep(options, "known-table-read")
    raw.close()
    raw = null
    return backup
  } catch (error) {
    try {
      raw?.close()
    } catch {
      // Restore is the load-bearing recovery path; a close failure must not
      // prevent it from running.
    }
    try {
      restoreDatabaseBackup(backup)
    } catch (restoreError) {
      throw new Error(
        "SQLite vault encryption migration failed and backup restore also failed. Preserve the database backup at " +
          backup.directory +
          " and do not restart until it is recovered.",
        { cause: restoreError }
      )
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      "SQLite vault encryption migration failed; " +
        (hasPlaintextSqliteHeader(path)
          ? "the plaintext database was restored. "
          : "the files of the vault at " + path + " are as they were before this start. ") +
        detail +
        whereCopiesAre(path),
      { cause: error }
    )
  }
}

function assertDatabaseKey(raw: SqliteEncryptionDatabase, path: string): void {
  try {
    raw.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get()
  } catch (error) {
    // Renamed first, so that the message names the folder where the owner finds it.
    keepLeftoverBackupFolders(path)
    const detail = error instanceof Error ? error.message : String(error)
    const copies = whereCopiesAre(path)
    // With a copy beside it, the vault can come from a change that went wrong, and then the key is not at fault.
    const advice = copies
      ? ". Either the vault is damaged or " +
        DATABASE_ENCRYPTION_KEY_ENV +
        " is not its key." +
        copies +
        " "
      : " with " +
        DATABASE_ENCRYPTION_KEY_ENV +
        ". Restore the database key from the OS keychain and restart. "
    throw new Error(
      "Could not open the encrypted SQLite vault at " + path + advice + detail,
      { cause: error }
    )
  }
}

/**
 * Lets one start at a time change the vault at `path` and the folders beside it. The lock is SQLite's own, on a file with
 * nothing in it: the system drops it when its process ends, however it ends, so a killed start leaves no lock. The file
 * stays, because two starts that each made a new one would hold two locks. Returns null where the file cannot be locked.
 */
function lockChange(
  Database: SqliteEncryptionDatabaseConstructor,
  path: string,
  timeout: number
): SqliteEncryptionDatabase | null {
  let lock: SqliteEncryptionDatabase | null = null
  try {
    lock = new Database(path + CHANGE_LOCK_SUFFIX, { timeout })
    return lock.exec("BEGIN EXCLUSIVE")
  } catch (error) {
    lock?.close()
    if (String((error as { code?: unknown } | null)?.code).startsWith("SQLITE_BUSY")) {
      // SQLite gives one code for both reasons.
      throw new Error(
        "The SQLite vault at " +
          path +
          " cannot be locked: either another start is changing it, and the app can start once that has finished, " +
          "or its disk does not support file locks.",
        { cause: error }
      )
    }
    return null
  }
}

/** Whether this start can change the vault file or a folder beside it, or another start can be doing so now. */
function changeIsPossible(path: string): boolean {
  // In this order: a change makes its folder before it touches the vault, and removes it after the vault is finished.
  return (
    (holdsContent(path) && (hasPlaintextSqliteHeader(path) || encryptionWasCut(path))) ||
    foldersWithPrefix(path, ANY_FOLDER_PREFIX).length > 0
  )
}

export function openSqliteDatabase(
  Database: SqliteEncryptionDatabaseConstructor,
  path: string,
  timeout: number,
  options: SqliteEncryptionOptions = {}
): SqliteEncryptionDatabase {
  const hasKey = resolveDatabaseEncryptionKey(options.encryptionKey) !== null
  const lock = path !== ":memory:" && hasKey && changeIsPossible(path) ? lockChange(Database, path, timeout) : null
  try {
    return openUnderLock(Database, path, timeout, options)
  } finally {
    lock?.close()
  }
}

function openUnderLock(
  Database: SqliteEncryptionDatabaseConstructor,
  path: string,
  timeout: number,
  options: SqliteEncryptionOptions
): SqliteEncryptionDatabase {
  if (
    path !== ":memory:" &&
    existsSync(path) &&
    !hasPlaintextSqliteHeader(path) &&
    !isUnfinishedCopy(path) &&
    !resolveDatabaseEncryptionKey(options.encryptionKey)
  ) {
    throw new Error(
      "The SQLite vault at " +
        path +
        " is encrypted, but " +
        DATABASE_ENCRYPTION_KEY_ENV +
        " is missing. Restore the database key from the OS keychain and restart; refusing to create a replacement key."
    )
  }

  const isFile = path !== ":memory:"
  const vaultHasContent = isFile && holdsContent(path) && !isUnfinishedCopy(path)
  if (isFile && !vaultHasContent) {
    keepLeftoverBackupFolders(path)
    const copies = whereCopiesAre(path)
    if (copies) {
      // A new, empty vault here would look as if every record were gone.
      throw new Error(
        "The SQLite vault at " +
          path +
          " is missing or not complete." +
          copies +
          " Copy the files from there to " +
          dirname(path) +
          " and restart. To begin with an empty vault instead, move the folder to another place first."
      )
    }
  }

  const encryptionKey = resolveDatabaseEncryptionKey(options.encryptionKey)
  const key = encryptionKey === null ? null : Buffer.from(encryptionKey, "utf8")
  const wasCut = key !== null && vaultHasContent && encryptionWasCut(path)
  const mustEncrypt =
    key !== null &&
    vaultHasContent &&
    (wasCut || hasPlaintextSqliteHeader(path))
  const backup = mustEncrypt
    ? migratePlaintextDatabase(Database, path, timeout, key, options)
    : null

  let raw: SqliteEncryptionDatabase | null = null
  try {
    raw = new Database(path, { timeout })
    if (key && isFile) {
      raw.key(key)
      assertDatabaseKey(raw, path)
      if (vaultHasContent) {
        const vault = { key, path, timeout }
        if (backup && wasCut) {
          // These files are as the stop left them. Somebody can have put another vault beside the old -journal file.
          backup.directory = keepBackupFolder(backup.directory)
          if (needsNoCopy(Database, vault, backup.directory)) {
            removeFolder(backup.directory)
          }
        } else if (backup) {
          // The vault was made from exactly these files a moment ago, with all checks.
          removeFolder(backup.directory)
        }
        const leftovers = leftoverBackupFolders(path).filter(folder => folder !== backup?.directory)
        // A change that just finished made the same check.
        const isGood = leftovers.length === 0 || mustEncrypt || passesIntegrityCheck(raw)
        for (const folder of leftovers) {
          if (isGood && needsNoCopy(Database, vault, folder)) {
            removeFolder(folder)
          } else {
            keepBackupFolder(folder)
          }
        }
        removeUnusedFolders(path)
      }
    }
    return raw
  } catch (error) {
    try {
      raw?.close()
    } catch {
      // Preserve the original open error.
    }
    throw error
  }
}
