// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"
import { closeDb, initDb } from "../server/db.ts"
import { SqliteDriver } from "../server/sqlite-driver.ts"
import {
  openSqliteDatabase,
  type SqliteEncryptionDatabaseConstructor,
  type SqliteEncryptionOptions,
} from "../server/sqlite-encryption.ts"
import Database from "./helpers/sqlite-driver.ts"

const DATABASE_KEY = "sqlite-encryption-test-key"
const WRONG_DATABASE_KEY = "wrong-sqlite-encryption-test-key"
const SQLITE_HEADER = "SQLite format 3\0"

function temporaryDatabase(prefix: string): {
  directory: string
  path: string
} {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  return { directory, path: join(directory, "pdpp.sqlite") }
}

function vector(values: number[]): Buffer {
  return Buffer.from(Float32Array.from(values).buffer as ArrayBuffer)
}

function closeAndRemove(directory: string): void {
  closeDb()
  rmSync(directory, { force: true, recursive: true })
}

function createPlaintextWalFixture(path: string): void {
  const database = new Database(path)
  database.pragma("journal_mode = WAL")
  database.exec(
    "CREATE TABLE known_table (value TEXT NOT NULL); " +
      "INSERT INTO known_table(value) VALUES ('preserve me');"
  )
  database.close()
}

test("fresh keyed SQLite databases are encrypted and reject the wrong key", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-encrypted-")
  try {
    const database = initDb(path, { encryptionKey: DATABASE_KEY })
    database.prepare("CREATE TABLE encryption_probe (value TEXT)").run()
    closeDb()

    assert.notEqual(
      readFileSync(path).subarray(0, SQLITE_HEADER.length).toString("ascii"),
      SQLITE_HEADER
    )
    assert.throws(
      () => initDb(path, { encryptionKey: WRONG_DATABASE_KEY }),
      /Could not open the encrypted SQLite vault/
    )
  } finally {
    closeAndRemove(directory)
  }
})

test("sqlite-vec virtual tables and KNN queries work after encryption", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-vec-encrypted-")
  try {
    const database = initDb(path, { encryptionKey: DATABASE_KEY })
    assert.equal(database.vectorIndexKind, "sqlite-vec")
    database.exec(
      "CREATE VIRTUAL TABLE encrypted_vectors USING vec0(embedding float[2])"
    )
    database
      .prepare("INSERT INTO encrypted_vectors(rowid, embedding) VALUES (?, ?)")
      .run(1n, vector([1, 0]))
    database
      .prepare("INSERT INTO encrypted_vectors(rowid, embedding) VALUES (?, ?)")
      .run(2n, vector([0, 1]))

    const nearest = database
      .prepare(
        "SELECT rowid, distance FROM encrypted_vectors WHERE embedding MATCH ? ORDER BY distance LIMIT 1"
      )
      .get(vector([0.9, 0.1])) as { rowid: number; distance: number }
    assert.equal(nearest.rowid, 1)
    assert.ok(nearest.distance < 0.2)
  } finally {
    closeAndRemove(directory)
  }
})

test("plaintext WAL databases migrate with data, integrity, and WAL mode preserved", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-migrate-")
  try {
    createPlaintextWalFixture(path)
    const database = initDb(path, { encryptionKey: DATABASE_KEY })
    assert.equal(database.pragma("journal_mode", { simple: true }), "wal")
    assert.equal(database.pragma("integrity_check", { simple: true }), "ok")
    assert.deepEqual(database.prepare("SELECT value FROM known_table").get(), {
      value: "preserve me",
    })
    closeDb()

    assert.notEqual(
      readFileSync(path).subarray(0, SQLITE_HEADER.length).toString("ascii"),
      SQLITE_HEADER
    )
    assert.equal(
      readdirSync(directory).some(name =>
        name.startsWith(".pdpp-sqlite-encryption-backup-")
      ),
      false
    )
  } finally {
    closeAndRemove(directory)
  }
})

test("a mid-migration failure restores the original plaintext WAL database", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-migrate-rollback-")
  try {
    createPlaintextWalFixture(path)
    assert.throws(
      () =>
        initDb(path, {
          encryptionKey: DATABASE_KEY,
          onEncryptionMigrationStep(step) {
            if (step === "rekey") {
              throw new Error("injected migration failure")
            }
          },
        }),
      /SQLite vault encryption migration failed; the plaintext database was restored/
    )
    assert.equal(
      readFileSync(path).subarray(0, SQLITE_HEADER.length).toString("ascii"),
      SQLITE_HEADER
    )
    assert.equal(existsSync(path + "-wal"), false)

    const restored = new Database(path)
    assert.deepEqual(restored.prepare("SELECT value FROM known_table").get(), {
      value: "preserve me",
    })
    restored.close()
    assert.equal(
      readdirSync(directory).some(name =>
        name.startsWith(".pdpp-sqlite-encryption-backup-")
      ),
      false
    )
  } finally {
    closeAndRemove(directory)
  }
})

test("an encrypted database without its key fails closed", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-missing-key-")
  try {
    const database = initDb(path, { encryptionKey: DATABASE_KEY })
    database.prepare("CREATE TABLE missing_key_probe (value TEXT)").run()
    closeDb()

    assert.throws(
      () => initDb(path, { encryptionKey: "" }),
      /PDPP_DATABASE_ENCRYPTION_KEY is missing.*refusing to create a replacement key/
    )
  } finally {
    closeAndRemove(directory)
  }
})

test("a Docker-style SQLite start without a key remains plaintext", () => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-docker-")
  try {
    const database = initDb(path, { encryptionKey: "" })
    database.prepare("CREATE TABLE plaintext_probe (value TEXT)").run()
    assert.equal(
      readFileSync(path).subarray(0, SQLITE_HEADER.length).toString("ascii"),
      SQLITE_HEADER
    )
  } finally {
    closeAndRemove(directory)
  }
})

/** A vault whose newest record is only in the -wal file, as after a server that did not close it. */
function createOpenedWalFixture(path: string): void {
  const live = path + "-live"
  createPlaintextWalFixture(live)
  const database = new Database(live)
  database.exec("DELETE FROM known_table")
  database.pragma("wal_checkpoint(TRUNCATE)")
  database.exec("INSERT INTO known_table VALUES ('preserve me')")
  writeFileSync(path, readFileSync(live))
  writeFileSync(path + "-wal", readFileSync(live + "-wal"))
  database.close()
  rmSync(live)
}

const FILE_OPERATIONS = ["copyFileSync", "mkdtempSync", "openSync", "renameSync", "rmSync"] as const

/** Opens the vault as a start of the server does, and closes it. */
function startOnce(path: string, options: SqliteEncryptionOptions = {}): void {
  openSqliteDatabase(
    SqliteDriver as unknown as SqliteEncryptionDatabaseConstructor,
    path,
    1000,
    { encryptionKey: DATABASE_KEY, ...options }
  ).close()
}

/** Every file below `directory` with its content, so that equal states are tried once. */
function stateOf(directory: string): string {
  const hash = createHash("sha256")
  for (const name of (readdirSync(directory, { recursive: true }) as string[]).sort()) {
    const file = join(directory, name)
    hash.update(name + "\0")
    if (fs.statSync(file).isFile()) {
      hash.update(readFileSync(file))
    }
  }
  return hash.digest("hex")
}

/**
 * Runs `start` and returns a copy of the folder as it was before each file operation, halfway
 * through each copy and after each file of a deleted folder: what a stop at that point leaves.
 */
function statesAStopCanLeave(directory: string, start: () => void): string[] {
  const states = new Map<string, string>()
  const original = Object.fromEntries(FILE_OPERATIONS.map(name => [name, fs[name]]))
  const patched = fs as unknown as Record<string, (...args: never[]) => unknown>
  let busy = false
  const record = () => {
    busy = true
    const state = stateOf(directory)
    if (!states.has(state)) {
      const copy = mkdtempSync(directory + "-stopped-")
      // Not cpSync: it can call the functions that are replaced below.
      for (const name of readdirSync(directory, { recursive: true }) as string[]) {
        if (fs.statSync(join(directory, name)).isDirectory()) {
          mkdirSync(join(copy, name), { recursive: true })
        } else {
          mkdirSync(dirname(join(copy, name)), { recursive: true })
          writeFileSync(join(copy, name), readFileSync(join(directory, name)))
        }
      }
      states.set(state, copy)
    }
    busy = false
  }
  for (const name of FILE_OPERATIONS) {
    patched[name] = (...args: never[]) => {
      if (!busy) {
        record()
        const [target, copyTarget] = args as unknown as [string, string]
        if (name === "copyFileSync") {
          const content = readFileSync(target)
          writeFileSync(copyTarget, content.subarray(0, content.length / 2))
          record()
        } else if (name === "rmSync" && existsSync(target) && fs.statSync(target).isDirectory()) {
          for (const file of readdirSync(target)) {
            fs.unlinkSync(join(target, file))
            record()
          }
        }
      }
      return (original[name] as (...args: never[]) => unknown)(...args)
    }
  }
  syncBuiltinESMExports()
  try {
    start()
  } catch {
    // A start that fails leaves states too.
  } finally {
    Object.assign(fs, original)
    syncBuiltinESMExports()
  }
  record()
  return [...states.values()]
}

/** Whether the vault file at `path` opens, with or without the key, and holds the test record. */
function holdsTheRecord(path: string): boolean {
  if (!existsSync(path)) {
    return false
  }
  const scratch = mkdtempSync(join(tmpdir(), "pdpp-sqlite-look-"))
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (existsSync(path + suffix)) {
        writeFileSync(join(scratch, "copy" + suffix), readFileSync(path + suffix))
      }
    }
    for (const key of [null, DATABASE_KEY]) {
      const database = new SqliteDriver(join(scratch, "copy"), { timeout: 1000 })
      try {
        if (key) {
          database.key(Buffer.from(key))
        }
        const row = database.prepare("SELECT value FROM known_table").get() as { value: string } | undefined
        if (row?.value === "preserve me") {
          return true
        }
      } catch {
        // Not this way.
      } finally {
        database.close()
      }
    }
    return false
  } finally {
    rmSync(scratch, { force: true, recursive: true })
  }
}

function copyFolders(directory: string): string[] {
  return readdirSync(directory)
    .filter(name => name.startsWith(".pdpp-sqlite-encryption-"))
    .map(name => join(directory, name))
    .filter(folder => readdirSync(folder).length > 0)
}

function aGoodCopyExists(directory: string): boolean {
  return [directory, ...copyFolders(directory)].some(folder => holdsTheRecord(join(folder, "pdpp.sqlite")))
}

for (const [name, options] of [
  ["succeeds", {}],
  [
    "fails and is undone",
    {
      onEncryptionMigrationStep(step) {
        if (step === "rekey") {
          throw new Error("injected migration failure")
        }
      },
    },
  ],
] as [string, SqliteEncryptionOptions][]) {
  test(`a stop at any point of a vault change that ${name} loses no record, and a good vault leaves no folder behind`, () => {
    const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-stopped-"))
    try {
      const directory = join(root, "vault")
      mkdirSync(directory)
      createOpenedWalFixture(join(directory, "pdpp.sqlite"))
      const stopped = statesAStopCanLeave(directory, () => startOnce(join(directory, "pdpp.sqlite"), options))
      assert.ok(stopped.length > 8, `only ${stopped.length} states`)
      for (const state of stopped) {
        const path = join(state, "pdpp.sqlite")
        const about = readdirSync(state, { recursive: true }).join(", ")
        assert.ok(aGoodCopyExists(state), `after the stop: ${about}`)
        // The second start meets a vault that somebody used after the first one.
        for (const start of [1, 2]) {
          try {
            startOnce(path)
          } catch {
            // A cut vault may not open. Its copy must stay.
          }
          assert.ok(aGoodCopyExists(state), `start ${start} after: ${about}`)
          if (holdsTheRecord(path)) {
            // A stop while the copy was put back leaves the folder under the name that is kept.
            const left = copyFolders(state).filter(folder => !(name !== "succeeds" && folder.includes("-restore-v2-")))
            assert.deepEqual(left, [], `start ${start} after: ${about}`)
          }
          const database = new SqliteDriver(path, { timeout: 1000 })
          database.key(Buffer.from(DATABASE_KEY))
          try {
            database.exec("CREATE TABLE IF NOT EXISTS later (value TEXT)")
          } catch {
            // Nobody can use a vault that does not open.
          } finally {
            database.close()
          }
        }
      }
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
}

/** A vault beside the folder of a change that was cut. */
function cutChange(t: test.TestContext, folderName = ".pdpp-sqlite-encryption-backup-v2-Ab12Cd") {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-cut-")
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const folder = join(directory, folderName)
  mkdirSync(folder)
  createPlaintextWalFixture(join(folder, basename(path)))
  return { directory, folder, path }
}

for (const damage of ["the whole vault", "one page"]) test(`the copy stays when ${damage} was damaged, also after another vault took its place`, t => {
  const { directory, path } = cutChange(t)
  if (damage === "one page") {
    const vault = new SqliteDriver(path, { timeout: 1000 })
    vault.key(Buffer.from(DATABASE_KEY))
    vault.exec("CREATE TABLE large (value BLOB); INSERT INTO large VALUES (zeroblob(40000))")
    vault.close()
    const content = readFileSync(path)
    content.fill(7, content.length - 4096)
    writeFileSync(path, content)
    startOnce(path)
  } else {
    writeFileSync(path, Buffer.alloc(8192, 7))
    assert.throws(() => startOnce(path), /Could not open the encrypted SQLite vault/)
  }
  assert.ok(aGoodCopyExists(directory))
  rmSync(path)
  const other = new SqliteDriver(path, { timeout: 1000 })
  other.key(Buffer.from(DATABASE_KEY))
  other.exec("CREATE TABLE other (value TEXT)")
  other.close()
  startOnce(path)
  startOnce(path)
  assert.ok(aGoodCopyExists(directory))
})

test("a folder of an earlier version, or of another vault, is not deleted", t => {
  for (const [folderName, vault] of [
    [".pdpp-sqlite-encryption-backup-Ab12Cd", "pdpp.sqlite"],
    [".pdpp-sqlite-encryption-backup-v2-Ab12Cd", "other.sqlite"],
  ] as const) {
    const { folder, path } = cutChange(t, folderName)
    const opened = join(dirname(path), vault)
    createPlaintextWalFixture(opened)
    startOnce(opened)
    startOnce(opened)
    assert.ok(holdsTheRecord(join(folder, "pdpp.sqlite")), folderName)
  }
})

test("a folder that cannot be deleted does not undo a finished change, and the next start deletes it", t => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-busy-folder-")
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  createPlaintextWalFixture(path)
  const remove = fs.rmSync
  fs.rmSync = ((target: string, options: fs.RmOptions) => {
    if (basename(target).startsWith(".pdpp-sqlite-encryption-")) {
      // The vault file is gone from the folder when the next file is refused.
      remove(join(target, basename(path)), { force: true })
      writeFileSync(join(target, basename(path) + "-wal"), "refused")
      throw Object.assign(new Error("busy"), { code: "EBUSY" })
    }
    remove(target, options)
  }) as typeof fs.rmSync
  syncBuiltinESMExports()
  try {
    startOnce(path)
  } finally {
    fs.rmSync = remove
    syncBuiltinESMExports()
  }
  assert.ok(holdsTheRecord(path))
  assert.equal(copyFolders(directory).length, 1)
  startOnce(path)
  assert.ok(holdsTheRecord(path))
  assert.deepEqual(copyFolders(directory), [])
})
