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
  shortenFailureReason,
  type SearchIndexHealthFacts,
} from "../server/search-index-health.ts";
import type { SearchIndexBacklogRow } from "../server/stores/search-index-dirty-store.ts";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const healthy: SearchIndexHealthFacts = {
  backendConfigured: true,
  backfillUpdatedAt: null,
  backlog: [],
  now: NOW,
  profileMismatch: null,
  progressUpdatedAt: null,
};
const row = (connectorId: string, over: Partial<SearchIndexBacklogRow> = {}): SearchIndexBacklogRow => ({
  connectorId,
  dirtyGroups: 1,
  failedGroups: 0,
  lastError: null,
  parkedGroups: 0,
  ...over,
});
const failing = (connectorId: string, lastError: string | null = null) => row(connectorId, { failedGroups: 1, lastError });
const stoppedRebuild = { connector_ids: [], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 0 };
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
    stoppedRebuild
  );
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(180) }), stoppedRebuild);
});

test("a stalled rebuild in this process is behind even when an interrupted rebuild's progress row is fresh", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(180), progressUpdatedAt: minutesAgo(1) }),
    stoppedRebuild
  );
});

test("one source moving and another blocked is behind, naming the blocked source", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: minutesAgo(1), backlog: [failing("slack")] }),
    { connector_ids: ["slack"], failed_groups: 1, kind: "behind", last_reason: null, parked_groups: 0 }
  );
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backlog: [failing("slack")], progressUpdatedAt: minutesAgo(1) }),
    { connector_ids: ["slack"], failed_groups: 1, kind: "behind", last_reason: null, parked_groups: 0 }
  );
});

test("a timestamp from the future never counts as movement", () => {
  const future = new Date(NOW.getTime() + 3 * 60 * 60_000).toISOString();
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: future }), stoppedRebuild);
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backfillUpdatedAt: future }), stoppedRebuild);
});

test("progress written a moment ago is catching up even with no job in this process", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: minutesAgo(2) }), { kind: "catching_up" });
});

test("progress that stopped moving is behind, with no sources to name", () => {
  const stopped = new Date(NOW.getTime() - BACKFILL_PROGRESS_FRESH_MS - 1000).toISOString();
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: stopped }), stoppedRebuild);
});

test("SQLite's zone-less progress timestamp is read as UTC", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, progressUpdatedAt: "2026-11-29 11:58:00" }), { kind: "catching_up" });
});

test("blocked sources are behind, named and counted", () => {
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backlog: [failing("slack", "boom"), failing("codex", "later")] }),
    { connector_ids: ["slack", "codex"], failed_groups: 2, kind: "behind", last_reason: "boom", parked_groups: 0 }
  );
});

// What the owner is told for each state of the dirty scopes.
test("truth table: waiting only is catching up, failed is counted with a reason, parked says parked", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack", { dirtyGroups: 4 })] }), { kind: "catching_up" });
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack"), failing("codex", "embedding service returned 503")] }), {
    connector_ids: ["codex"],
    failed_groups: 1,
    kind: "behind",
    last_reason: "embedding service returned 503",
    parked_groups: 0,
  });
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack", { parkedGroups: 2, dirtyGroups: 2 })] }), {
    connector_ids: ["slack"],
    failed_groups: 0,
    kind: "behind",
    last_reason: null,
    parked_groups: 2,
  });
  assert.deepEqual(classifySearchIndexHealth(healthy), { kind: "ok" });
});

test("a failure reason is shortened and never shows a stack, a path or a URL", () => {
  assert.equal(shortenFailureReason(null), null);
  assert.equal(shortenFailureReason("   \n  "), null);
  assert.equal(
    shortenFailureReason("embedding failed for /home/me/.data/index.db: 503 from https://emb.example/v1?key=abc\n    at run (/srv/app/x.js:1:2)"),
    "embedding failed for a file 503 from a URL"
  );
  assert.equal(shortenFailureReason("    at only (/srv/app/x.js:1:2)"), null);
  assert.equal(shortenFailureReason("got 503/timeout"), "got 503/timeout");
  const long = shortenFailureReason("x".repeat(500)) ?? "";
  assert.equal(long.length, 120);
  assert.ok(long.endsWith("…"));
});

test("a model mismatch is broken with its cause, not catching up", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, profileMismatch: "built with a, now using b", progressUpdatedAt: minutesAgo(1) }), {
    cause: "profile_mismatch",
    detail: "built with a, now using b",
    kind: "broken",
  });
});

test("no embedding backend is broken with its cause", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backendConfigured: false }), { cause: "no_backend", kind: "broken" });
});
