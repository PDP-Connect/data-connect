// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs, {
  existsSync,
  linkSync,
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
// Windows can hold a file for a moment after it was closed.
const REMOVE = { force: true, maxRetries: 10, recursive: true }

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
  rmSync(directory, REMOVE)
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

const FILE_OPERATIONS = ["copyFileSync", "mkdtempSync", "openSync", "renameSync", "rmSync", "writeSync"] as const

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
        } else if (name === "writeSync") {
          const [descriptor, bytes, from, length, position] = args as unknown as [number, Buffer, number, number, number]
          // A stop cannot cut the 16 bytes of a header: they are one write within one block of the disk.
          if (length > SQLITE_HEADER.length) {
            const write = original.writeSync as typeof fs.writeSync
            write(descriptor, bytes, from, Math.floor(length / 2), position)
            record()
          }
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
    rmSync(scratch, REMOVE)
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
          if (start === 1) {
            assert.ok(!existsSync(path) || holdsTheRecord(path), `a vault without the record after: ${about}`)
          }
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
      rmSync(root, REMOVE)
    }
  })
}

/** A vault beside the folder of a change that was cut. */
function cutChange(t: test.TestContext, folderName = ".pdpp-sqlite-encryption-backup-v2-Ab12Cd") {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-cut-")
  t.after(() => rmSync(directory, REMOVE))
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
  t.after(() => rmSync(directory, REMOVE))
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

const CUT_ROWS = 6000

/** A vault large enough that SQLite writes its encrypted pages in more than one go. */
function createLargeFixture(path: string): void {
  const database = new Database(path)
  database.pragma("journal_mode = WAL")
  database.exec(
    "CREATE TABLE known_table (value TEXT NOT NULL); INSERT INTO known_table VALUES ('preserve me'); " +
      "CREATE TABLE large (id INTEGER PRIMARY KEY, name TEXT, content BLOB); CREATE INDEX large_name ON large(name); " +
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${CUT_ROWS}) ` +
      "INSERT INTO large SELECT i, 'row ' || i, randomblob(2000) FROM n"
  )
  database.close()
}

/** A module of the server, as the text of an import in a process of its own. */
const serverModule = (name: string) => JSON.stringify(new URL(`../server/${name}`, import.meta.url).href)

/** Encrypts the vault at `path` in a process of its own, with SQLite's calls of a first start and nothing around them. */
function encryptInChild(path: string) {
  return spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { SqliteDriver } from ${serverModule("sqlite-driver.ts")};
       const database = new SqliteDriver(process.argv[1], { timeout: 1000 });
       database.pragma("journal_mode = DELETE");
       database.rekey(Buffer.from(process.argv[2]));
       database.close()`,
      path,
      DATABASE_KEY,
    ],
    { cwd: dirname(import.meta.dirname), stdio: "inherit" }
  )
}

function isEncrypted(path: string): boolean {
  const descriptor = fs.openSync(path, "r")
  const header = Buffer.alloc(SQLITE_HEADER.length)
  fs.readSync(descriptor, header, 0, header.length, 0)
  fs.closeSync(descriptor)
  return header.toString("latin1") !== SQLITE_HEADER
}

/** The files of a change: the vault before and after it, and the -journal file SQLite had while it wrote. */
async function recordedChange(directory: string) {
  const path = join(directory, "recorded.sqlite")
  const journal = join(directory, "recorded-journal")
  createLargeFixture(path)
  const opened = new Database(path)
  opened.pragma("journal_mode = DELETE")
  opened.close()
  const before = readFileSync(path)
  const child = encryptInChild(path)
  const ended = once(child, "exit")
  // A second name for the file keeps its content when SQLite deletes it. SQLite makes short ones before the long one.
  for (let size = 0; size < 1_000_000; ) {
    assert.equal(child.exitCode, null, "the change ended before its journal was seen")
    try {
      size = fs.statSync(path + "-journal").size
      if (size >= 1_000_000) linkSync(path + "-journal", journal)
    } catch {
      size = 0
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal((await ended)[0], 0)
  return { after: readFileSync(path), before, journal: readFileSync(journal) }
}

function assertWholeVault(path: string, about: string): void {
  const database = new SqliteDriver(path, { timeout: 1000 })
  try {
    database.key(Buffer.from(DATABASE_KEY))
    assert.equal(database.pragma("integrity_check", { simple: true }), "ok", about)
    assert.deepEqual(
      database.prepare("SELECT COUNT(*) AS count, COUNT(DISTINCT content) AS contents FROM large").get(),
      { contents: CUT_ROWS, count: CUT_ROWS },
      about
    )
    assert.deepEqual(database.prepare("SELECT value FROM known_table").get(), { value: "preserve me" }, about)
  } finally {
    database.close()
  }
}

test("the next start finishes a change that was stopped while SQLite wrote the encrypted pages", async t => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-cut-pages-"))
  t.after(() => rmSync(root, REMOVE))
  const { after, before, journal } = await recordedChange(root)
  const pages = after.length / 4096
  for (const written of [1, 2, Math.floor(pages / 2), pages - 1, pages]) {
    const directory = mkdtempSync(join(root, "stop-"))
    const path = join(directory, "pdpp.sqlite")
    const about = `${written} of ${pages} pages written`
    writeFileSync(path, Buffer.concat([after.subarray(0, written * 4096), before.subarray(written * 4096)]))
    writeFileSync(path + "-journal", journal)
    startOnce(path)
    assertWholeVault(path, about)
    startOnce(path)
    assertWholeVault(path, `${about}, second start`)
    // A half-written vault file cannot be compared, so its folder stays. A complete one can.
    if (written === pages) assert.deepEqual(copyFolders(directory), [], about)
    if (written <= pages / 2) assert.equal(copyFolders(directory).length, 1, about)
    rmSync(directory, REMOVE)
  }
})

test("the next start finishes a change whose process was killed", async t => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-killed-"))
  t.after(() => rmSync(root, REMOVE))
  const source = join(root, "source.sqlite")
  createLargeFixture(source)
  for (let attempt = 1; ; attempt++) {
    const directory = mkdtempSync(join(root, "vault-"))
    const path = join(directory, "pdpp.sqlite")
    fs.copyFileSync(source, path)
    const child = encryptInChild(path)
    const ended = once(child, "exit")
    await once(child, "spawn")
    // Without a pause: the pages are written within milliseconds.
    for (const until = Date.now() + 20_000; !isEncrypted(path) && Date.now() < until; );
    child.kill("SIGKILL")
    await ended
    const cut = existsSync(path + "-journal") && isEncrypted(path)
    startOnce(path)
    assertWholeVault(path, `attempt ${attempt}`)
    if (cut) return
    if (attempt === 10) {
      // The test above has the same files without a kill, on every system.
      assert.notEqual(process.platform, "linux", "no kill came while the pages were written")
      t.diagnostic("no kill came while the pages were written")
      return
    }
  }
})

test("a wrong key changes nothing in the vault and in the copy beside it", t => {
  const { directory, folder, path } = cutChange(t)
  createPlaintextWalFixture(path)
  startOnce(path)
  mkdirSync(folder, { recursive: true })
  createPlaintextWalFixture(join(folder, basename(path)))
  const vault = readFileSync(path)
  const copy = readFileSync(join(folder, basename(path)))
  for (let start = 1; start <= 2; start++) {
    assert.throws(
      () => startOnce(path, { encryptionKey: WRONG_DATABASE_KEY }),
      (error: Error) => {
        const [kept] = copyFolders(directory)
        assert.match(error.message, /Could not open the encrypted SQLite vault/)
        assert.ok(kept && error.message.includes(kept), error.message)
        assert.deepEqual(readFileSync(join(kept, basename(path))), copy)
        return true
      }
    )
    assert.deepEqual(readFileSync(path), vault)
  }
  startOnce(path)
  assert.ok(holdsTheRecord(path))
})

test("a missing vault with a copy beside it is not replaced by an empty one", t => {
  for (const folderName of [
    ".pdpp-sqlite-encryption-restore-v2-Ab12Cd",
    ".pdpp-sqlite-encryption-backup-v2-Ab12Cd",
    ".pdpp-sqlite-encryption-backup-Ab12Cd",
  ]) {
    const { directory, path } = cutChange(t, folderName)
    for (const start of [1, 2]) {
      assert.throws(
        () => startOnce(path),
        (error: Error) => {
          const [kept] = copyFolders(directory)
          assert.match(error.message, /is missing/)
          assert.ok(kept && error.message.includes(kept), error.message)
          return true
        },
        `${folderName}, start ${start}`
      )
      assert.equal(existsSync(path), false)
    }
    const [kept = ""] = copyFolders(directory)
    fs.copyFileSync(join(kept, basename(path)), path)
    startOnce(path)
    assert.ok(holdsTheRecord(path))
  }
})

const TABLES =
  "CREATE TABLE known_table (value TEXT NOT NULL); INSERT INTO known_table VALUES ('preserve me'), ('twice'), ('twice'); " +
  "CREATE TABLE entries (a TEXT COLLATE NOCASE, b INTEGER, note TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID; " +
  "INSERT INTO entries VALUES ('x', 1, 'One'), ('x', 2, NULL); " +
  "CREATE TABLE \"odd \"\" name\" (id INTEGER PRIMARY KEY, \"odd \"\" column\" BLOB); INSERT INTO \"odd \"\" name\" VALUES (1, x'00ff'); " +
  "CREATE VIRTUAL TABLE words USING fts5(content); INSERT INTO words VALUES ('some words');"

for (const [vaultIs, change, stays] of [
  ["the one it was made from", "", false],
  ["that one with more records", "INSERT INTO known_table VALUES ('new'); INSERT INTO entries VALUES ('y', 1, 'new')", false],
  ["a new, empty one", null, true],
  ["one with a record less", "DELETE FROM entries WHERE b = 2", true],
  ["one with an older record", "UPDATE entries SET note = 'one' WHERE b = 1", true],
  ["one with one of two equal records", "DELETE FROM known_table WHERE rowid = 3", true],
  ["one with another odd value", "UPDATE \"odd \"\" name\" SET \"odd \"\" column\" = x'00fe'", true],
  ["one without a table", "DROP TABLE entries", true],
] as [string, string | null, boolean][]) {
  for (const encrypted of [true, false]) {
    test(`the copy ${stays ? "stays" : "goes"} when the ${encrypted ? "" : "older-format "}vault is ${vaultIs}`, t => {
      const { directory, path } = temporaryDatabase("pdpp-sqlite-other-vault-")
      t.after(() => rmSync(directory, REMOVE))
      const folder = join(directory, ".pdpp-sqlite-encryption-backup-v2-Ab12Cd")
      mkdirSync(folder)
      const copy = new Database(join(folder, basename(path)))
      copy.pragma("journal_mode = WAL")
      copy.exec(TABLES)
      copy.close()
      const vault = new SqliteDriver(path, { timeout: 1000 })
      if (encrypted) vault.key(Buffer.from(DATABASE_KEY))
      vault.exec(change === null ? "CREATE TABLE other (value TEXT)" : TABLES + change)
      vault.close()
      startOnce(path)
      startOnce(path)
      assert.equal(copyFolders(directory).length, stays ? 1 : 0)
      assert.equal(aGoodCopyExists(directory), true)
    })
  }
}

test("another vault that was put beside the -journal file of a stopped change is not lost", async t => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-put-beside-"))
  t.after(() => rmSync(root, REMOVE))
  const { after, journal } = await recordedChange(root)
  for (const size of ["small", "like the first one"]) {
    const directory = mkdtempSync(join(root, "vault-"))
    const path = join(directory, "pdpp.sqlite")
    if (size !== "small") writeFileSync(path, after)
    const other = new SqliteDriver(path, { timeout: 1000 })
    other.key(Buffer.from(DATABASE_KEY))
    other.exec("CREATE TABLE other (value TEXT); INSERT INTO other VALUES ('only here')")
    other.close()
    const content = readFileSync(path)
    writeFileSync(path + "-journal", journal)
    for (const start of [1, 2]) {
      let opened = true
      try {
        startOnce(path)
      } catch {
        opened = false
      }
      assert.ok(
        [directory, ...copyFolders(directory)].some(folder => readFileSync(join(folder, "pdpp.sqlite")).equals(content)),
        `${size}, start ${start}`
      )
      // A start that is refused leaves the files as they were.
      if (!opened) assert.deepEqual(readFileSync(path + "-journal"), journal, `${size}, start ${start}`)
      else if (size !== "small") assertWholeVault(path, `${size}, start ${start}`)
    }
  }
})

/** Lets another program hold files, as a virus scan on Windows can: `times` calls that `held` picks fail. */
function refuse(t: test.TestContext, name: "renameSync" | "rmSync", held: (from: string, to: string) => boolean, times = Infinity) {
  const original = fs[name] as (...args: unknown[]) => unknown
  const patched = fs as unknown as Record<string, unknown>
  const state = { refused: 0 }
  patched[name] = (...args: unknown[]) => {
    if (state.refused < times && held(String(args[0]), String(args[1]))) {
      state.refused += 1
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
    }
    return original(...args)
  }
  const free = () => {
    patched[name] = original
    syncBuiltinESMExports()
  }
  syncBuiltinESMExports()
  t.after(free)
  return Object.assign(state, { free })
}

const toFolder = (kind: string) => (_from: string, to: string) => basename(to).startsWith(`.pdpp-sqlite-encryption-${kind}-v2-`)

function createEncryptedVault(path: string): void {
  const vault = new SqliteDriver(path, { timeout: 1000 })
  vault.key(Buffer.from(DATABASE_KEY))
  vault.exec("CREATE TABLE other (value TEXT)")
  vault.close()
}

test("a good vault opens when a folder that differs from it cannot be renamed, and the folder stays", t => {
  const { folder, path } = cutChange(t)
  createEncryptedVault(path)
  const scan = refuse(t, "renameSync", toFolder("restore"))
  startOnce(path)
  startOnce(path)
  assert.equal(scan.refused, 2)
  assert.ok(holdsTheRecord(join(folder, basename(path))))
  scan.free()
  startOnce(path)
  startOnce(path)
  assert.ok(aGoodCopyExists(dirname(path)))
})

test("a folder that cannot be renamed after a stopped change was finished does not keep the vault closed or lose another vault", async t => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-refused-"))
  t.after(() => rmSync(root, REMOVE))
  const { after, before, journal } = await recordedChange(root)
  // Another vault like the first one, with a record of its own, and the vault of a real stop.
  const otherPath = join(root, "other.sqlite")
  writeFileSync(otherPath, after)
  const edited = new SqliteDriver(otherPath, { timeout: 1000 })
  edited.key(Buffer.from(DATABASE_KEY))
  edited.exec("UPDATE known_table SET value = 'only here!!'")
  edited.close()
  // The change can make the file shorter. The pages behind its new end are in no -journal file, so they must be here.
  const other = Buffer.concat([readFileSync(otherPath), before.subarray(after.length)])
  const half = Math.floor(after.length / 4096 / 2) * 4096
  for (const [about, content] of [
    ["another vault", other],
    ["the cut vault", Buffer.concat([after.subarray(0, half), before.subarray(half)])],
  ] as [string, Buffer][]) {
    const directory = mkdtempSync(join(root, "vault-"))
    const path = join(directory, "pdpp.sqlite")
    writeFileSync(path, content)
    writeFileSync(path + "-journal", journal)
    const scan = refuse(t, "renameSync", toFolder("restore"))
    startOnce(path)
    assert.equal(scan.refused, 1, about)
    scan.free()
    startOnce(path)
    startOnce(path)
    assertWholeVault(path, about)
    if (about === "another vault") {
      assert.ok(copyFolders(directory).some(folder => readFileSync(join(folder, "pdpp.sqlite")).equals(content)))
    }
  }
})

for (const [about, times] of [["for a moment", 2], ["for long", Infinity]] as [string, number][]) {
  test(`a vault change goes on when the folder of its copy cannot be renamed ${about}`, t => {
    const { directory, path } = temporaryDatabase("pdpp-sqlite-refused-copy-")
    t.after(() => rmSync(directory, REMOVE))
    createPlaintextWalFixture(path)
    const scan = refuse(t, "renameSync", toFolder("backup"), times)
    startOnce(path)
    assert.ok(scan.refused >= 2)
    assert.ok(holdsTheRecord(path))
    assert.ok(isEncrypted(path))
    assert.deepEqual(copyFolders(directory), [])
  })
}

test("a failed vault change is undone while another program holds the folder or the vault", t => {
  for (const held of ["the folder", "the vault file", "the copy that is put back"]) {
    const { directory, path } = temporaryDatabase("pdpp-sqlite-refused-undo-")
    t.after(() => rmSync(directory, REMOVE))
    createPlaintextWalFixture(path)
    const scan =
      held === "the folder"
        ? refuse(t, "renameSync", toFolder("restore"))
        : held === "the vault file"
          ? refuse(t, "rmSync", target => target === path, 2)
          : refuse(t, "renameSync", (_from, to) => to === path, 2)
    const fail = (step: string) => {
      if (step === "rekey") throw new Error("injected migration failure")
    }
    assert.throws(() => startOnce(path, { onEncryptionMigrationStep: fail }), /the plaintext database was restored/, held)
    assert.ok(scan.refused > 0, held)
    scan.free()
    assert.ok(holdsTheRecord(path), held)
    startOnce(path)
    assert.ok(holdsTheRecord(path), held)
    assert.deepEqual(copyFolders(directory), [], held)
  }
})

test("the message names the copy of a vault that is missing or does not open, also when its folder cannot be renamed", t => {
  for (const vault of ["missing", "damaged"]) {
    const { folder, path } = cutChange(t)
    if (vault === "damaged") writeFileSync(path, Buffer.alloc(8192, 7))
    const scan = refuse(t, "renameSync", toFolder("restore"))
    assert.throws(
      () => startOnce(path),
      (error: Error) => error.message.includes(folder) && /is missing|Could not open the encrypted/.test(error.message),
      vault
    )
    scan.free()
    assert.ok(holdsTheRecord(join(folder, basename(path))))
  }
})

test("a start deletes unfinished copies of its own vault, and none of another vault in the same folder", t => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-neighbours-")
  t.after(() => rmSync(directory, REMOVE))
  createEncryptedVault(path)
  const left = {
    empty: [],
    mixed: ["pdpp.sqlite", "other.sqlite"],
    other: ["other.sqlite", "other.sqlite-wal"],
    own: ["pdpp.sqlite", "pdpp.sqlite-wal", "pdpp.sqlite-alone"],
  }
  for (const [name, files] of Object.entries(left)) {
    const folder = join(directory, `.pdpp-sqlite-encryption-unused-v2-${name}`)
    mkdirSync(folder)
    for (const file of files) writeFileSync(join(folder, file), "a part of a copy")
  }
  // A folder that cannot be read does not keep the vault closed.
  const closed = join(directory, ".pdpp-sqlite-encryption-unused-v2-closed")
  mkdirSync(closed, { mode: 0 })
  startOnce(path)
  if (existsSync(closed)) {
    fs.chmodSync(closed, 0o700)
    fs.rmdirSync(closed)
  }
  assert.deepEqual(copyFolders(directory).map(folder => basename(folder).split("-").at(-1)).sort(), ["mixed", "other"])
  assert.equal(existsSync(join(directory, ".pdpp-sqlite-encryption-unused-v2-empty")), false)
})

/** A start in another process that stops at `step` of its change until `goOn` is called. */
async function pausedStart(t: test.TestContext, path: string, step: string) {
  const [paused, go] = [`${path}.test-paused`, `${path}.test-go`]
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { existsSync, writeFileSync } from "node:fs"
       import { SqliteDriver } from ${serverModule("sqlite-driver.ts")}
       import { openSqliteDatabase } from ${serverModule("sqlite-encryption.ts")}
       const [path, encryptionKey, step, paused, go] = process.argv.slice(1)
       openSqliteDatabase(SqliteDriver, path, 1000, { encryptionKey, onEncryptionMigrationStep(reached) {
         if (reached !== step) return
         writeFileSync(paused, "")
         while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
       } }).close()`,
      path,
      DATABASE_KEY,
      step,
      paused,
      go,
    ],
    { cwd: dirname(import.meta.dirname), stdio: ["ignore", "ignore", "pipe"] }
  )
  let errors = ""
  child.stderr.on("data", chunk => (errors += chunk))
  const ended = once(child, "close")
  t.after(async () => {
    child.kill("SIGKILL")
    await ended
  })
  while (!existsSync(paused)) {
    assert.equal(child.exitCode, null, errors)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return {
    async goOn() {
      writeFileSync(go, "")
      await ended
    },
    async kill() {
      child.kill("SIGKILL")
      await ended
    },
  }
}

for (const step of ["backup-created", "journal-mode-delete", "rekey", "known-table-read"]) {
  test(`a second start waits for a change that is at "${step}", and no record is lost`, async t => {
    const { directory, path } = temporaryDatabase("pdpp-sqlite-two-starts-")
    t.after(() => rmSync(directory, REMOVE))
    createPlaintextWalFixture(path)
    const first = await pausedStart(t, path, step)
    const saveOne = () => {
      const database = openSqliteDatabase(SqliteDriver as unknown as SqliteEncryptionDatabaseConstructor, path, 200, {
        encryptionKey: DATABASE_KEY,
      })
      database.exec("CREATE TABLE IF NOT EXISTS saved (value TEXT); INSERT INTO saved VALUES ('by the second start')")
      database.close()
    }
    let saved = 0
    try {
      saveOne()
      saved += 1
    } catch (error) {
      assert.match(String(error), /another start is changing it/)
    }
    await first.goOn()
    saveOne()
    saved += 1
    const database = new SqliteDriver(path, { timeout: 1000 })
    database.key(Buffer.from(DATABASE_KEY))
    assert.deepEqual(database.prepare("SELECT COUNT(*) AS count FROM saved").get(), { count: saved })
    database.close()
    assert.ok(holdsTheRecord(path))
    assert.deepEqual(copyFolders(directory), [])
  })

  test(`a start that was killed at "${step}" does not keep the next one out`, async t => {
    const { directory, path } = temporaryDatabase("pdpp-sqlite-killed-holder-")
    t.after(() => rmSync(directory, REMOVE))
    createPlaintextWalFixture(path)
    const first = await pausedStart(t, path, step)
    assert.throws(() => startOnce(path), /another start is changing it/)
    await first.kill()
    for (const start of [1, 2]) {
      startOnce(path)
      assert.ok(holdsTheRecord(path), `start ${start}`)
    }
    assert.deepEqual(copyFolders(directory), [])
    assert.deepEqual(readdirSync(directory).filter(name => name.includes("lock")), ["pdpp.sqlite.change-lock"])
  })
}

test("a failed vault change is undone when the vault file cannot be renamed for long, also after a stop at any point", t => {
  const root = mkdtempSync(join(tmpdir(), "pdpp-sqlite-copied-back-"))
  t.after(() => rmSync(root, REMOVE))
  const directory = join(root, "vault")
  mkdirSync(directory)
  const path = join(directory, "pdpp.sqlite")
  createPlaintextWalFixture(path)
  const fixture = new Database(path)
  // Larger than one part of the copy.
  fixture.exec("CREATE TABLE large (content BLOB); INSERT INTO large VALUES (randomblob(1500000))")
  fixture.close()
  const original = readFileSync(path)
  const fail = (step: string) => {
    if (step === "rekey") throw new Error("injected migration failure")
  }
  const scan = refuse(t, "renameSync", (_from, to) => to === path)
  let message = ""
  const stopped = statesAStopCanLeave(directory, () => {
    try {
      startOnce(path, { onEncryptionMigrationStep: fail })
    } catch (error) {
      message = String(error)
    }
  })
  assert.ok(scan.refused > 1)
  scan.free()
  assert.match(message, /the plaintext database was restored/)
  assert.ok(readFileSync(path).equals(original))
  startOnce(path)
  assert.ok(holdsTheRecord(path))

  const seen = { unfinished: 0, whole: 0 }
  for (const state of stopped) {
    const vault = join(state, "pdpp.sqlite")
    const about = `${readdirSync(state, { recursive: true }).join(", ")}: ${existsSync(vault) ? fs.statSync(vault).size : "no"} bytes`
    const unfinished = existsSync(vault) && !holdsTheRecord(vault)
    const left = existsSync(vault) ? readFileSync(vault) : null
    for (const encryptionKey of [DATABASE_KEY, "", DATABASE_KEY]) {
      let refusal = ""
      try {
        startOnce(vault, { encryptionKey })
      } catch (error) {
        refusal = String(error)
      }
      if (refusal === "") {
        assert.ok(holdsTheRecord(vault), `opened without the record: ${about}`)
        seen.whole += 1
        break
      }
      const named = copyFolders(state).filter(folder => refusal.includes(folder))
      assert.ok(named.some(folder => holdsTheRecord(join(folder, "pdpp.sqlite"))), `${refusal}: ${about}`)
      assert.ok(left === null ? !existsSync(vault) : readFileSync(vault).equals(left), `changed: ${about}`)
      if (unfinished) seen.unfinished += 1
    }
    if (!existsSync(vault) || unfinished) {
      // What the message asks for.
      const [folder = ""] = copyFolders(state)
      for (const name of readdirSync(folder)) fs.copyFileSync(join(folder, name), join(state, name))
      startOnce(vault)
      assert.ok(holdsTheRecord(vault), `after the copy was put back by hand: ${about}`)
    }
  }
  assert.ok(seen.unfinished >= 9 && seen.whole > 0, JSON.stringify(seen))
})

test("a vault whose lock is refused gets a message that is also true on a disk that cannot lock files", t => {
  const { directory, path } = temporaryDatabase("pdpp-sqlite-no-locks-")
  t.after(() => rmSync(directory, REMOVE))
  createPlaintextWalFixture(path)
  const before = readFileSync(path)
  // SQLite gives this code when another process has the lock, and also when the system has no locks for the disk.
  class WithoutLocks {
    close() {}
    exec() {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    }
  }
  assert.throws(
    () =>
      openSqliteDatabase(WithoutLocks as unknown as SqliteEncryptionDatabaseConstructor, path, 0, {
        encryptionKey: DATABASE_KEY,
      }),
    (error: Error) =>
      error.message.includes(path) &&
      /either another start is changing it/.test(error.message) &&
      /or its disk does not support file locks/.test(error.message)
  )
  assert.ok(readFileSync(path).equals(before))
  assert.deepEqual(copyFolders(directory), [])
})
