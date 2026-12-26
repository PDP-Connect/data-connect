// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * P2 acceptance tests: search lens honest framing + lexical Load-more.
 *
 * Strategy: drive `assembleExplorerData` directly with a stub `DashboardDataSource`
 * so the full assembler logic (cursor wiring, stream-door detection, hybrid vs
 * lexical) executes without a live RS.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleExplorerData } from "@pdpp/operator-ui/explore/explore-data-assembler";
import type { DashboardDataSource } from "@pdpp/operator-ui/lib/data-source";
import type { ListResponse, RefConnectorIdentitySummary } from "@pdpp/operator-ui/lib/ref-client";
import type {
  ConnectorManifest,
  SearchResultHit,
  SearchResultPage,
} from "@pdpp/operator-ui/lib/rs-client";
import { exploreRecordRow } from "./explore-presentation.ts";

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function makeSummary(over: {
  connection_id: string;
  connector_id: string;
  streams?: string[];
  display_name?: string;
}): RefConnectorIdentitySummary {
  return {
    connection_id: over.connection_id,
    connector_display_name: over.connector_id,
    connector_id: over.connector_id,
    connector_instance_id: over.connection_id,
    display_name: over.display_name ?? over.connection_id,
    membership_state: "complete",
    streams: over.streams ?? ["records"],
  };
}

function makeHit(over: {
  connector_id: string;
  stream?: string;
  record_key?: string;
  connection_id?: string;
  emitted_at?: string;
}): SearchResultHit {
  return {
    connection_id: over.connection_id,
    connector_id: over.connector_id,
    emitted_at: over.emitted_at ?? "2026-01-01T00:00:00Z",
    matched_fields: [],
    object: "search_result",
    record_key: over.record_key ?? "rec-1",
    stream: over.stream ?? "records",
  };
}

function makeLexicalPage(
  hits: SearchResultHit[],
  opts?: { has_more?: boolean; next_cursor?: string; recallComplete?: boolean }
): SearchResultPage {
  return {
    data: hits,
    has_more: opts?.has_more ?? false,
    ...(opts?.next_cursor ? { next_cursor: opts.next_cursor } : {}),
    // Recall disclosure (disclose-lexical-recall-windows). The exhaustive
    // keyword_pageable descriptor — and therefore deep cursor pagination —
    // is sound ONLY when the ranker proved it saw the whole corpus. Tests that
    // exercise the pageable cursor trail must declare complete recall; a bounded
    // candidate window (default) is honestly relevance_bounded (a sample).
    ...(opts?.recallComplete
      ? { count_accuracy: "exact" as const, recall: { complete: true, ranking_scope: "all_matches" as const } }
      : {}),
    object: "list",
  };
}

function summaryListResponse(summaries: RefConnectorIdentitySummary[]): ListResponse<RefConnectorIdentitySummary> {
  return { data: summaries, has_more: false, object: "list" };
}

/** Minimal manifest that satisfies buildManifestMetadata without failing. */
function makeManifest(connectorId: string, streams: string[] = ["records"]): ConnectorManifest {
  return {
    connector_id: connectorId,
    streams: streams.map((name) => ({ name })),
  };
}

/**
 * Build a stub DashboardDataSource. All unneeded methods throw so tests are
 * forced to be specific about which methods they expect to be called.
 */
/** A stub method that rejects unless a test overrides it. */
const notStubbed = (name: string) => () => Promise.reject(new Error(`${name} not stubbed`));

function makeDataSource(overrides: Partial<DashboardDataSource>): DashboardDataSource {
  const stub: DashboardDataSource = {
    aggregateRecordsByTime: notStubbed("aggregateRecordsByTime"),
    getConnectorOverview: notStubbed("getConnectorOverview"),
    getDatasetSummary: notStubbed("getDatasetSummary"),
    getDeploymentDiagnostics: notStubbed("getDeploymentDiagnostics"),
    getGrantTimeline: notStubbed("getGrantTimeline"),
    getRecord: notStubbed("getRecord"),
    getRunTimeline: notStubbed("getRunTimeline"),
    getStreamMetadata: notStubbed("getStreamMetadata"),
    getTraceTimeline: notStubbed("getTraceTimeline"),
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: notStubbed("listConnectorManifests"),
    listConnectorSummaries: notStubbed("listConnectorSummaries"),
    listExploreRecordBuckets: notStubbed("listExploreRecordBuckets"),
    // The recent lens is the merged-timeline endpoint (single path; no fan-out
    // fallback). Return an empty page so the empty-query feed assembles cleanly.
    listExploreTimeline: () =>
      Promise.resolve({
        data: [],
        has_more: false,
        new_since_snapshot: 0,
        next_cursor: null,
        object: "list" as const,
        snapshot_at: new Date(0).toISOString(),
      }),
    listGrants: notStubbed("listGrants"),
    listPendingApprovals: notStubbed("listPendingApprovals"),
    listRuns: notStubbed("listRuns"),
    listStreams: notStubbed("listStreams"),
    listTraces: notStubbed("listTraces"),
    queryRecords: notStubbed("queryRecords"),
    refSearch: notStubbed("refSearch"),
    searchRecordsHybrid: notStubbed("searchRecordsHybrid"),
    searchRecordsLexical: notStubbed("searchRecordsLexical"),
    searchRecordsSemantic: notStubbed("searchRecordsSemantic"),
    ...overrides,
  };
  return stub;
}

// ─── Lexical: cursor trail ───────────────────────────────────

test("P2 lexical: has_more and next_cursor wired into searchHasMore + searchNextCursor", async () => {
  const summary = makeSummary({ connection_id: "ynab-1", connector_id: "ynab", streams: ["transactions"] });
  const hit = makeHit({ connection_id: "ynab-1", connector_id: "ynab", stream: "transactions" });
  const ds = makeDataSource({
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    listConnectorManifests: () => Promise.resolve([makeManifest("ynab", ["transactions"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(summaryListResponse([summary]))) as unknown as DashboardDataSource["listConnectorSummaries"],
    // Recall proven complete: the lexical page is exhaustively pageable, so the
    // descriptor is keyword_pageable and the cursor trail is honest.
    searchRecordsLexical: async () =>
      makeLexicalPage([hit], { has_more: true, next_cursor: "cursor-page2", recallComplete: true }),
  });

  const result = await assembleExplorerData({ q: "coffee" }, ds, "https://rs.test");

  assert.equal(result.fromSearch, true);
  assert.equal(result.searchHasMore, true);
  assert.equal(result.searchNextCursor, "cursor-page2");
  assert.equal(result.feed.length, 1);
});

// ─── Lexical Load-more: forwarding the cursor ──────────────────────────────

test("P2 lexical Load-more: passing cursor= calls searchRecordsLexical with that cursor", async () => {
  const summary = makeSummary({ connection_id: "ynab-1", connector_id: "ynab", streams: ["transactions"] });
  const hitP1 = makeHit({
    connection_id: "ynab-1",
    connector_id: "ynab",
    record_key: "p1-rec",
    stream: "transactions",
  });
  const hitP2 = makeHit({
    connection_id: "ynab-1",
    connector_id: "ynab",
    record_key: "p2-rec",
    stream: "transactions",
  });

  const capturedCursors: (string | undefined)[] = [];
  const ds = makeDataSource({
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    listConnectorManifests: () => Promise.resolve([makeManifest("ynab", ["transactions"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(summaryListResponse([summary]))) as unknown as DashboardDataSource["listConnectorSummaries"],
    searchRecordsLexical: (_q, opts) => {
      capturedCursors.push(opts?.cursor);
      if (opts?.cursor === "cursor-page2") {
        return Promise.resolve(makeLexicalPage([hitP2], { has_more: false, recallComplete: true }));
      }
      // Recall proven complete on each page: keyword_pageable, cursor forwards.
      return Promise.resolve(
        makeLexicalPage([hitP1], { has_more: true, next_cursor: "cursor-page2", recallComplete: true })
      );
    },
  });

  // Page 1: no cursor
  const page1 = await assembleExplorerData({ q: "coffee" }, ds, "https://rs.test");
  assert.equal(page1.searchNextCursor, "cursor-page2");
  assert.equal(page1.feed[0]?.recordId, "p1-rec");

  // Page 2: forward the cursor from page 1
  const page2 = await assembleExplorerData({ cursor: "cursor-page2", q: "coffee" }, ds, "https://rs.test");
  assert.equal(page2.searchHasMore, false);
  assert.equal(page2.searchNextCursor, null);
  assert.equal(page2.feed[0]?.recordId, "p2-rec");

  // Verify cursor was forwarded on the second call
  assert.equal(capturedCursors[0], undefined); // page 1: no cursor
  assert.equal(capturedCursors[1], "cursor-page2"); // page 2: cursor forwarded
});

// ─── Hybrid: no fake cursor ─────────────────────────────────

test("P2 hybrid: searchHasMore false and searchNextCursor null (no fake Load-more)", async () => {
  const summary = makeSummary({ connection_id: "gmail-1", connector_id: "gmail", streams: ["messages"] });
  const hit1 = makeHit({ connection_id: "gmail-1", connector_id: "gmail", record_key: "msg-1", stream: "messages" });
  const hit2 = makeHit({ connection_id: "gmail-1", connector_id: "gmail", record_key: "msg-2", stream: "messages" });

  const ds = makeDataSource({
    isHybridRetrievalAdvertised: () => Promise.resolve(true),
    listConnectorManifests: () => Promise.resolve([makeManifest("gmail", ["messages"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(summaryListResponse([summary]))) as unknown as DashboardDataSource["listConnectorSummaries"],
    searchRecordsHybrid: () => Promise.resolve(makeLexicalPage([hit1, hit2], { has_more: false })),
    // Hybrid mode should NOT call lexical
    searchRecordsLexical: () => Promise.reject(new Error("lexical must not be called when hybrid is used")),
  });

  const result = await assembleExplorerData({ q: "invoice" }, ds, "https://rs.test");

  assert.equal(result.fromSearch, true);
  assert.equal(result.hybridUsed, true);
  // NO fake cursor — hybrid has no sound deep pagination
  assert.equal(result.searchHasMore, false, "hybrid must not set searchHasMore=true (no cursor available)");
  assert.equal(result.searchNextCursor, null, "hybrid must not return a fake next cursor");
  assert.equal(result.feed.length, 2);
});

// ─── Stream door: single connector+stream with one matching summary ────────

test("P2 stream door: populated when all hits share one connector+stream", async () => {
  const summary = makeSummary({
    connection_id: "ynab-1",
    connector_id: "ynab",
    display_name: "My YNAB",
    streams: ["transactions"],
  });
  const hit1 = makeHit({ connection_id: "ynab-1", connector_id: "ynab", record_key: "r1", stream: "transactions" });
  const hit2 = makeHit({ connection_id: "ynab-1", connector_id: "ynab", record_key: "r2", stream: "transactions" });

  const ds = makeDataSource({
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    listConnectorManifests: () => Promise.resolve([makeManifest("ynab", ["transactions"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(summaryListResponse([summary]))) as unknown as DashboardDataSource["listConnectorSummaries"],
    searchRecordsLexical: () => Promise.resolve(makeLexicalPage([hit1, hit2], { has_more: false })),
  });

  const result = await assembleExplorerData({ q: "rent" }, ds, "https://rs.test");

  assert.ok(result.streamDoor, "streamDoor should be populated for single-stream results");
  assert.equal(result.streamDoor.connectionId, "ynab-1");
  assert.equal(result.streamDoor.connectorId, "ynab");
  assert.equal(result.streamDoor?.stream, "transactions");
  // displayName format: "<connector display name> - <stream>"
  assert.ok(result.streamDoor.displayName.includes("transactions"), "displayName should include stream name");
});

// ─── No stream door: hits span multiple connectors ────────────────────────

test("P2 stream door: null when hits span multiple connectors", async () => {
  const summaryA = makeSummary({ connection_id: "ynab-1", connector_id: "ynab", streams: ["transactions"] });
  const summaryB = makeSummary({ connection_id: "gmail-1", connector_id: "gmail", streams: ["messages"] });
  const hitA = makeHit({ connection_id: "ynab-1", connector_id: "ynab", stream: "transactions" });
  const hitB = makeHit({ connection_id: "gmail-1", connector_id: "gmail", stream: "messages" });

  const ds = makeDataSource({
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    listConnectorManifests: () =>
      Promise.resolve([makeManifest("ynab", ["transactions"]), makeManifest("gmail", ["messages"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(
        summaryListResponse([summaryA, summaryB])
      )) as unknown as DashboardDataSource["listConnectorSummaries"],
    searchRecordsLexical: () => Promise.resolve(makeLexicalPage([hitA, hitB], { has_more: false })),
  });

  const result = await assembleExplorerData({ q: "payment" }, ds, "https://rs.test");

  assert.equal(result.streamDoor, null, "streamDoor should be null for multi-connector results");
});

test("a search result without emitted_at is listed with no time", async () => {
  const summaries = ["ynab", "gmail"].map((id) =>
    makeSummary({ connection_id: `${id}-1`, connector_id: id, streams: ["records"] })
  );
  const hits = ["ynab", "gmail"].map((id) => {
    const hit = makeHit({ connection_id: `${id}-1`, connector_id: id, record_key: id });
    delete hit.emitted_at;
    return hit;
  });
  const ds = makeDataSource({
    listConnectorManifests: () => Promise.resolve([makeManifest("ynab"), makeManifest("gmail")]),
    listConnectorSummaries: (() =>
      Promise.resolve(summaryListResponse(summaries))) as unknown as DashboardDataSource["listConnectorSummaries"],
    searchRecordsLexical: () => Promise.resolve(makeLexicalPage(hits)),
  });
  const { feed } = await assembleExplorerData({ q: "rent" }, ds, "https://rs.test");
  assert.deepEqual(feed.map((entry) => entry.recordId).toSorted(), ["gmail", "ynab"]);
  for (const entry of feed) {
    assert.equal(entry.emittedAt, "");
    assert.equal(exploreRecordRow(entry, Date.parse("2026-12-25T12:00:00Z"), "UTC", "en-US").time, "");
  }
});
