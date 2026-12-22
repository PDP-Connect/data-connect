// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
// biome-ignore lint/correctness/noUnresolvedImports: Biome's Node module registry does not yet recognize node:sqlite; Node and tsc resolve the built-in module.
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { backupQueue, QUEUE_BACKUPS_KEPT } from "../src/queue-backup.ts";
import { LocalDeviceOutbox } from "../src/runner.ts";

function tempQueue(t: TestContext): {
  directory: string;
  outbox: LocalDeviceOutbox;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "queue-backup-"));
  const path = join(directory, "claude_code-src.sqlite");
  const outbox = new LocalDeviceOutbox({ path });
  t.after(() => {
    outbox.close();
    rmSync(directory, { force: true, recursive: true });
  });
  return { directory, outbox, path };
}

const day = (n: number): Date => new Date(Date.UTC(2026, 0, n));
const backupsIn = (directory: string): string[] =>
  readdirSync(directory)
    .filter((name) => name.includes(".pre-"))
    .sort();

test("a queue backup is compressed, restores to a sound database, and leaves no plain copy", (t) => {
  const { directory, outbox, path } = tempQueue(t);
  const backupPath = backupQueue(outbox, path, "compact");

  assert.deepEqual(backupsIn(directory), [basename(backupPath)]);
  assert.ok(backupPath.endsWith(".bak.gz"));
  const restoredPath = join(directory, "restored.sqlite");
  writeFileSync(restoredPath, gunzipSync(readFileSync(backupPath)));
  const restored = new DatabaseSync(restoredPath);
  try {
    assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally {
    restored.close();
  }
});

test("a backup larger than one chunk restores byte for byte", (t) => {
  const { path } = tempQueue(t);
  const content = Buffer.alloc(16 * 1024 * 1024 + 12_345, "queue row ");
  const backupPath = backupQueue({ backupTo: (to) => writeFileSync(to, content) }, path, "compact");
  assert.ok(gunzipSync(readFileSync(backupPath)).equals(content));
});

test("only the newest backups of this queue stay, whichever command made them", (t) => {
  const { directory, outbox, path } = tempQueue(t);
  const unrelated = [
    "claude_code-src.sqlite.pre-retry-dead-letters-2025-01-01T00-00-00-000Z.bak.zst",
    "claude_code-src.sqlite.pre-my-own-copy.bak",
    "codex-src.sqlite.pre-compact-2025-01-01T00-00-00-000Z.bak",
  ];
  for (const name of unrelated) {
    writeFileSync(join(directory, name), "keep");
  }
  // A plain copy made by an earlier version, and the remains of an interrupted compression.
  writeFileSync(`${path}.pre-compact-2025-01-01T00-00-00-000Z.bak`, "old");
  writeFileSync(`${path}.pre-compact-2025-01-01T00-00-00-000Z.bak.gz.partial`, "old");

  const labels = ["compact", "prune-sent", "retry-dead-letters", "compact", "prune-sent"] as const;
  const made = labels.map((label, index) => basename(backupQueue(outbox, path, label, { now: day(index + 1) })));

  assert.deepEqual(backupsIn(directory), [...unrelated, ...made.slice(-QUEUE_BACKUPS_KEPT)].sort());
  assert.ok(existsSync(path), "the queue itself stays");
});

test("a backup leaves the recent unfinished files of another running command alone", (t) => {
  const { directory, outbox, path } = tempQueue(t);
  const running = [
    "claude_code-src.sqlite.pre-compact-2026-01-01T00-00-00-000Z.bak",
    "claude_code-src.sqlite.pre-compact-2026-01-01T00-00-00-000Z.bak.gz.partial",
    "claude_code-src.sqlite.pre-prune-sent-2026-01-01T00-30-00-000Z.bak.partial",
  ];
  for (const name of running) {
    writeFileSync(join(directory, name), "in use");
  }
  for (const hour of [1, 2, 3, 4]) {
    backupQueue(outbox, path, "compact", { now: new Date(Date.UTC(2026, 0, 1, hour)) });
  }
  const left = backupsIn(directory);
  assert.deepEqual(
    running.filter((name) => left.includes(name)),
    running
  );
  assert.equal(left.filter((name) => name.endsWith(".gz")).length, QUEUE_BACKUPS_KEPT);
});

test("an old unfinished file is removed and does not take the place of a complete backup", (t) => {
  const { directory, outbox, path } = tempQueue(t);
  const made = [1, 2].map((n) => basename(backupQueue(outbox, path, "compact", { now: day(n) })));
  writeFileSync(`${path}.pre-compact-2026-01-03T00-00-00-000Z.bak.partial`, "cut short");
  made.push(basename(backupQueue(outbox, path, "compact", { now: day(10) })));
  assert.deepEqual(backupsIn(directory), made);
});

test("the backup just made stays even when the clock went backwards", (t) => {
  const { outbox, path } = tempQueue(t);
  for (const n of [10, 11, 12]) {
    backupQueue(outbox, path, "compact", { now: day(n) });
  }
  assert.ok(existsSync(backupQueue(outbox, path, "compact", { now: day(1) })));
});

for (const [name, gzip] of [
  [
    "fails",
    () => {
      throw new Error("no space left on device");
    },
  ],
  ["writes damaged data", () => Buffer.from("not gzip")],
  ["writes a valid file with the wrong content", () => gzipSync("something else")],
] as const) {
  test(`when compression ${name}, the plain copy stays and no older backup is removed`, (t) => {
    const { directory, outbox, path } = tempQueue(t);
    const older = [1, 2, 3].map((n) => basename(backupQueue(outbox, path, "compact", { now: day(n) })));
    const plain = backupQueue(outbox, path, "compact", { gzip, now: day(4) });
    assert.ok(plain.endsWith(".bak"));
    assert.deepEqual(backupsIn(directory), [...older, basename(plain)].sort());
  });
}
