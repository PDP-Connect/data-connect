// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A date window in Explore asks the data source for that window. It used to fetch each stream's newest 50 records
 * with no window and drop the ones outside it afterwards, so a window older than those 50 listed nothing while the
 * chart above it counted records. These tests pin the two honest outcomes: the window's records are listed, or the
 * page says the window was cut short. A stream the window could not be searched in never reads as "no records".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { ListResponse, RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type { ConnectorManifest, RecordsPage } from "../lib/rs-client.ts";
import { assembleExplorerData } from "./explore-data-assembler.ts";

const FIELD = "occurred_at";
const WINDOW = { since: "2026-12-04T08:00:00.000Z", until: "2026-12-05T08:00:00.000Z" } as const;
const notStubbed = () => Promise.reject(new Error("not stubbed"));

interface FakeRecord {
  at: string;
  id: string;
}

/** `count` records newer than the window (one a minute from Dec 6) and `inside` records inside it. */
function recordsAround(newer: number, inside: number): FakeRecord[] {
  const out: FakeRecord[] = [];
  for (let index = 0; index < newer; index += 1) {
    out.push({ at: new Date(Date.parse("2026-12-06T00:00:00.000Z") + index * 60_000).toISOString(), id: `newer-${index}` });
  }
  for (let index = 0; index < inside; index += 1) {
    out.push({ at: new Date(Date.parse("2026-12-04T12:00:00.000Z") + index * 60_000).toISOString(), id: `inside-${index}` });
  }
  // Newest first, as the source orders its pages.
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

interface QueryCall {
  cursor?: string;
  range?: { field: string; gte?: string; lt?: string };
}

function dataSource(opts: {
  calls: QueryCall[];
  declareRange: boolean;
  records: FakeRecord[];
}): DashboardDataSource {
  const summary: RefConnectorIdentitySummary = {
    connection_id: "cin_mail",
    connector_display_name: "Mail",
    connector_id: "mail",
    connector_instance_id: "cin_mail",
    display_name: "Mail",
    membership_state: "complete",
    streams: ["messages"],
  };
  const manifest = {
    connector_id: "mail",
    streams: [
      {
        consent_time_field: FIELD,
        name: "messages",
        ...(opts.declareRange ? { query: { range_filters: { [FIELD]: ["gte", "gt", "lte", "lt"] } } } : {}),
      },
    ],
  } as unknown as ConnectorManifest;
  return {
    aggregateRecordsByTime: notStubbed,
    getConnectorOverview: notStubbed,
    getDatasetSummary: notStubbed,
    getDeploymentDiagnostics: notStubbed,
    getGrantTimeline: notStubbed,
    getRecord: notStubbed,
    getRunTimeline: notStubbed,
    getStreamMetadata: (_connectorId: string, stream: string) => Promise.resolve({ name: stream, object: "stream_metadata" }),
    getTraceTimeline: notStubbed,
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "sandbox" as const,
    listConnectorManifests: async () => [manifest],
    listConnectorSummaries: (async () => ({
      data: [summary],
      has_more: false,
      object: "list",
    })) as unknown as DashboardDataSource["listConnectorSummaries"],
    listExploreRecordBuckets: notStubbed,
    listExploreTimeline: notStubbed,
    listGrants: notStubbed,
    listPendingApprovals: notStubbed,
    listRuns: notStubbed,
    listStreams: notStubbed,
    listTraces: notStubbed,
    queryRecords: (_connectorId: string, _stream: string, queryOpts?: Record<string, unknown>) => {
      const call = {
        ...(typeof queryOpts?.cursor === "string" ? { cursor: queryOpts.cursor } : {}),
        ...(queryOpts?.range ? { range: queryOpts.range as QueryCall["range"] } : {}),
      };
      opts.calls.push(call);
      // The source honours a range filter when it is sent; otherwise it hands back the newest records.
      const range = call.range;
      const matching = opts.records.filter((record) => {
        const ms = Date.parse(record.at);
        return !range || ((range.gte === undefined || ms >= Date.parse(range.gte)) && (range.lt === undefined || ms < Date.parse(range.lt)));
      });
      const limit = typeof queryOpts?.limit === "number" ? queryOpts.limit : 50;
      const start = call.cursor ? Number(call.cursor) : 0;
      const slice = matching.slice(start, start + limit);
      const more = start + limit < matching.length;
      return Promise.resolve({
        data: slice.map((record) => ({
          data: { [FIELD]: record.at },
          emitted_at: record.at,
          id: record.id,
          object: "record" as const,
          stream: "messages",
        })),
        has_more: more,
        ...(more ? { next_cursor: String(start + limit) } : {}),
        object: "list",
      } satisfies RecordsPage);
    },
    refSearch: notStubbed,
    searchRecordsHybrid: notStubbed,
    searchRecordsLexical: notStubbed,
    searchRecordsSemantic: notStubbed,
  } as unknown as DashboardDataSource;
}

test("a window older than the newest 50 records still lists the records inside it", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(120, 3) }),
    "https://rs.test"
  );
  assert.equal(result.lens, "time_range");
  assert.deepEqual(result.feed.map((entry) => entry.recordId).sort(), ["inside-0", "inside-1", "inside-2"]);
  // The window went to the source as a range on the stream's time field, [since, until).
  assert.deepEqual(calls[0]?.range, { field: FIELD, gte: WINDOW.since, lt: WINDOW.until });
  assert.equal(result.warnings.some((warning) => warning.code === "time_range_cut"), false);
});

test("a window with more records than one page is paged, and every record in it is listed", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(10, 120) }),
    "https://rs.test"
  );
  assert.equal(result.feed.length, 120);
  assert.ok(calls.length >= 3, "the window was read page by page");
  assert.equal(result.warnings.some((warning) => warning.code === "time_range_cut"), false);
});

test("a window too big for the per-source cap says it was cut short", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: true, records: recordsAround(0, 900) }),
    "https://rs.test"
  );
  assert.ok(result.feed.length > 0);
  assert.ok(result.feed.length < 900);
  const cut = result.warnings.find((warning) => warning.code === "time_range_cut");
  assert.ok(cut, "the page is told the window was cut");
  assert.match(cut.message, /Mail/);
});

test("a source that cannot filter by date and holds more than one page never reads as 'no records'", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { ...WINDOW },
    dataSource({ calls, declareRange: false, records: recordsAround(120, 3) }),
    "https://rs.test"
  );
  // Only the newest 50 could be read, none in the window: the answer is "could not search it all", not "none".
  assert.equal(calls[0]?.range, undefined);
  assert.equal(result.feed.length, 0);
  assert.ok(
    result.warnings.some((warning) => warning.code === "time_range_cut"),
    "an empty list from a cut read carries the cut notice"
  );
});

test("a date that is not on the calendar is dropped from the window, never rolled into the next month", async () => {
  const calls: QueryCall[] = [];
  const result = await assembleExplorerData(
    { since: "2026-02-30", until: "2026-13-01" },
    {
      ...dataSource({ calls, declareRange: true, records: recordsAround(0, 3) }),
      listExploreTimeline: async () =>
        ({
          data: [],
          has_more: false,
          new_since_snapshot: 0,
          next_cursor: null,
          object: "list",
          snapshot_at: "2026-12-05T00:00:00Z",
          upcoming: [],
          upcoming_has_more: false,
          upcoming_next_cursor: null,
          upcoming_total: 0,
        }) as never,
    },
    "https://rs.test"
  );
  assert.equal(result.since, "");
  assert.equal(result.until, "");
  assert.equal(result.lens, "recent");
  assert.equal(calls.length, 0, "no window was sent to any source");
});
