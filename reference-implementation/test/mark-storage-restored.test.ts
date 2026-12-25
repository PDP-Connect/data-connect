// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The restore command (`scripts/mark-storage-restored.ts --db`), run as its own process, as the guide tells people to. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { SqliteDriver } from "../server/sqlite-driver.ts";
import { DATABASE_ENCRYPTION_KEY_ENV } from "../server/sqlite-encryption.ts";

const RI_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(RI_ROOT, "scripts", "mark-storage-restored.ts");
const KEY = "a made-up database key";
const NOW = "2026-12-24T12:00:00.000Z";

function scratchFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "mark-storage-restored-"));
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  return folder;
}

function markRestored(path: string, encryptionKey = "") {
  const env = { ...process.env, [DATABASE_ENCRYPTION_KEY_ENV]: encryptionKey, PDPP_DATABASE_URL: "" };
  const { status, stderr, stdout } = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--db", path], {
    cwd: RI_ROOT,
    encoding: "utf8",
    env,
  });
  return { status, stderr, stdout };
}

function assertRefused(path: string, reason: RegExp, encryptionKey?: string): void {
  const result = markRestored(path, encryptionKey);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, "", "no success line");
  assert.match(result.stderr, reason);
  assert.ok(result.stderr.includes(path), "the message names the path");
}

/** Opens a DataConnect database at `path`, adds `sources` accounts, and hands it to `whileOpen` before it closes. */
function writeDatabase(path: string, sources: number, encryptionKey?: string, whileOpen?: () => void): void {
  initDb(path, encryptionKey ? { encryptionKey } : {});
  try {
    const db = getDb();
    db.prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('made-up', '{}', ?)").run(NOW);
    for (let i = 1; i <= sources; i += 1) {
      db.prepare(
        `INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at
         ) VALUES (?, 'owner_local', 'made-up', 'Made up', 'active', 'account', ?, '{}', ?, ?)`
      ).run(`cin_${i}`, `binding-${i}`, NOW, NOW);
    }
    whileOpen?.();
  } finally {
    closeDb();
  }
}

function epochs(path: string, encryptionKey?: string): number[] {
  initDb(path, encryptionKey ? { encryptionKey } : {});
  try {
    const rows = getDb().prepare("SELECT storage_epoch FROM connector_instances ORDER BY connector_instance_id").all();
    return (rows as { storage_epoch: number }[]).map((row) => row.storage_epoch);
  } finally {
    closeDb();
  }
}

test("a path without a file is refused, and neither the file nor its folder is made", (t) => {
  const folder = scratchFolder(t);
  assertRefused(join(folder, "missing.sqlite"), /There is no database file at/);
  assertRefused(join(folder, "wrong-volume", "pdpp.sqlite"), /There is no database file at/);
  assert.deepEqual(readdirSync(folder), []);
});

test("a file that is not a DataConnect database is refused and keeps its content", (t) => {
  const folder = scratchFolder(t);
  const text = join(folder, "notes.txt");
  writeFileSync(text, "These are notes, not a database.\n");
  const empty = join(folder, "empty.sqlite");
  writeFileSync(empty, "");
  const other = join(folder, "other.sqlite");
  const db = new SqliteDriver(other, { timeout: 1000 });
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE songs(title TEXT)");
  db.close();

  for (const [path, reason, key] of [
    [text, /not a DataConnect database, or it is encrypted and PDPP_DATABASE_ENCRYPTION_KEY is not set/],
    [text, /Could not read a DataConnect database at .* check PDPP_DATABASE_ENCRYPTION_KEY/, KEY],
    [empty, /is not a DataConnect database/],
    [other, /is not a DataConnect database/],
    [other, /is not a DataConnect database/, KEY],
  ] as const) {
    const before = readFileSync(path);
    assertRefused(path, reason, key);
    assert.deepEqual(readFileSync(path), before, `${basename(path)} is unchanged`);
  }
});

test("a database without accounts or computers succeeds and says that there was none to mark", (t) => {
  const path = join(scratchFolder(t), "pdpp.sqlite");
  writeDatabase(path, 0);
  const result = markRestored(path);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^storage epoch advanced for 0 connection\(s\)\nThis database has no accounts or computers yet/);
});

test("each account in the database is marked", (t) => {
  const path = join(scratchFolder(t), "pdpp.sqlite");
  writeDatabase(path, 2);
  const result = markRestored(path);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "storage epoch advanced for 2 connection(s)\n");
  assert.deepEqual(epochs(path), [2, 2]);
});

test("a backup copied with its -wal file is accepted, plain and encrypted", (t) => {
  for (const key of [undefined, KEY]) {
    const folder = scratchFolder(t);
    const restored = join(folder, "restored", "pdpp.sqlite");
    mkdirSync(dirname(restored));
    const live = join(folder, "live.sqlite");
    // Copied while open, so the newest rows are only in the -wal file; the backup has no -shm file.
    writeDatabase(live, 2, key, () => {
      copyFileSync(live, restored);
      copyFileSync(`${live}-wal`, `${restored}-wal`);
    });
    assert.ok(existsSync(`${restored}-wal`));
    if (key) {
      assertRefused(restored, /it is encrypted and PDPP_DATABASE_ENCRYPTION_KEY is not set/);
      assertRefused(restored, /check PDPP_DATABASE_ENCRYPTION_KEY/, "another key");
    }
    const result = markRestored(restored, key);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "storage epoch advanced for 2 connection(s)\n");
    assert.deepEqual(epochs(restored, key), [2, 2]);
  }
});
