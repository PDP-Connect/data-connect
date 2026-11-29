// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The owner-facing reading of search: ok, catching up, behind, broken.
 * A rebuild that is moving is not a warning; sources that are stuck are named;
 * a broken setup keeps its cause.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  BACKFILL_PROGRESS_FRESH_MS,
  classifySearchIndexHealth,
  type SearchIndexHealthFacts,
} from "../server/search-index-health.ts";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const healthy: SearchIndexHealthFacts = {
  backendConfigured: true,
  backfillActive: false,
  blockedConnectorIds: [],
  now: NOW,
  profileMismatch: false,
  progressUpdatedAt: null,
};
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

test("nothing pending and nothing blocked is ok", () => {
  assert.deepEqual(classifySearchIndexHealth(healthy), { kind: "ok" });
});

test("a rebuild running in this process is catching up", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillActive: true, progressUpdatedAt: minutesAgo(60) }), {
    kind: "catching_up",
  });
});

test("progress written a moment ago is catching up even with no job in this process", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: minutesAgo(2) }), { kind: "catching_up" });
});

test("progress that stopped moving is behind, with no sources to name", () => {
  const stopped = new Date(NOW.getTime() - BACKFILL_PROGRESS_FRESH_MS - 1000).toISOString();
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: stopped }), { connector_ids: [], kind: "behind" });
});

test("SQLite's zone-less progress timestamp is read as UTC", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: "2026-11-29 11:58:00" }), { kind: "catching_up" });
});

test("blocked sources are behind and named", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, blockedConnectorIds: ["slack", "codex"] }), {
    connector_ids: ["slack", "codex"],
    kind: "behind",
  });
});

test("a model mismatch is broken with its cause, not catching up", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillActive: false, profileMismatch: true, progressUpdatedAt: minutesAgo(1) }), {
    cause: "profile_mismatch",
    kind: "broken",
  });
});

test("no embedding backend is broken with its cause", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backendConfigured: false }), { cause: "no_backend", kind: "broken" });
});
