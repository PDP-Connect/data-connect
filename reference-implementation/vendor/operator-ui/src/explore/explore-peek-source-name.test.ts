// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { ExploreTimelinePage, ExploreTimelineRecord, RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import type { ConnectorManifest, RecordsPage, StreamMetadata } from "../lib/rs-client.ts";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import { assembleExplorerData, buildPeek } from "./explore-data-assembler.ts";

const dataSource = {
  getRecord: async () => ({ data: { name: "Portal" }, emitted_at: "2026-12-01T00:00:00Z", id: "r1" }),
  getStreamMetadata: async () => ({ consent_time_field: null, cursor_field: null }),
} as never;

const summary = (id: string, label: string): RefConnectorIdentitySummary => ({
  connection_account_label: label,
  connection_id: id,
  connector_display_name: "Steam",
  connector_id: "steam",
  connector_instance_id: id,
  display_name: "Steam",
  membership_state: "complete",
  streams: ["owned_games"],
});

const peekOf = (connectionId: string) => explorerPeekParam({ connectionId, connectorId: "steam", recordId: "r1", stream: "owned_games" });

test("the inspector names its source as the lists do: the service when connected once, the full name when connected more than once", async () => {
  const room = summary("cin_room", "Game room");
  const lounge = summary("cin_lounge", "Lounge");
  const once = await buildPeek(peekOf("cin_room"), new Map([[room.connection_id, room]]), dataSource, "http://rs");
  assert.equal(once?.connectionSourceName, "Steam");
  assert.equal(once?.connectionServiceName, "Steam");
  const twice = await buildPeek(peekOf("cin_room"), new Map([[room.connection_id, room], [lounge.connection_id, lounge]]), dataSource, "http://rs");
  assert.equal(twice?.connectionSourceName, "Steam · Game room");
  assert.equal(twice?.connectionServiceName, "Steam");
});

// ── The facets and the feed rows read the same name ──

const notStubbed = () => Promise.reject(new Error("not stubbed"));

const steam = (id: string, label: string, extra: Partial<RefConnectorIdentitySummary> = {}): RefConnectorIdentitySummary => ({ ...summary(id, label), ...extra });

const gameRecord = (connectionId: string, key: string, day: number): ExploreTimelineRecord => ({
  connector_id: "steam",
  connector_instance_id: connectionId,
  data: { name: key },
  emitted_at: `2026-06-0${day}T00:00:00Z`,
  object: "timeline_record" as const,
  record_key: key,
  stream: "owned_games",
}) as ExploreTimelineRecord;

/** A data source whose connection inventory is `pages` (one list response per request, in order) and whose feed is `records`. */
function sourceOf(pages: Array<{ data: RefConnectorIdentitySummary[]; has_more: boolean; next_cursor?: string | null }>, records: ExploreTimelineRecord[], timelineCalls: unknown[] = []): DashboardDataSource {
  const queue = [...pages];
  return {
    aggregateRecordsByTime: notStubbed,
    getConnectorOverview: notStubbed,
    getDatasetSummary: notStubbed,
    getDeploymentDiagnostics: notStubbed,
    getGrantTimeline: () => Promise.resolve(null),
    getRecord: notStubbed,
    getRunTimeline: () => Promise.resolve(null),
    getStreamMetadata: (_c: string, stream: string): Promise<StreamMetadata> => Promise.resolve({ field_capabilities: {}, name: stream, object: "stream_metadata" }),
    getTraceTimeline: () => Promise.resolve(null),
    isHybridRetrievalAdvertised: () => Promise.resolve(false),
    isSemanticRetrievalAdvertised: () => Promise.resolve(false),
    kind: "live",
    listConnectorManifests: () => Promise.resolve([{ connector_id: "steam", streams: [{ name: "owned_games" }] } as ConnectorManifest]),
    listConnectorSummaries: (() => Promise.resolve({ ...(queue.shift() ?? { data: [], has_more: false }), object: "list" as const })) as DashboardDataSource["listConnectorSummaries"],
    listExploreRecordBuckets: notStubbed,
    listExploreTimeline: (options: unknown): Promise<ExploreTimelinePage> => {
      timelineCalls.push(options);
      return Promise.resolve({ data: records, has_more: false, new_since_snapshot: 0, next_cursor: null, object: "list", snapshot_at: "2026-12-31T00:00:00Z" });
    },
    listGrants: () => Promise.resolve({ data: [], has_more: false, object: "list" as const }),
    listPendingApprovals: () => Promise.resolve({ data: [], has_more: false, object: "list" as const }),
    listRuns: () => Promise.resolve({ data: [], has_more: false, object: "list" as const }),
    listStreams: () => Promise.resolve([]),
    listTraces: () => Promise.resolve({ data: [], has_more: false, object: "list" as const }),
    queryRecords: (): Promise<RecordsPage> => Promise.resolve({ data: [], has_more: false, object: "list" }),
    refSearch: () => Promise.resolve({ exact: null, grants: [], object: "search_result" as const, runs: [], traces: [] }),
    searchRecordsHybrid: notStubbed,
    searchRecordsLexical: notStubbed,
    searchRecordsSemantic: notStubbed,
  } satisfies DashboardDataSource;
}

const namesOf = async (inventory: RefConnectorIdentitySummary[], more = false, timelineCalls: unknown[] = []) => {
  const records = inventory.map((row, index) => gameRecord(row.connection_id, `game-${index}`, index + 1));
  const data = await assembleExplorerData({}, sourceOf([{ data: inventory, has_more: more, next_cursor: more ? "c1" : null }], records, timelineCalls), "http://rs");
  return {
    facets: data.connections.map((facet) => [facet.connectionId, facet.displayName]),
    rows: data.feed.map((entry) => [entry.connectionId, entry.connectionDisplayName]),
  };
};

test("one connected account: the facet and its feed row carry the service name", async () => {
  const { facets, rows } = await namesOf([steam("cin_room", "Game room")]);
  assert.deepEqual(facets, [["cin_room", "Steam"]]);
  assert.deepEqual(rows, [["cin_room", "Steam"]]);
});

test("two or three connected accounts: every facet and every row carries 'Service - Account', and the ids that key links and filters stay put", async () => {
  const two = await namesOf([steam("cin_room", "Game room"), steam("cin_lounge", "Lounge")]);
  assert.deepEqual(two.facets, [["cin_room", "Steam · Game room"], ["cin_lounge", "Steam · Lounge"]].sort((a, b) => (a[1] ?? "").localeCompare(b[1] ?? "")));
  assert.deepEqual(new Map(two.rows), new Map([["cin_room", "Steam · Game room"], ["cin_lounge", "Steam · Lounge"]]));
  const three = await namesOf([steam("cin_room", "Game room"), steam("cin_lounge", "Lounge"), steam("cin_attic", "Attic")]);
  assert.deepEqual(new Map(three.rows), new Map([["cin_room", "Steam · Game room"], ["cin_lounge", "Steam · Lounge"], ["cin_attic", "Steam · Attic"]]));
  assert.deepEqual(new Map(three.facets), new Map(three.rows));
});

test("an explicit account label wins over the saved name when the service is connected twice", async () => {
  const { rows } = await namesOf([steam("cin_room", "Game room", { display_name: "Steam - old nickname" }), steam("cin_lounge", "Lounge")]);
  assert.equal(new Map(rows).get("cin_room"), "Steam · Game room");
});

test("another service's connections do not make this service look doubled", async () => {
  const chase = { ...steam("cin_chase", "Joint"), connector_display_name: "Chase", connector_id: "chase", display_name: "Chase" };
  const { facets } = await namesOf([steam("cin_room", "Game room"), chase]);
  assert.equal(new Map(facets).get("cin_room"), "Steam");
  assert.equal(new Map(facets).get("cin_chase"), "Chase");
});

test("a partly loaded inventory never claims one account when the rest are unread: a lone connection keeps its saved name, two seen are already two", async () => {
  const lone = await namesOf([steam("cin_room", "Game room", { display_name: "Game room" })], true);
  assert.deepEqual(lone.rows, [["cin_room", "Game room"]]);
  const seenTwice = await namesOf([steam("cin_room", "Game room"), steam("cin_lounge", "Lounge")], true);
  assert.deepEqual(new Map(seenTwice.rows), new Map([["cin_room", "Steam · Game room"], ["cin_lounge", "Steam · Lounge"]]));
});

test("unnamed connections: a lone one is the service alone, two are told apart by the day each was added, on facets and rows alike", async () => {
  const unnamed = (id: string, addedAt: string): RefConnectorIdentitySummary => {
    const row = { ...steam(id, ""), connection_added_at: addedAt, display_name: "Steam" };
    // An unnamed connection carries no account label at all, not an empty one.
    delete (row as Partial<typeof row>).connection_account_label;
    return row;
  };
  const lone = await namesOf([unnamed("cin_a", "2026-12-09T12:00:00Z")]);
  assert.deepEqual(lone.facets, [["cin_a", "Steam"]]);
  assert.deepEqual(lone.rows, [["cin_a", "Steam"]]);
  const two = await namesOf([unnamed("cin_a", "2026-12-09T12:00:00Z"), unnamed("cin_b", "2026-11-03T12:00:00Z")]);
  assert.deepEqual(new Map(two.rows), new Map([["cin_a", "Steam · added Dec 9"], ["cin_b", "Steam · added Nov 3"]]));
  assert.deepEqual(new Map(two.facets), new Map(two.rows));
});

test("naming changes no request: the feed is asked for the same records whatever the names are", async () => {
  const once: unknown[] = [];
  const twice: unknown[] = [];
  await namesOf([steam("cin_room", "Game room")], false, once);
  await namesOf([steam("cin_room", "Game room"), steam("cin_lounge", "Lounge")], false, twice);
  assert.deepEqual(once, twice);
});
