// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { deriveSourceReadingStop, normalizeSourceReadingDiagnostics } from "../runtime/source-reading-health.ts";

const now = "2026-11-24T12:00:00.000Z";
const threeDaysAgo = "2026-11-21T12:00:00.000Z";
const twoHoursAgo = "2026-11-24T10:00:00.000Z";
const heartbeat = { lastHeartbeatAt: "2026-11-24T11:55:00.000Z", lastHeartbeatStatus: "blocked", lastIngestAt: threeDaysAgo };

test("a recent blocked check-in with stale reading is not idle collection", () => {
  const reading = { state: "skipped", state_since: threeDaysAgo, last_complete_read_at: threeDaysAgo, last_progress_at: null };
  assert.deepEqual(deriveSourceReadingStop({ ...heartbeat, reading }, now), { since: threeDaysAgo, reason: "skipped" });
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading: { ...reading, last_complete_read_at: twoHoursAgo } }, now), null);
});

test("a computer that was off for days gets a day from its first unfinished read", () => {
  const reading = { state: "incomplete", state_since: twoHoursAgo, last_complete_read_at: threeDaysAgo, last_progress_at: null };
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading }, now), null);
  const dayLater = { ...heartbeat, lastHeartbeatAt: "2026-11-25T11:55:00.000Z", reading };
  assert.deepEqual(deriveSourceReadingStop(dayLater, "2026-11-25T12:00:00.000Z"), { since: threeDaysAgo, reason: "incomplete" });
});

test("records that still arrive while reading waits for uploads are new history", () => {
  const reading = { state: "skipped", state_since: threeDaysAgo, last_complete_read_at: threeDaysAgo, last_progress_at: null };
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading, lastIngestAt: twoHoursAgo }, now), null);
});

test("a first import that is cut off again and again counts as reading while its records arrive", () => {
  const reading = { state: "incomplete", state_since: threeDaysAgo, last_complete_read_at: null, last_progress_at: null };
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading, lastIngestAt: twoHoursAgo }, now), null);
  assert.deepEqual(deriveSourceReadingStop({ ...heartbeat, reading }, now), { since: threeDaysAgo, reason: "incomplete" });
  // After a complete read, records alone do not prove that a read reaches the new history.
  assert.deepEqual(
    deriveSourceReadingStop({ ...heartbeat, reading: { ...reading, last_complete_read_at: threeDaysAgo }, lastIngestAt: twoHoursAgo }, now),
    { since: threeDaysAgo, reason: "incomplete" }
  );
});

test("a complete empty read and a long first read that advances are not stopped", () => {
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading: { state: "complete", state_since: twoHoursAgo, last_complete_read_at: twoHoursAgo, last_progress_at: null } }, now), null);
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading: { state: "limited", state_since: threeDaysAgo, last_complete_read_at: null, last_progress_at: twoHoursAgo } }, now), null);
  assert.deepEqual(deriveSourceReadingStop({ ...heartbeat, reading: { state: "limited", state_since: threeDaysAgo, last_complete_read_at: null, last_progress_at: null } }, now), { since: threeDaysAgo, reason: "limited" });
});

test("an older collector must be blocked with stale known ingress; age alone is not enough", () => {
  assert.deepEqual(deriveSourceReadingStop({ ...heartbeat, reading: null }, now), { since: threeDaysAgo, reason: "blocked" });
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading: null, lastHeartbeatStatus: "healthy" }, now), null);
  assert.equal(deriveSourceReadingStop({ ...heartbeat, reading: null, lastIngestAt: twoHoursAgo }, now), null);
});

test("reading diagnostics admit only typed state and timestamps", () => {
  assert.deepEqual(normalizeSourceReadingDiagnostics({ state: "limited", state_since: threeDaysAgo, extra: "ignored", last_complete_read_at: "bad" }), { state: "limited", state_since: threeDaysAgo, last_complete_read_at: null, last_progress_at: null });
  assert.equal(normalizeSourceReadingDiagnostics({ state: "unknown", state_since: now }), null);
});
