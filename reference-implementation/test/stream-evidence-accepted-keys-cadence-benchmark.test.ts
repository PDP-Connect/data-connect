// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The accepted-keys store commits once per flush. Rollback journaling or
 * synchronous=FULL makes each commit wait for disk. Check the effective
 * production settings on a file, where WAL is available, and verify that
 * separate commits make each batch visible to another connection.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const RUNTIME_INDEX_PATH = join(HERE, "..", "runtime", "index.ts");

const UNESCAPED_DOUBLE_QUOTE_PATTERN = /(?<!\\)"/;
const INTEGER_FALLBACK_LITERAL_PATTERN = /^\s*\|\|\s*(\d+)/;

/**
 * Extract the double-quoted string literal that starts at `needle`'s own
 * opening quote. `needle` is expected to end exactly at (and include) the
 * opening `"` of the literal, e.g. `db.exec("PRAGMA journal_mode`.
 */
function extractSqlLiteral(source: string, needle: string): string {
  const idx = source.indexOf(needle);
  assert.ok(idx >= 0, `expected to find call site containing ${JSON.stringify(needle)} in runtime/index.ts`);
  const literalStart = idx + needle.lastIndexOf('"');
  const closingQuoteOffset = source.slice(literalStart + 1).search(UNESCAPED_DOUBLE_QUOTE_PATTERN);
  assert.ok(
    closingQuoteOffset >= 0,
    `expected a closing quote for the string literal starting at ${JSON.stringify(needle)}`
  );
  const literal = source.slice(literalStart + 1, literalStart + 1 + closingQuoteOffset);
  return literal.replace(/\\"/g, '"');
}

/** Read the runtime batch-size fallback without duplicating its value. */
function extractIntegerLiteralAfter(source: string, needle: string): number {
  const idx = source.indexOf(needle);
  assert.ok(idx >= 0, `expected to find call site containing ${JSON.stringify(needle)} in runtime/index.ts`);
  const after = source.slice(idx + needle.length);
  const match = after.match(INTEGER_FALLBACK_LITERAL_PATTERN);
  assert.ok(match, `expected an integer fallback literal (\`|| <int>\`) immediately after ${JSON.stringify(needle)}`);
  return Number((match as RegExpMatchArray)[1]);
}

/** Reuse the store’s SQL so the test catches changes to its SQLite settings. */
function readProductionAcceptedKeysSql(): {
  createTable: string;
  defaultBatchSize: number;
  insert: string;
  journalMode: string;
  synchronous: string;
} {
  const source = readFileSync(RUNTIME_INDEX_PATH, "utf8");
  return {
    createTable: extractSqlLiteral(source, 'db.exec("CREATE TABLE accepted_keys'),
    defaultBatchSize: extractIntegerLiteralAfter(source, "Number(process.env.PDPP_RUNTIME_BATCH_SIZE)"),
    insert: extractSqlLiteral(source, 'db.prepare("INSERT OR IGNORE INTO accepted_keys'),
    journalMode: extractSqlLiteral(source, 'db.exec("PRAGMA journal_mode'),
    synchronous: extractSqlLiteral(source, 'db.exec("PRAGMA synchronous'),
  };
}

test("accepted-keys flushes commit in WAL mode with synchronous NORMAL", () => {
  const sql = readProductionAcceptedKeysSql();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-accepted-keys-cadence-"));
  const path = join(dir, "accepted-keys.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(sql.journalMode);
    db.exec(sql.synchronous);
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA synchronous").get()?.synchronous, 1);

    db.exec(sql.createTable);
    const insert = db.prepare(sql.insert);
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      const count = reader.prepare("SELECT COUNT(*) AS count FROM accepted_keys WHERE stream = ?");
      for (let flush = 0; flush < 2; flush += 1) {
        db.exec("BEGIN IMMEDIATE");
        for (let row = 0; row < sql.defaultBatchSize; row += 1) {
          insert.run("message_bodies", `key-${flush}-${row}`);
        }
        assert.equal(count.get("message_bodies")?.count, flush * sql.defaultBatchSize);
        db.exec("COMMIT");
        assert.equal(count.get("message_bodies")?.count, (flush + 1) * sql.defaultBatchSize);
      }
    } finally {
      reader.close();
    }
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
