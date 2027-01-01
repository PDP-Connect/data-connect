// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { registerSqliteFunctions, type SqliteFunctionHost } from "./sqlite-functions.ts"

export const DATABASE_ENCRYPTION_KEY_ENV = "PDPP_DATABASE_ENCRYPTION_KEY"
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii")
// A change that was cut leaves a -journal file, and the vault is complete only together with it.
const BACKUP_FILE_NAMES = ["", "-wal", "-shm", "-journal"] as const
// A folder with the first prefix is no longer needed once the vault beside it is proven good. A
// folder with the second prefix can be the only good copy of the records, so nothing deletes it.
// "v2" tells them from folders made before the second prefix existed: any of those can be the only
// good copy.
const BACKUP_FOLDER_PREFIX = ".pdpp-sqlite-encryption-backup-v2-"
const KEPT_FOLDER_PREFIX = ".pdpp-sqlite-encryption-restore-v2-"

export interface SqliteEncryptionDatabase {
  close: () => SqliteEncryptionDatabase
  exec: (source: string) => SqliteEncryptionDatabase
  function: SqliteFunctionHost["function"]
  key: (key: Buffer) => number
  pragma: (source: string, options?: { simple?: boolean }) => unknown
  prepare: (sql: string) => {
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
  const descriptor = openSync(path, "r")
  const header = Buffer.alloc(SQLITE_HEADER.length)
  try {
    return (
      readSync(descriptor, header, 0, header.length, 0) === header.length &&
      header.equals(SQLITE_HEADER)
    )
  } finally {
    closeSync(descriptor)
  }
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

function createDatabaseBackup(path: string): DatabaseBackup {
  const directory = mkdtempSync(join(dirname(path), BACKUP_FOLDER_PREFIX))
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
    syncFolder(dirname(path))
    return { directory, path, suffixes }
  } catch (error) {
    rmSync(directory, { force: true, recursive: true })
    throw error
  }
}

/** The folders an interrupted change of the vault at `path` left beside it. */
function leftoverBackupFolders(path: string): string[] {
  const parent = dirname(path)
  if (!existsSync(parent)) {
    return []
  }
  return readdirSync(parent)
    .filter(name => name.startsWith(BACKUP_FOLDER_PREFIX))
    .map(name => join(parent, name))
    .filter(directory =>
      BACKUP_FILE_NAMES.some(suffix =>
        existsSync(join(directory, basename(path) + suffix))
      )
    )
}

/** Renames a backup folder so that no later start deletes it. Returns its new path. */
function keepBackupFolder(directory: string): string {
  const kept = join(
    dirname(directory),
    KEPT_FOLDER_PREFIX + basename(directory).slice(BACKUP_FOLDER_PREFIX.length)
  )
  renameSync(directory, kept)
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
 * Puts the files of `backup` back and deletes its folder. While the vault is incomplete the folder
 * has the kept name, so a start after a stop in between does not delete it.
 */
function restoreDatabaseBackup(backup: DatabaseBackup): void {
  const original = backup.directory
  backup.directory = keepBackupFolder(original)
  for (const suffix of BACKUP_FILE_NAMES) {
    rmSync(backup.path + suffix, { force: true })
  }
  for (const suffix of backup.suffixes) {
    const sourcePath = backup.path + suffix
    copyAndVerify(join(backup.directory, basename(sourcePath)), sourcePath)
  }
  syncFolder(dirname(backup.path))
  renameSync(backup.directory, original)
  backup.directory = original
  removeFolders([original])
}

/** Deletes folders that are no longer needed. One that cannot be deleted waits for the next start. */
function removeFolders(directories: readonly string[]): void {
  for (const directory of directories) {
    try {
      rmSync(directory, { force: true, recursive: true })
    } catch {
      // The vault is complete; only the cleaning up waits.
    }
  }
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
): void {
  const backup = createDatabaseBackup(path)
  let raw: SqliteEncryptionDatabase | null = null
  try {
    notifyMigrationStep(options, "backup-created")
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
      "SQLite vault encryption migration failed; the plaintext database was restored. " +
        detail,
      { cause: error }
    )
  }
}

function assertDatabaseKey(raw: SqliteEncryptionDatabase, path: string): void {
  try {
    raw.prepare("SELECT COUNT(*) AS count FROM sqlite_master").get()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      "Could not open the encrypted SQLite vault at " +
        path +
        " with " +
        DATABASE_ENCRYPTION_KEY_ENV +
        ". Restore the database key from the OS keychain and restart. " +
        detail,
      { cause: error }
    )
  }
}

export function openSqliteDatabase(
  Database: SqliteEncryptionDatabaseConstructor,
  path: string,
  timeout: number,
  options: SqliteEncryptionOptions = {}
): SqliteEncryptionDatabase {
  if (
    path !== ":memory:" &&
    existsSync(path) &&
    !hasPlaintextSqliteHeader(path) &&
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
  const vaultHasContent = isFile && existsSync(path) && statSync(path).size > 0
  if (isFile && !vaultHasContent) {
    keepLeftoverBackupFolders(path)
  }

  const encryptionKey = resolveDatabaseEncryptionKey(options.encryptionKey)
  const key = encryptionKey === null ? null : Buffer.from(encryptionKey, "utf8")
  const mustEncrypt =
    key !== null && vaultHasContent && hasPlaintextSqliteHeader(path)
  if (mustEncrypt) {
    migratePlaintextDatabase(Database, path, timeout, key, options)
  }

  let raw: SqliteEncryptionDatabase | null = null
  try {
    raw = new Database(path, { timeout })
    if (key && isFile) {
      raw.key(key)
      try {
        assertDatabaseKey(raw, path)
      } catch (error) {
        keepLeftoverBackupFolders(path)
        throw error
      }
      if (vaultHasContent) {
        const leftovers = leftoverBackupFolders(path)
        // A change that just finished made the same check.
        if (leftovers.length === 0 || mustEncrypt || passesIntegrityCheck(raw)) {
          removeFolders(leftovers)
        } else {
          keepLeftoverBackupFolders(path)
        }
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
