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
  SEARCH_FAILURE_REASONS,
  categorizeFailure,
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
  lastErrorAt: null,
  parkedGroups: 0,
  ...over,
});
const failing = (connectorId: string, lastError: string | null = null, lastErrorAt: string | null = lastError === null ? null : minutesAgo(10)) =>
  row(connectorId, { failedGroups: 1, lastError, lastErrorAt });
const stoppedRebuild = { connector_ids: [], failed_groups: 0, kind: "behind", last_reason: null, parked_groups: 0, source_failures: [] };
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
    { connector_ids: ["slack"], failed_groups: 1, kind: "behind", last_reason: null, parked_groups: 0, source_failures: [{ connector_id: "slack", last_reason: null, parked: false }] }
  );
  assert.deepEqual(
    classifySearchIndexHealth({ ...healthy, backlog: [failing("slack")], progressUpdatedAt: minutesAgo(1) }),
    { connector_ids: ["slack"], failed_groups: 1, kind: "behind", last_reason: null, parked_groups: 0, source_failures: [{ connector_id: "slack", last_reason: null, parked: false }] }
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
    { connector_ids: ["slack", "codex"], failed_groups: 2, kind: "behind", last_reason: { at: minutesAgo(10), category: "unexpected" }, parked_groups: 0, source_failures: [
      { connector_id: "slack", last_reason: { at: minutesAgo(10), category: "unexpected" }, parked: false },
      { connector_id: "codex", last_reason: { at: minutesAgo(10), category: "unexpected" }, parked: false },
    ] }
  );
});

// What the owner is told for each state of the dirty scopes.
test("truth table: waiting only is catching up, failed is counted with a reason, parked says parked", () => {
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack", { dirtyGroups: 4 })] }), { kind: "catching_up" });
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack"), failing("codex", "embedding service returned 503")] }), {
    connector_ids: ["codex"],
    failed_groups: 1,
    kind: "behind",
    last_reason: { at: minutesAgo(10), category: "model_unavailable" },
    parked_groups: 0,
    source_failures: [{ connector_id: "codex", last_reason: { at: minutesAgo(10), category: "model_unavailable" }, parked: false }],
  });
  assert.deepEqual(classifySearchIndexHealth({ ...healthy, backlog: [row("slack", { parkedGroups: 2, dirtyGroups: 2 })] }), {
    connector_ids: ["slack"],
    failed_groups: 0,
    kind: "behind",
    last_reason: null,
    parked_groups: 2,
    source_failures: [{ connector_id: "slack", last_reason: null, parked: true }],
  });
  assert.deepEqual(classifySearchIndexHealth(healthy), { kind: "ok" });
});

test("the reason shown is the latest failure across sources, not the first source alphabetically", () => {
  // "codex" sorts first but failed earlier; "slack" failed later.
  const backlog = [
    failing("codex", "database is locked", minutesAgo(30)),
    failing("slack", "embedding service returned 503", minutesAgo(5)),
  ];
  const health = classifySearchIndexHealth({ ...healthy, backlog });
  assert.deepEqual(health.kind === "behind" && health.last_reason, { at: minutesAgo(5), category: "model_unavailable" });
  // The same moment goes to the lowest connector id, whatever order the rows arrive in.
  const tied = [failing("slack", "embedding failed", minutesAgo(5)), failing("codex", "database is locked", minutesAgo(5))];
  for (const rows of [tied, [...tied].reverse()]) {
    const h = classifySearchIndexHealth({ ...healthy, backlog: rows });
    assert.deepEqual(h.kind === "behind" && h.last_reason, { at: minutesAgo(5), category: "storage" });
  }
  // A parked source's message is never offered as a reason for failed rows.
  const parkedOnly = classifySearchIndexHealth({ ...healthy, backlog: [row("codex", { lastError: "database is locked", lastErrorAt: minutesAgo(1), parkedGroups: 1 }), failing("slack")] });
  assert.deepEqual(parkedOnly.kind === "behind" && parkedOnly.last_reason, null);
});

// Stored messages are free text and may carry paths, URLs or tokens. Only a fixed sentence may leave.
test("a stored failure message becomes one of a closed set of categories and never leaks", () => {
  const controls: readonly [string, keyof typeof SEARCH_FAILURE_REASONS][] = [
    ["embedding failed reading ../../private/notes/index.db for token synthetic-token-1", "model_unavailable"],
    ["request to HtTpS://internal.example.test/v1?key=synthetic-key-2 got 503", "model_unavailable"],
    ["Error: synthetic boom\n    at run (/srv/app/x.js:1:2)", "unexpected"],
    ["zzz synthetic-secret-3 relative/path/only", "unexpected"],
    ["semantic_fields is declared for this stream but no semantic backend is currently configured", "no_model"],
    ["registered connector manifest is missing or unparseable; dirty flag retained", "connector_description"],
  ];
  const allowed = new Set<string>(Object.keys(SEARCH_FAILURE_REASONS));
  for (const [message, expected] of controls) {
    const category = categorizeFailure(message);
    assert.equal(category, expected, message);
    assert.ok(allowed.has(category));
    assert.ok(!SEARCH_FAILURE_REASONS[category].includes("synthetic"));
  }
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

test("without a search model, words that repeatedly fail to be indexed are named", () => {
  const noModel = { ...healthy, backendConfigured: false };
  const health = classifySearchIndexHealth({ ...noModel, backlog: [failing("alpha", "database is locked"), row("gamma")] });
  assert.ok(health.kind === "behind");
  assert.deepEqual(health.connector_ids, ["alpha"]);
  assert.equal(health.last_reason?.category, "storage");
  assert.deepEqual(
    classifySearchIndexHealth({ ...noModel, backlog: [failing("alpha", "no semantic backend is currently configured"), row("gamma")] }),
    { cause: "no_backend", kind: "broken" },
    "the missing model alone is the normal state"
  );
});

test("health preserves distinct failure reasons and excludes sources just waiting", () => {
  const health = classifySearchIndexHealth({
    ...healthy,
    backlog: [failing("alpha", "database is locked"), failing("beta", "embedding service returned 503"), row("gamma")],
  });
  assert.ok(health.kind === "behind");
  assert.deepEqual(health.source_failures, [
    { connector_id: "alpha", last_reason: { at: minutesAgo(10), category: "storage" }, parked: false },
    { connector_id: "beta", last_reason: { at: minutesAgo(10), category: "model_unavailable" }, parked: false },
  ]);
});
