// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  declaredEventTimeField,
  lookupSearchTimestampMetadata,
  pickSearchDisplayTimestamp,
  recordEventTime,
  searchTimestampMetadataKey,
} from "./search-record-timestamps.ts";

test("pickSearchDisplayTimestamp prefers manifest-declared record time over emitted time", () => {
  const display = pickSearchDisplayTimestamp({
    data: { date: "2026-05-14", emitted_at: "ignored" },
    emittedAt: "2026-05-22T18:00:00Z",
    metadata: { consent_time_field: "date", cursor_field: "date" },
  });
  assert.deepEqual(display, {
    emittedAt: "2026-05-22T18:00:00Z",
    field: "date",
    isSemantic: true,
    label: "date",
    value: "2026-05-14",
  });
});

test("pickSearchDisplayTimestamp falls back to emitted time when record time is absent", () => {
  assert.deepEqual(
    pickSearchDisplayTimestamp({
      data: { title: "no timestamp here" },
      emittedAt: "2026-05-22T18:00:00Z",
      metadata: { consent_time_field: "created_at", cursor_field: "updated_at" },
    }),
    {
      emittedAt: "2026-05-22T18:00:00Z",
      field: null,
      isSemantic: false,
      label: "emitted",
      value: "2026-05-22T18:00:00Z",
    }
  );
});

test("pickSearchDisplayTimestamp is non-semantic when the stream declares no time field at all (Gmail labels case)", () => {
  // Gmail's `labels` stream has no consent_time_field/cursor_field declared (the
  // IMAP LIST response carries no label creation/modification timestamp) — the
  // manifest correctly omits both, so `metadata` itself is null here, not just
  // missing the fields on `data`. Regression guard for the bug where a stale
  // label re-collected moments ago rendered as if "6 minutes ago" were its own
  // age, when it is really just-now ingestion time.
  assert.deepEqual(
    pickSearchDisplayTimestamp({
      data: { canonical_name: "uniwrap", name: "Uniwrap" },
      emittedAt: "2026-07-13T12:00:00Z",
      metadata: null,
    }),
    {
      emittedAt: "2026-07-13T12:00:00Z",
      field: null,
      isSemantic: false,
      label: "emitted",
      value: "2026-07-13T12:00:00Z",
    }
  );
});

test("lookupSearchTimestampMetadata returns null when connector id is not in the map", () => {
  const metadata = new Map([
    [searchTimestampMetadataKey("codex", "messages"), { consent_time_field: "timestamp", cursor_field: "timestamp" }],
  ]);
  assert.equal(lookupSearchTimestampMetadata(metadata, "gmail", "messages"), null);
});

test("lookupSearchTimestampMetadata looks up by canonical connector key", () => {
  const metadata = new Map([
    [searchTimestampMetadataKey("codex", "messages"), { consent_time_field: "timestamp", cursor_field: "timestamp" }],
  ]);
  assert.deepEqual(lookupSearchTimestampMetadata(metadata, "codex", "messages"), {
    consent_time_field: "timestamp",
    cursor_field: "timestamp",
  });
});

test("pickSearchDisplayTimestamp keeps the canonical field name apart from the humanized label", () => {
  const display = pickSearchDisplayTimestamp({
    data: { diagnosed_at: "2026-05-14" },
    emittedAt: "2026-05-22T18:00:00Z",
    metadata: { consent_time_field: "diagnosed_at", cursor_field: null },
  });
  assert.equal(display.field, "diagnosed_at");
  assert.equal(display.label, "diagnosed at");
});

test("a written event clock takes precedence over the calendar-only grouping date", () => {
  const eventAt = "2026-11-25 00:30:00";
  assert.equal(recordEventTime("2026-11-25", { starts_at: eventAt }, { starts_at: "event-time" }), eventAt);
});

test("a date that stands for no date never dates a record", () => {
  for (const at of ["1970-01-01", "1970-01-01T00:00:00Z", "0001-01-01", "0000-00-00", 1, 0]) {
    assert.equal(pickSearchDisplayTimestamp({ data: { at }, metadata: { event_time_field: "at" } }).isSemantic, false, String(at));
  }
});

test("event declaration prefers an explicit role, and never guesses from a format or a name", () => {
  const dates = { first: { format: "date" }, second: { format: "date-time" } };
  assert.equal(declaredEventTimeField(dates), null);
  assert.equal(declaredEventTimeField({ ...dates, clock: { x_pdpp_role: "event-time" } }), "clock");
  assert.equal(declaredEventTimeField({ z: { x_pdpp_role: "event-time" }, a: { x_pdpp_role: "event-time" } }), "a");
  assert.equal(declaredEventTimeField({ birthday: { type: "string", format: "date" } }), null);
  assert.equal(declaredEventTimeField({ event_date: { type: "string" } }), null);
  const data = { chosen: "2026-05-14", cursor: "2026-05-22" };
  assert.equal(pickSearchDisplayTimestamp({ data, metadata: { event_time_field: "chosen", cursor_field: "cursor" } }).field, "chosen");
  assert.equal(pickSearchDisplayTimestamp({ data, metadata: { consent_time_field: "cursor", event_time_field: "chosen" } }).field, "chosen");
  assert.equal(pickSearchDisplayTimestamp({ data: { cursor: "2026-05-22" }, metadata: { consent_time_field: "cursor", event_time_field: "chosen" } }).isSemantic, false);
});
