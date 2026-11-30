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
  backfillUpdatedAt: null,
  blockedConnectorIds: [],
  now: NOW,
  profileMismatch: false,
  progressUpdatedAt: null,
};
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

test("nothing pending and nothing blocked is ok", () => {
  assert.deepEqual(classifySearchIndexHealth(healthy), { kind: "ok" });
});

test("a rebuild running in this process that moved a moment ago is catching up", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(1), progressUpdatedAt: minutesAgo(600) }),
    { kind: "catching_up" }
  );
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(1) }), { kind: "catching_up" });
});

test("a rebuild admitted in this process but not moving for hours is behind, not catching up forever", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(180), progressUpdatedAt: minutesAgo(180) }),
    { connector_ids: [], kind: "behind" }
  );
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(180) }), {
    connector_ids: [],
    kind: "behind",
  });
});

test("a stalled rebuild in this process is behind even when an interrupted rebuild's progress row is fresh", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(180), progressUpdatedAt: minutesAgo(1) }),
    { connector_ids: [], kind: "behind" }
  );
});

test("one source moving and another blocked is behind, naming the blocked source", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(1), blockedConnectorIds: ["slack"] }),
    { connector_ids: ["slack"], kind: "behind" }
  );
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, blockedConnectorIds: ["slack"], progressUpdatedAt: minutesAgo(1) }),
    { connector_ids: ["slack"], kind: "behind" }
  );
});

test("a timestamp from the future never counts as movement", () => {
  const future = new Date(NOW.getTime() + 3 * 60 * 60_000).toISOString();
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: future }), { connector_ids: [], kind: "behind" });
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: future }), { connector_ids: [], kind: "behind" });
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
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, profileMismatch: true, progressUpdatedAt: minutesAgo(1) }), {
    cause: "profile_mismatch",
    kind: "broken",
  });
});

test("no embedding backend is broken with its cause", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backendConfigured: false }), { cause: "no_backend", kind: "broken" });
});
