// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reproduce-the-bug tests for the FRONTEND review HOLD findings:
 *
 *   F1 (P1) - Selected-source filtering broken on recent lens
 *   F3 (P1) - Identity shape: connector_instance_id not used; raw cin_... labels possible
 *
 * Each test is written so it FAILS on the pre-fix behavior and PASSES after the fix.
 * Failure mode for each test is documented inline.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleExplorerData } from "@pdpp/operator-ui/explore/explore-data-assembler";
import type { DashboardDataSource } from "@pdpp/operator-ui/lib/data-source";
import type {
  ExploreTimelinePage,
  ExploreTimelineRecord,
  ListResponse,
  RefConnectorIdentitySummary,
} from "@pdpp/operator-ui/lib/ref-client";
import type { ConnectorManifest, SearchResultHit, SearchResultPage } from "@pdpp/operator-ui/lib/rs-client";

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function makeSummary(over: {
  connection_id: string;
  connector_id: string;
  connector_instance_id?: string;
  streams?: string[];
  display_name?: string;
}): RefConnectorIdentitySummary {
  return {
    connection_id: over.connection_id,
    connector_display_name: over.connector_id,
    connector_id: over.connector_id,
    connector_instance_id: over.connector_instance_id ?? over.connection_id,
    display_name: over.display_name ?? over.connection_id,
    membership_state: "complete",
    streams: over.streams ?? ["records"],
  };
}

function makeTimelineRecord(over: {
  connector_id: string;
  connector_instance_id: string;
  stream?: string;
  record_key?: string;
  emitted_at?: string;
}): ExploreTimelineRecord {
  return {
    connector_id: over.connector_id,
    connector_instance_id: over.connector_instance_id,
    data: { title: "test" },
    emitted_at: over.emitted_at ?? "2026-01-01T00:00:00Z",
    object: "timeline_record",
    record_key: over.record_key ?? "rec-1",
    stream: over.stream ?? "records",
  };
}

function makeTimelinePage(
  records: ExploreTimelineRecord[],
  opts?: {
    has_more?: boolean;
    next_cursor?: string | null;
  }
): ExploreTimelinePage {
  return {
    data: records,
    has_more: opts?.has_more ?? false,
    new_since_snapshot: 0,
    next_cursor: opts?.next_cursor ?? null,
    object: "list",
    snapshot_at: "2026-06-19T00:00:00Z",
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
  opts?: { has_more?: boolean; next_cursor?: string }
): SearchResultPage {
  return {
    data: hits,
    has_more: opts?.has_more ?? false,
    ...(opts?.next_cursor ? { next_cursor: opts.next_cursor } : {}),
    object: "list",
  };
}

function summaryListResponse(summaries: RefConnectorIdentitySummary[]): ListResponse<RefConnectorIdentitySummary> {
  return { data: summaries, has_more: false, object: "list" };
}

function makeManifest(connectorId: string, streams: string[] = ["records"]): ConnectorManifest {
  return {
    connector_id: connectorId,
    streams: streams.map((name) => ({ name })),
  };
}

function notStubbed(name: string): Promise<never> {
  return Promise.reject(new Error(`${name} not stubbed`));
}

function makeDataSource(overrides: Partial<DashboardDataSource>): DashboardDataSource {
  const stub: DashboardDataSource = {
    aggregateRecordsByTime: () => notStubbed("aggregateRecordsByTime"),
    getConnectorOverview: () => notStubbed("getConnectorOverview"),
    getDatasetSummary: () => notStubbed("getDatasetSummary"),
    getDeploymentDiagnostics: () => notStubbed("getDeploymentDiagnostics"),
    getGrantTimeline: () => notStubbed("getGrantTimeline"),
    getRecord: () => notStubbed("getRecord"),
    getRunTimeline: () => notStubbed("getRunTimeline"),
    getStreamMetadata: () => notStubbed("getStreamMetadata"),
    getTraceTimeline: () => notStubbed("getTraceTimeline"),
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: () => notStubbed("listConnectorManifests"),
    listConnectorSummaries: () => notStubbed("listConnectorSummaries"),
    listExploreRecordBuckets: () => notStubbed("listExploreRecordBuckets"),
    listExploreTimeline: () => Promise.resolve(makeTimelinePage([])),
    listGrants: () => notStubbed("listGrants"),
    listPendingApprovals: () => notStubbed("listPendingApprovals"),
    listRuns: () => notStubbed("listRuns"),
    listStreams: () => notStubbed("listStreams"),
    listTraces: () => notStubbed("listTraces"),
    queryRecords: () => notStubbed("queryRecords"),
    refSearch: () => notStubbed("refSearch"),
    searchRecordsHybrid: () => notStubbed("searchRecordsHybrid"),
    searchRecordsLexical: () => notStubbed("searchRecordsLexical"),
    searchRecordsSemantic: () => notStubbed("searchRecordsSemantic"),
    ...overrides,
  };
  return stub;
}

// ─── F1: Selected-source filtering broken on recent lens ─────────────────────
//
// BUG (pre-fix): selecting "Amazon" connection still showed YNAB records because
// `loadMergedTimelineFeed` filtered by stream name only and ignored filterConnectionSet.
// The endpoint returns ALL owner-visible records; cross-source leakage happened when
// the selected connection's records and a different connection's records landed in the
// same merged page.
//
// FIX: client-side filter on connector_instance_id against the set of instance ids
// belonging to the selected connections.
//
// PRE-FIX FAILURE: `result.feed` contained a record with connectionId "cin_ynab_1"
// even though the user selected "cin_amazon_1". After fix: only Amazon records appear.

test("F1 (P1): recent lens filters by selected connection — YNAB records do not appear when Amazon is selected", async () => {
  const amazonSummary = makeSummary({
    connection_id: "cin_amazon_1",
    connector_id: "amazon",
    connector_instance_id: "cin_amazon_1",
    display_name: "Amazon",
    streams: ["orders"],
  });
  const ynabSummary = makeSummary({
    connection_id: "cin_ynab_1",
    connector_id: "ynab",
    connector_instance_id: "cin_ynab_1",
    display_name: "YNAB",
    streams: ["transactions"],
  });

  // The endpoint returns records from BOTH connections (cross-source leak scenario).
  const amazonRecord = makeTimelineRecord({
    connector_id: "amazon",
    connector_instance_id: "cin_amazon_1",
    record_key: "order-1",
    stream: "orders",
  });
  const ynabRecord = makeTimelineRecord({
    connector_id: "ynab",
    connector_instance_id: "cin_ynab_1",
    record_key: "txn-1",
    stream: "transactions",
  });

  const ds = makeDataSource({
    listConnectorManifests: () =>
      Promise.resolve([makeManifest("amazon", ["orders"]), makeManifest("ynab", ["transactions"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(
        summaryListResponse([amazonSummary, ynabSummary])
      )) as unknown as DashboardDataSource["listConnectorSummaries"],
    listExploreTimeline: (opts) => {
      assert.deepEqual(
        opts?.connectionIds,
        ["cin_amazon_1"],
        "selected connection must be pushed into /_ref/explore/records so pagination is scoped, not sparse"
      );
      return Promise.resolve(makeTimelinePage([amazonRecord, ynabRecord]));
    },
  });

  // User selects Amazon only — YNAB records must not appear.
  const result = await assembleExplorerData({ connection: "cin_amazon_1" }, ds, "https://rs.test");

  // PRE-FIX: result.feed.length === 2 (YNAB record leaked through).
  // POST-FIX: result.feed.length === 1 (only Amazon record).
  assert.equal(
    result.feed.length,
    1,
    `Expected only 1 Amazon record; got ${result.feed.length}. YNAB record leaked through the connection filter (F1 bug)`
  );
  assert.equal(result.feed[0]?.recordId, "order-1", "Only the Amazon record must be in the feed");
  assert.equal(result.feed[0]?.connectionId, "cin_amazon_1", "connectionId must be the Amazon instance");

  // Verify the YNAB record is absent.
  const ynabInFeed = result.feed.find((e) => e.connectionId === "cin_ynab_1");
  assert.equal(ynabInFeed, undefined, "YNAB record must not appear when Amazon is selected (F1 fix)");
});

// ─── F3: connector_instance_id not used — wrong connection identity resolved ──
//
// BUG (pre-fix): `timelineRecordToEntry` resolved the connection summary by
// `s.connector_id === rec.connector_id` (connector TYPE). When a record carries
// connector_instance_id (connection INSTANCE), the correct summary must be found
// by connector_instance_id so the right connectionId, displayName, and peek URLs
// are used — not just "the first connection of the same type".
//
// Example: two YNAB connections (cin_ynab_personal, cin_ynab_work). A record from
// cin_ynab_work resolved to cin_ynab_personal pre-fix because both share connector_id="ynab".
//
// FIX: match by connector_instance_id first; fall back to connector_id only when
// connector_instance_id is absent or unrecognized.
//
// PRE-FIX FAILURE: result.feed[0].connectionId === "cin_ynab_personal" (wrong instance).
// POST-FIX: result.feed[0].connectionId === "cin_ynab_work" (correct instance).

test("F3 (P1): timelineRecordToEntry uses connector_instance_id to resolve correct connection identity", async () => {
  // Two YNAB connections — same connector type, different instances.
  const personalSummary = makeSummary({
    connection_id: "cin_ynab_personal",
    connector_id: "ynab",
    connector_instance_id: "cin_ynab_personal",
    display_name: "YNAB Personal",
    streams: ["transactions"],
  });
  const workSummary = makeSummary({
    connection_id: "cin_ynab_work",
    connector_id: "ynab",
    connector_instance_id: "cin_ynab_work",
    display_name: "YNAB Work",
    streams: ["transactions"],
  });

  // Record belongs to the WORK instance.
  const workRecord = makeTimelineRecord({
    connector_id: "ynab", // type: "ynab"
    connector_instance_id: "cin_ynab_work", // instance: work
    record_key: "work-txn-1",
    stream: "transactions",
  });

  const ds = makeDataSource({
    listConnectorManifests: () => Promise.resolve([makeManifest("ynab", ["transactions"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(
        summaryListResponse([personalSummary, workSummary])
      )) as unknown as DashboardDataSource["listConnectorSummaries"],
    // The endpoint returns a record whose connector_instance_id = "cin_ynab_work".
    listExploreTimeline: () => Promise.resolve(makeTimelinePage([workRecord])),
  });

  const result = await assembleExplorerData({}, ds, "https://rs.test");

  assert.equal(result.feed.length, 1);
  const [entry] = result.feed;
  assert.ok(entry, "Feed must have one entry");

  // PRE-FIX: entry.connectionId === "cin_ynab_personal" (wrong — first type match wins).
  // POST-FIX: entry.connectionId === "cin_ynab_work" (correct — instance match wins).
  assert.equal(
    entry.connectionId,
    "cin_ynab_work",
    `connectionId must be cin_ynab_work (the actual instance); got ${entry.connectionId} — (F3 fix: was matching by connector_id type, not connector_instance_id)`
  );

  // connector_id must still be the TYPE ("ynab") for display labeling.
  assert.equal(
    entry.connectorId,
    "ynab",
    "connectorId must be the connector type 'ynab' (for display labels and manifest lookup)"
  );

  // connectionDisplayName must resolve from the WORK summary, not personal.
  assert.ok(
    entry.connectionDisplayName?.includes("Work") || entry.connectionDisplayName?.includes("YNAB Work"),
    `connectionDisplayName must come from the work summary; got "${entry.connectionDisplayName}"`
  );
});

// ─── F3: connectionId must not fall back to the connector_id TYPE string ──────
//
// BUG (pre-fix): when no summary matched AT ALL (no instance match, no type match),
// `connectionId` fell back to `rec.connector_id` — the connector TYPE string (e.g.
// "twitter") — rather than `rec.connector_instance_id` (the actual instance id). This
// caused connectionId to carry a type label instead of an instance identifier.
//
// FIX: when no summary matches, `connectionId` falls back to `rec.connector_instance_id`
// so the entry's connectionId is always an INSTANCE identifier, never the TYPE.
//
// PRE-FIX FAILURE: entry.connectionId === "twitter" (the type).
// POST-FIX: entry.connectionId === "cin_twitter_unknown" (the instance id).

test("F3 (P1): connectionId falls back to connector_instance_id (not connector_id type) when no summary matches at all", async () => {
  // A single Amazon summary exists, but the record is from "twitter" — completely different type,
  // so NO fallback-by-type match is possible either.
  const amazonSummary = makeSummary({
    connection_id: "cin_amazon_1",
    connector_id: "amazon",
    connector_instance_id: "cin_amazon_1",
    display_name: "Amazon",
    streams: ["orders"],
  });

  // Record from "twitter" — no twitter summary exists in the owner's connections.
  const twitterRecord = makeTimelineRecord({
    connector_id: "twitter",
    connector_instance_id: "cin_twitter_unknown",
    record_key: "tweet-999",
    stream: "tweets",
  });

  const ds = makeDataSource({
    listConnectorManifests: () => Promise.resolve([makeManifest("amazon", ["orders"])]),
    listConnectorSummaries: (() =>
      Promise.resolve(
        summaryListResponse([amazonSummary])
      )) as unknown as DashboardDataSource["listConnectorSummaries"],
    listExploreTimeline: () => Promise.resolve(makeTimelinePage([twitterRecord])),
  });

  const result = await assembleExplorerData({}, ds, "https://rs.test");

  // The record still appears (we do not drop records whose connection is unknown).
  assert.equal(result.feed.length, 1);
  const [entry] = result.feed;
  assert.ok(entry, "Feed must have one entry");

  // PRE-FIX: entry.connectionId === "twitter" (the connector_id TYPE was used as fallback,
  //          because the old code was: `const connectionId = summary?.connection_id ?? rec.connector_id`).
  // POST-FIX: entry.connectionId === "cin_twitter_unknown" (connector_instance_id is the fallback).
  assert.notEqual(
    entry.connectionId,
    "twitter",
    "connectionId must not be the connector_id TYPE 'twitter' — it must be an instance id (F3 fix)"
  );
  assert.equal(
    entry.connectionId,
    "cin_twitter_unknown",
    `connectionId must be the connector_instance_id; got "${entry.connectionId}" (F3 fix: was rec.connector_id pre-fix)`
  );

  // connector_id must still be the TYPE for display/manifest lookup.
  assert.equal(entry.connectorId, "twitter");
});
