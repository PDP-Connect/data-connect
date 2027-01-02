// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Over-time chart SCOPE honesty — through the real `assembleExplorerData` path.
 *
 * The chart's bars come from the index-backed bucket endpoint
 * (`listExploreRecordBuckets` → `GET /_ref/explore/records/buckets`), ONE call
 * that structurally CANNOT receive a free-text query. That call is now DEFERRED:
 * `assembleExplorerData` no longer awaits the 3.6s aggregate on the server
 * critical path — it returns the COMPUTED `bucketRequest` (the scope the deferred
 * client-side `loadExploreBuckets` action will use) and the canvas loads the band
 * post-mount. So these tests assert the assembler:
 *
 *  - NEVER calls `listExploreRecordBuckets` inline (the whole perf win), and
 *  - returns a `bucketRequest` carrying the SAME structural (connection, stream)
 *    scope the feed shows — so the deferred bars reconcile with the feed. The
 *    suppression contract is unchanged, just moved off the await path:
 *
 *  1. SEARCH: a search result-set (keyword_pageable) is not an honest
 *     time-distribution. FIX: `bucketRequest` is null when `fromSearch` ⇒ no
 *     request, no chart.
 *  2. The bucket scope IS the SAME structural (connection, stream) targets the
 *     feed shows — these tests prove the assembler COMPUTES that scope onto
 *     `bucketRequest` (so the deferred call reconciles with the feed).
 *
 * The companion `loadExploreBuckets` action maps the response → `BucketSeries`
 * using the shared mapping; the mapping itself is unit-tested in
 * over-time-chart-bucket-mapping.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { ExploreTimelinePage, ListResponse, RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type { ConnectorManifest, SearchResultHit, SearchResultPage } from "../lib/rs-client.ts";
import { assembleExplorerData } from "./explore-data-assembler.ts";

// ── Fixtures: two connections, each with a stream that DECLARES a time field ──
// (the manifest `consent_time_field` is what makes a stream a chart target).

function makeSummary(over: {
  connection_id: string;
  connector_id: string;
  streams?: string[];
}): RefConnectorIdentitySummary {
  return {
    connection_id: over.connection_id,
    connector_display_name: over.connector_id,
    connector_id: over.connector_id,
    connector_instance_id: over.connection_id,
    display_name: over.connection_id,
    membership_state: "complete",
    streams: over.streams ?? ["transactions"],
  };
}

function summaryListResponse(summaries: RefConnectorIdentitySummary[]): ListResponse<RefConnectorIdentitySummary> {
  return { data: summaries, has_more: false, object: "list" };
}

/** A manifest whose streams DECLARE a `consent_time_field` (drives chart targets). */
function timeManifest(connectorId: string, streams: string[]): ConnectorManifest {
  return {
    connector_id: connectorId,
    streams: streams.map((name) => ({ consent_time_field: "occurred_at", name })),
  } as ConnectorManifest;
}

const rec = (connector: string, instance: string, stream: string, key: string, day: number) => ({
  connector_id: connector,
  connector_instance_id: instance,
  data: {},
  emitted_at: `2026-06-0${day}T00:00:00Z`,
  object: "timeline_record" as const,
  record_key: key,
  stream,
});

const PAST = [rec("ynab", "cin_ynab", "transactions", "y1", 5), rec("chase", "cin_chase", "transactions", "c1", 3)];

function browsePage(): ExploreTimelinePage {
  return {
    data: PAST,
    has_more: false,
    new_since_snapshot: 0,
    next_cursor: null,
    object: "list",
    snapshot_at: "2026-06-19T00:00:00Z",
    upcoming: [],
    upcoming_has_more: false,
    upcoming_next_cursor: null,
    upcoming_total: 0,
  } as ExploreTimelinePage;
}

const notStubbed = () => Promise.reject(new Error("not stubbed"));

/**
 * A data source whose `listExploreRecordBuckets` FAILS the test if ever called.
 * The whole point of the decouple is that `assembleExplorerData` never awaits the
 * aggregate inline — it computes a `bucketRequest` instead. (The deferred call is
 * exercised by the `loadExploreBuckets` action, not the assembler.)
 */
function chartDs(opts?: {
  inlineBucketCallCount?: { value: number };
  manifests?: ConnectorManifest[];
  searchHits?: SearchResultHit[];
}): DashboardDataSource {
  return {
    aggregateRecordsByTime: notStubbed,
    getConnectorOverview: notStubbed,
    getDatasetSummary: notStubbed,
    getDeploymentDiagnostics: notStubbed,
    getGrantTimeline: notStubbed,
    getRecord: notStubbed,
    getRunTimeline: notStubbed,
    getStreamMetadata: notStubbed,
    getTraceTimeline: notStubbed,
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: async () =>
      opts?.manifests ?? [timeManifest("ynab", ["transactions"]), timeManifest("chase", ["transactions"])],
    listConnectorSummaries: (async () =>
      summaryListResponse([
        makeSummary({ connection_id: "cin_ynab", connector_id: "ynab", streams: ["transactions"] }),
        makeSummary({ connection_id: "cin_chase", connector_id: "chase", streams: ["transactions"] }),
      ])) as unknown as DashboardDataSource["listConnectorSummaries"],
    listExploreRecordBuckets: () => {
      if (opts?.inlineBucketCallCount) {
        opts.inlineBucketCallCount.value += 1;
      }
      return Promise.reject(new Error("assembleExplorerData must NOT call listExploreRecordBuckets inline"));
    },
    listExploreTimeline: () => Promise.resolve(browsePage()),
    listGrants: notStubbed,
    listPendingApprovals: notStubbed,
    listRuns: notStubbed,
    listStreams: notStubbed,
    listTraces: notStubbed,
    queryRecords: notStubbed,
    refSearch: notStubbed,
    searchRecordsHybrid: notStubbed,
    searchRecordsLexical: () =>
      Promise.resolve({ data: opts?.searchHits ?? [], has_more: false, object: "list" } as SearchResultPage),
    searchRecordsSemantic: notStubbed,
  };
}

test("default browse has no chart; selecting a source requests the last 30 days", async () => {
  const unscoped = await assembleExplorerData({}, chartDs(), "https://rs.test");
  assert.equal(unscoped.bucketRequest, null);
  const before = Date.now();
  const selected = await assembleExplorerData({ connection: "cin_ynab" }, chartDs(), "https://rs.test");
  const after = Date.now();
  assert.ok(selected.bucketRequest);
  const request = selected.bucketRequest;
  assert.equal(request.defaultRange, true);
  assert.ok(Date.parse(request.until) >= before && Date.parse(request.until) <= after);
  assert.equal(Date.parse(request.until) - Date.parse(request.since), 30 * 86_400_000);
});

// ── The decouple: the assembler NEVER awaits the bucket aggregate inline ──────

test("DECOUPLE: assembleExplorerData never calls listExploreRecordBuckets inline (it returns a bucketRequest instead)", async () => {
  const inlineBucketCallCount = { value: 0 };
  const result = await assembleExplorerData({ connection: "cin_ynab" }, chartDs({ inlineBucketCallCount }), "https://rs.test");

  assert.equal(
    inlineBucketCallCount.value,
    0,
    "the 3.6s bucket aggregate must NOT be on the first-paint critical path — the chart is loaded post-mount"
  );
  // The chart is not pre-rendered server-side anymore; the band loads client-side.
  assert.equal(result.bucketSeries, null, "bucketSeries is null from the assembler (the canvas fills it post-mount)");
  assert.ok(result.bucketRequest, "a non-search browse feed yields a deferred bucketRequest");
});

// ── (b) Non-search browse feed: bucketRequest carries the STRUCTURAL scope ──

test("BROWSE feed: bucketRequest carries the in-scope (connection, stream) targets the feed shows", async () => {
  const result = await assembleExplorerData({ connection: ["cin_ynab", "cin_chase"] }, chartDs(), "https://rs.test");

  assert.equal(result.fromSearch, false, "this is the browse lens, not search");
  const request = result.bucketRequest;
  assert.ok(request, "the chart request is computed over a non-search exhaustive feed");
  // Scoped to the SAME structural (connection, stream) targets the feed shows.
  assert.deepEqual(
    [...request.connections].sort(),
    ["cin_chase", "cin_ynab"],
    "bucketRequest is scoped to the feed's connection targets (structural filter passed)"
  );
  assert.deepEqual([...request.streams].sort(), ["transactions"], "bucketRequest carries the in-scope streams");
  assert.equal(request.fromSearch, false, "the request records the browse lens");
  assert.equal(request.descriptorKind, result.descriptor.kind, "the request carries the set-descriptor kind");
});

test("BROWSE feed: bucketRequest is computed on default complete_chronological browse even when manifests are unavailable", async () => {
  const result = await assembleExplorerData({ connection: ["cin_ynab", "cin_chase"] }, chartDs({ manifests: [] }), "https://rs.test");

  assert.equal(result.fromSearch, false);
  assert.equal(result.descriptor.kind, "complete_chronological");
  const request = result.bucketRequest;
  assert.ok(request, "default browse still computes the chart request without client manifest metadata");
  assert.deepEqual([...request.connections].sort(), ["cin_chase", "cin_ynab"]);
  assert.deepEqual([...request.streams].sort(), ["transactions"]);
});

test("CONNECTION-FILTERED feed: the bucketRequest scope NARROWS to the selected connection (matches the feed)", async () => {
  // Selecting only cin_ynab must scope the request to ynab too — the chart's bars
  // reconcile with the feed's structural scope (no all-corpus leak).
  const result = await assembleExplorerData({ connection: "cin_ynab" }, chartDs(), "https://rs.test");

  const request = result.bucketRequest;
  assert.ok(request, "request still computed on a structurally-filtered feed");
  assert.deepEqual(
    [...request.connections].sort(),
    ["cin_ynab"],
    "bucket scope NARROWS to the selected connection — never the all-corpus union"
  );
});

test("DATE-FILTERED feed: bucketRequest is computed and carries the window (kind stays non-relevance_bounded)", async () => {
  const source = chartDs();
  source.queryRecords = async () => ({ data: [], has_more: false, object: "list" });
  const result = await assembleExplorerData({ connection: "cin_ynab", since: "2026-06-01", until: "2026-06-10" }, source, "https://rs.test");
  const request = result.bucketRequest;
  assert.ok(request, "request computed on a date-filtered (filtered_exact) feed");
  assert.equal(request.since, "2026-06-01", "the request carries the since window");
  assert.equal(request.until, "2026-06-10", "the request carries the until window");
  assert.equal(request.defaultRange, false);
  assert.notEqual(result.descriptor.kind, "relevance_bounded");
});

// ── (a) SEARCH suppresses the chart — bucketRequest null, no inline call ──────

const SEARCH_HITS: SearchResultHit[] = [
  {
    connection_id: "cin_ynab",
    connector_id: "ynab",
    emitted_at: "2026-06-05T00:00:00Z",
    matched_fields: [],
    object: "search_result",
    record_key: "y-tx-1",
    stream: "transactions",
  },
];

test("SEARCH feed: the chart is SUPPRESSED (bucketRequest null) — no request can scope to the query", async () => {
  const inlineBucketCallCount = { value: 0 };
  const result = await assembleExplorerData(
    { q: "invoice" },
    chartDs({ inlineBucketCallCount, searchHits: SEARCH_HITS }),
    "https://rs.test"
  );

  assert.equal(result.fromSearch, true, "this exercises the SEARCH lens");
  assert.equal(result.bucketRequest, null, "chart suppressed during search (no honest time-distribution)");
  assert.equal(result.bucketSeries, null, "no series either");
  assert.equal(inlineBucketCallCount.value, 0, "the bucket aggregate is never fired during search");
});

test("NEGATIVE CONTROL: the SAME data source WITHOUT a query computes the bucketRequest", async () => {
  // Proves the suppression is caused by the SEARCH lens, not by a broken fixture:
  // dropping `q` (same ds shape) flips bucketRequest from null to a real request.
  const result = await assembleExplorerData({ connection: "cin_ynab" }, chartDs({ searchHits: SEARCH_HITS }), "https://rs.test");

  assert.equal(result.fromSearch, false);
  assert.ok(result.bucketRequest, "without a query the chart request is computed");
});

/** In-memory list fixture: ordinary date matching only; no server or account access. */
function calendarWindowSource(
  summaries: RefConnectorIdentitySummary[],
  manifests: ConnectorManifest[],
  days: string[],
  calls: unknown[],
): DashboardDataSource {
  return {
    ...chartDs({ manifests }),
    listConnectorSummaries: (async () => summaryListResponse(summaries)) as unknown as DashboardDataSource["listConnectorSummaries"],
    getStreamMetadata: async (_connectorId, name) => ({ name, object: "stream_metadata" }),
    queryRecords: async (_connectorId, stream, opts = {}) => {
      const range = opts.range?.occurred_at;
      calls.push(range);
      // The list fixture accepts the field's declared spelling, and returns its own window.
      const rows = days.filter(day => (!range?.gte || day >= String(range.gte)) && (!range?.lt || day < String(range.lt)));
      return { data: rows.map(day => ({ data: { occurred_at: day }, emitted_at: "2026-12-06T00:00:00Z", id: day, object: "record" as const, stream })), has_more: false, object: "list" };
    },
  };
}

const dateManifest = (connector_id: string, timed: string, untimed?: string, format = "date"): ConnectorManifest => ({
  connector_id,
  streams: [
    { name: timed, consent_time_field: "occurred_at", query: { range_filters: { occurred_at: ["gte", "lt"] } }, schema: { properties: { occurred_at: { type: "string", format } } } },
    ...(untimed ? [{ name: untimed }] : []),
  ],
} as ConnectorManifest);

for (const [timeZone, since, until] of [
  ["America/Los_Angeles", "2026-12-04T08:00:00Z", "2026-12-05T08:00:00Z"],
  ["Asia/Tokyo", "2026-12-03T15:00:00Z", "2026-12-04T15:00:00Z"],
  ["Asia/Tokyo", "2026-12-04", "2026-12-04"],
  ["Asia/Kolkata", "2026-12-03T18:30:00Z", "2026-12-04T18:30:00Z"],
] as const) test(`DATE-FILTERED calendar date remains written day in ${timeZone} ${since}`, async () => {
  const calls: unknown[] = [];
  const source = calendarWindowSource([makeSummary({ connection_id: "cin_ynab", connector_id: "ynab" })],
    [dateManifest("ynab", "transactions")], ["2026-12-03", "2026-12-04", "2026-12-05"], calls);
  const result = await assembleExplorerData({ connection: "cin_ynab", since, until }, source, "https://rs.test", undefined, timeZone);
  assert.deepEqual(calls, [{ gte: "2026-12-04", lt: "2026-12-05" }]);
  assert.deepEqual(result.feed.map(e => [e.recordId, e.displayAt]), [["2026-12-04", "2026-12-04"]]);
  assert.ok(!result.warnings.some(w => w.code === "time_range_cut"));
});

test("DATE-FILTERED instant field keeps original ISO bounds", async () => {
  const calls: unknown[] = [];
  const source = calendarWindowSource([makeSummary({ connection_id: "cin_ynab", connector_id: "ynab" })],
    [dateManifest("ynab", "transactions", undefined, "date-time")], ["2026-12-04T12:00:00.000Z"], calls);
  const result = await assembleExplorerData({ connection: "cin_ynab", since: "2026-12-04T08:00:00Z", until: "2026-12-05T08:00:00Z" }, source, "https://rs.test", undefined, "America/Los_Angeles");
  assert.deepEqual(calls, [{ gte: "2026-12-04T08:00:00.000Z", lt: "2026-12-05T08:00:00.000Z" }]);
  assert.deepEqual(result.feed.map(e => e.displayAt), ["2026-12-04T12:00:00.000Z"]);
});

test("DATE-FILTERED event declarations reach the list without a consent field", async () => {
  const summary = makeSummary({ connection_id: "cin_practice", connector_id: "practice", streams: ["entries"] });
  for (const property of [{ type: "string", format: "date", x_pdpp_role: "event-time" }]) {
    const calls: unknown[] = [];
    const manifest = { connector_id: "practice", streams: [{ name: "entries", query: { range_filters: { occurred_at: ["gte", "lt"] } }, schema: { properties: { occurred_at: property } } }] } as ConnectorManifest;
    const source = calendarWindowSource([summary], [manifest], ["2026-12-03", "2026-12-04", "2026-12-05"], calls);
    const result = await assembleExplorerData({ connection: "cin_practice", since: "2026-12-04", until: "2026-12-04" }, source, "https://rs.test");
    assert.deepEqual(calls, [{ gte: "2026-12-04", lt: "2026-12-05" }]);
    assert.deepEqual(result.feed.map(row => [row.recordId, row.displayAt]), [["2026-12-04", "2026-12-04"]]);
    assert.ok(!result.warnings.some(w => w.code === "time_range_undated_kinds"));
    assert.deepEqual(result.bucketRequest?.streams, ["entries"], "the chart counts the same kind");
  }
});

test("DATE-FILTERED declared time without source range support is not called undated", async () => {
  const summary = makeSummary({ connection_id: "cin_practice", connector_id: "practice", streams: ["entries"] });
  const manifest = { connector_id: "practice", streams: [{ name: "entries", schema: { properties: { occurred_at: { type: "string", x_pdpp_role: "event-time" } } } }] } as ConnectorManifest;
  const calls: unknown[] = [];
  const result = await assembleExplorerData({ connection: "cin_practice", since: "2026-12-04", until: "2026-12-04" }, calendarWindowSource([summary], [manifest], ["2026-12-04"], calls), "https://rs.test");
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(result.feed.map(row => row.recordId), ["2026-12-04"]);
  assert.ok(!result.warnings.some(w => w.code === "time_range_undated_kinds"));
  assert.ok(result.warnings.some(w => w.code === "time_range_unfilterable_kinds"));
});

test("DATE-FILTERED records are chosen by the date they show, not by another date the server can filter by", async () => {
  const summary = makeSummary({ connection_id: "cin_practice", connector_id: "practice", streams: ["entries"] });
  const manifest = { connector_id: "practice", streams: [{ name: "entries", consent_time_field: "started_at", query: { range_filters: { started_at: ["gte", "lt"] } }, schema: { properties: { occurred_at: { type: "string", x_pdpp_role: "event-time" }, started_at: { type: "string" } } } }] } as ConnectorManifest;
  const calls: unknown[] = [];
  const source = calendarWindowSource([summary], [manifest], ["2026-12-04", "2026-12-05"], calls);
  const result = await assembleExplorerData({ connection: "cin_practice", since: "2026-12-04", until: "2026-12-04" }, source, "https://rs.test");
  assert.deepEqual(calls, [undefined]);
  assert.deepEqual(result.feed.map(row => [row.recordId, row.displayAt]), [["2026-12-04", "2026-12-04"]]);
  assert.ok(result.warnings.some(w => w.code === "time_range_unfilterable_kinds"));
});

test("DATE-FILTERED untimed kinds are named and omitted from chart targets", async () => {
  const summary = makeSummary({ connection_id: "cin_ynab", connector_id: "ynab", streams: ["transactions", "notes"] });
  const source = calendarWindowSource([summary], [dateManifest("ynab", "transactions", "notes")], [], []);
  const params = { connection: "cin_ynab", since: "2026-12-04", until: "2026-12-05" };
  const result = await assembleExplorerData(params, source, "https://rs.test");
  assert.deepEqual(result.bucketRequest?.streams, ["transactions"]);
  assert.deepEqual(result.warnings.filter(w => w.code === "time_range_undated_kinds").map(w => w.message), ["Kinds of records without a time are not in this date range."]);
  const onlyNotes = await assembleExplorerData({ ...params, stream: "notes" }, source, "https://rs.test");
  assert.equal(onlyNotes.bucketRequest, null);
  assert.equal(onlyNotes.warnings.filter(w => w.code === "time_range_undated_kinds").length, 1);
  const excludedNotes = await assembleExplorerData({ ...params, xstream: "notes" }, source, "https://rs.test");
  assert.deepEqual(excludedNotes.bucketRequest?.streams, ["transactions"]);
  assert.ok(!excludedNotes.warnings.some(w => w.code === "time_range_undated_kinds"));
  const unfiltered = await assembleExplorerData({ connection: "cin_ynab" }, source, "https://rs.test");
  assert.deepEqual(unfiltered.bucketRequest?.streams, ["transactions", "notes"]);
  assert.ok(!unfiltered.warnings.some(w => w.code === "time_range_undated_kinds"));
});

test("DATE-FILTERED chart omits an unrepresentable mix of timed and untimed kinds", async () => {
  const source = calendarWindowSource([
    makeSummary({ connection_id: "cin_ynab", connector_id: "ynab", streams: ["transactions"] }),
    makeSummary({ connection_id: "cin_chase", connector_id: "chase", streams: ["transactions", "notes"] }),
  ], [dateManifest("ynab", "transactions"), dateManifest("chase", "notes", "transactions")], [], []);
  const result = await assembleExplorerData({ connection: ["cin_ynab", "cin_chase"], since: "2026-12-04", until: "2026-12-05" }, source, "https://rs.test");
  assert.equal(result.bucketRequest, null, "the chart endpoint's connection-by-stream product cannot represent this pair-specific scope");
  assert.equal(result.warnings.filter(w => w.code === "time_range_undated_kinds").length, 1);
});

test("a refused date read leaves the available rows and never claims an exact result", async () => {
  for (const allFailed of [false, true]) {
    const source = chartDs();
    source.queryRecords = async (id, stream) => {
      if (allFailed || id === "ynab") throw new Error("read failed (400)");
      return { data: [{ object: "record", id: "ok", data: { occurred_at: "2026-06-01" }, emitted_at: "2026-06-01T00:00:00Z", stream }], has_more: false, object: "list" };
    };
    const result = await assembleExplorerData({ since: "2026-06-01" }, source, "https://rs.test");
    assert.ok(result.warnings.some(w => w.code === "partial_fan_in_error"));
    assert.equal(result.bucketRequest, null);
    assert.equal(result.descriptor.completeness, "bounded_sample");
    assert.deepEqual(result.feed.map(row => row.recordId), allFailed ? [] : ["ok"]);
  }
});

test("an unreadable declaration only warns for the selected date sources", async () => {
  const source = {
    ...chartDs(),
    readConnectorManifests: async () => ({
      manifests: [timeManifest("chase", ["transactions"])], unreadableConnectorIds: ["ynab"],
    }),
    queryRecords: async () => ({ data: [], has_more: false, object: "list" as const }),
  };
  for (const connection of ["cin_ynab", "cin_chase", ""]) {
    const result = await assembleExplorerData({ connection, since: "2026-06-01" }, source, "https://rs.test");
    const unavailable = connection !== "cin_chase";
    assert.equal(result.warnings.some(w => w.code === "partial_fan_in_error"), unavailable, connection);
    assert.equal(result.descriptor.completeness === "bounded_sample", unavailable);
  }
});
