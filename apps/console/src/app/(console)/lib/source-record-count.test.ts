// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { recountNote, sourceRecordCount, sourceRecordCountLabel, sourceStreamRecordCount } from "./source-record-count.ts";
import { streamCountLabel } from "./stream-evidence-state.ts";

test("positive held evidence defeats a conflicting empty summary without replacing positive canonical counts", () => {
  const stream = { stream: "messages", record_count: 0, retained_record_count: 42, count_state: "known_zero" as const, last_updated: null };
  assert.equal(sourceStreamRecordCount(stream), 42);
  assert.deepEqual(sourceRecordCount({ total_records: 0, total_records_state: "known_zero", stream_records: [stream] }), { count: 42, state: "known", conflicting: true });
  assert.equal(sourceStreamRecordCount({ ...stream, record_count: 3, count_state: "known" }), 3);
  assert.equal(sourceStreamRecordCount({ ...stream, retained_record_count: 0 }), 0);
});

const counted = (overrides: Record<string, unknown> = {}) => ({
  recount_pending_since: null as string | null,
  stream_records: [{ stream: "messages", record_count: 289_604, retained_record_count: 289_604, count_state: "known" as const, last_updated: null }],
  total_records: 289_604,
  total_records_state: "known" as const,
  ...overrides,
});

test("while a recount is pending the source page keeps the last count and adds one line under it", () => {
  const source = counted({ recount_pending_since: "2026-12-03T10:00:00.000Z" });
  assert.equal(sourceRecordCount(source).count, 289_604, "the last number stays");
  assert.equal(sourceRecordCountLabel(source), "289,604 records");
  assert.equal(recountNote(source), "Counting records again after the update.");
});

test("the line follows the server's mark: gone when the recount finished, and the number changes if it changed", () => {
  const pending = counted({ recount_pending_since: "2026-12-03T10:00:00.000Z" });
  const finished = counted({ total_records: 289_700, stream_records: [{ ...pending.stream_records[0], record_count: 289_700, retained_record_count: 289_700 }] });
  assert.equal(recountNote(finished), undefined);
  assert.equal(sourceRecordCountLabel(finished), "289,700 records");
  assert.equal(recountNote(counted({ recount_pending_since: undefined })), undefined, "an older server sends no mark and gets no line");
});

test("a source with no count, or whose count read failed, gets no line and keeps its unavailable words", () => {
  const never = counted({ recount_pending_since: "2026-12-03T10:00:00.000Z", stream_records: [{ stream: "messages", record_count: null, count_state: "unobserved" as const, last_updated: null }], total_records: 0, total_records_state: "unobserved" as const });
  assert.equal(recountNote(never), undefined);
  assert.equal(sourceRecordCountLabel(never), undefined);
  const failed = counted({ recount_pending_since: "2026-12-03T10:00:00.000Z", total_records_state: "stale" as const, stream_records: [{ stream: "messages", record_count: 289_604, count_state: "stale" as const, last_updated: null }] });
  assert.equal(recountNote(failed), undefined);
  assert.equal(streamCountLabel({ count_state: "stale", record_count: 289_604 }).text, "count unavailable");
  assert.equal(streamCountLabel({ count_state: "unobserved", record_count: null }).text, "count not yet observed");
});

test("only the source page shows the line; lists, Home and the assistant read the number alone", () => {
  const consoleRoot = join(import.meta.dirname, "..", "..", "..");
  const holders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.") && readFileSync(path, "utf8").includes("recountNote")) {
        holders.push(relative(consoleRoot, path));
      }
    }
  };
  walk(consoleRoot);
  assert.deepEqual(holders.sort(), [
    join("app", "(console)", "lib", "source-record-count.ts"),
    join("app", "(console)", "sources", "[connector]", "source-page.tsx"),
  ]);
});
