// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceRecordCount, sourceRecordCountLabel, sourceStaleRecordCountLabel, sourceStreamRecordCount } from "./source-record-count.ts";

test("positive held evidence defeats a conflicting empty summary without replacing positive canonical counts", () => {
  const stream = { stream: "messages", record_count: 0, retained_record_count: 42, count_state: "known_zero" as const, last_updated: null };
  assert.equal(sourceStreamRecordCount(stream), 42);
  assert.deepEqual(sourceRecordCount({ total_records: 0, total_records_state: "known_zero", stream_records: [stream] }), { count: 42, state: "known", conflicting: true });
  assert.equal(sourceStreamRecordCount({ ...stream, record_count: 3, count_state: "known" }), 3);
  assert.equal(sourceStreamRecordCount({ ...stream, retained_record_count: 0 }), 0);
});

test("an unavailable stream leaves amounts intact but removes an exact total", () => {
  const held = { stream: "messages", record_count: 0, retained_record_count: 42, count_state: "known_zero" as const, last_updated: null };
  const missing = { stream: "threads", record_count: null, last_updated: null };
  const mixed = { total_records: 0, total_records_state: "known_zero" as const, stream_records: [held, missing] };
  assert.deepEqual(sourceRecordCount(mixed), { count: null, countHint: 42, state: "unknown", conflicting: true });
  assert.equal(sourceRecordCountLabel(mixed), undefined);
  const api = { total_records: 100, total_records_state: "known" as const, stream_records: [missing] };
  assert.deepEqual(sourceRecordCount(api), { count: null, countHint: 100, state: "unknown", conflicting: false });
  assert.deepEqual(sourceRecordCount({ ...mixed, total_records_state: "stale" }), { count: null, countHint: 42, state: "stale", conflicting: true });
  assert.deepEqual(sourceRecordCount({ ...mixed, stream_records: [{ ...held, retained_record_count: 0 }] }), { count: 0, state: "known_zero", conflicting: false });
  assert.deepEqual(sourceRecordCount({ total_records: 100 }), { count: 100, state: "known", conflicting: false });
});

test("a count waiting for its recount keeps its last number, zero included, in the shared words", () => {
  assert.equal(sourceStaleRecordCountLabel({ total_records: 12, total_records_state: "stale" }), "12 records (being recounted)");
  assert.equal(sourceStaleRecordCountLabel({ total_records: 1, total_records_state: "stale" }), "1 record (being recounted)");
  assert.equal(sourceStaleRecordCountLabel({ total_records: 0, total_records_state: "stale" }), "0 records (being recounted)");
  assert.equal(sourceStaleRecordCountLabel({ total_records: 12, total_records_state: "known" }), undefined);
  assert.equal(sourceStaleRecordCountLabel({ total_records: 12, total_records_state: "unobserved" }), undefined);
});
