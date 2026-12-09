// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { buildExploreDemoData, type ExploreDemoState } from "./explore-demo-data.ts";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";
import {
  exploreCountLine,
  exploreDataSourceRows,
  exploreKindLabel,
  exploreRecordRow,
  exploreRowAccount,
  exploreSourceName,
  groupDateFallbackRuns,
  exploreResultsLine,
  exploreScopeWords,
  exploreRecordCalendarDate,
  exploreRecordMoment,
  exploreRecordTime,
  exploreRecordTitle,
  EXPLORE_EMPTY_MESSAGE,
  EXPLORE_FAILED_MESSAGE,
  EXPLORE_LOADING_MESSAGE,
} from "./explore-presentation.ts";

const SYSTEM_WORDS_RE = /\b(?:stream|connector|manifest|run|trace|grant|sample|cursor|coverage|verdict|fleet|projection|bearer|instance|reference server)\b|\[(?:const|undeclared)\]/i;

function entry(preview: ExplorerFeedEntry["preview"]): Pick<ExplorerFeedEntry, "preview" | "stream"> {
  return { preview, stream: "top_artists" };
}

test("Explore count says whether it is the full total or only the loaded page", () => {
  assert.equal(exploreCountLine({ exactTotal: 42, pageCount: 32 }), "42 records");
  assert.equal(exploreCountLine({ exactTotal: null, pageCount: 32 }), "Showing the newest 32");
});

test("Explore source kind labels are human names", () => {
  assert.equal(exploreKindLabel("top_artists"), "Top artists");
});

test("one data-source list keeps account toggles above their own kind toggles", () => {
  const connections: ExplorerConnectionFacet[] = [
    { connectionId: "account-a", connectorId: "spotify", displayName: "Music account", streams: ["top_artists"] },
    { connectionId: "account-b", connectorId: "spotify", displayName: "Family account", streams: ["top_artists"] },
  ];
  const groups: SourceStreamGroup[] = connections.map((connection, index) => ({
    connectionId: connection.connectionId,
    connectorId: connection.connectorId,
    displayName: connection.displayName,
    loadedTotal: index + 1,
    streams: [{ excluded: false, loadedCount: index + 1, selected: index === 1, stream: "top_artists" }],
  }));

  assert.deepEqual(
    exploreDataSourceRows(connections, groups).map((row) => ({
      account: row.connection.displayName,
      count: row.kinds[0]?.count,
      kind: row.kinds[0]?.label,
      selected: row.kinds[0]?.selected,
    })),
    [
      { account: "Music account", count: 1, kind: "Top artists", selected: false },
      { account: "Family account", count: 2, kind: "Top artists", selected: true },
    ]
  );
});

test("Explore titles use a declared title, else a record's own text, never the kind (round-6)", () => {
  assert.equal(exploreRecordTitle({ ...entry({ kind: "generic", title: "My title" }), language: "en-US", now: Date.UTC(2026, 11, 7) }), "My title");
  // A field that is not a title, subject, name or description is not promoted to a name.
  assert.equal(exploreRecordTitle({ ...entry({ kind: "generic", fields: [{ label: "Message", name: "body", value: "A readable sentence" }] }), language: "en-US", now: Date.UTC(2026, 11, 7) }), "Untitled record");
  assert.equal(exploreRecordTitle({ ...entry({ kind: "generic", fields: [{ label: "Is self", name: "is_self", value: "true" }, { label: "Count", name: "count", value: "145" }] }), language: "en-US", now: Date.UTC(2026, 11, 7) }), "Untitled record");
});

test("Explore titles skip raw lists and objects, whatever the field order", () => {
  const fields = [
    { label: "Followers", name: "followers", value: "1200" },
    { label: "Genres", name: "genres", value: '["pop","country pop"]' },
    { label: "Images", name: "images", value: '{"url":"https://example.test/a.jpg"}' },
    { label: "Name", name: "name", value: "Taylor Swift" },
  ];
  assert.equal(exploreRecordTitle({ ...entry({ kind: "generic", fields }), language: "en-US", now: Date.UTC(2026, 11, 7) }), "Taylor Swift");
  assert.equal(exploreRecordTitle({ ...entry({ kind: "generic", fields: fields.slice(0, 3) }), language: "en-US", now: Date.UTC(2026, 11, 7) }), "Untitled record");
});

test("Explore rows show one title, a human kind and data-source name, and a relative time", () => {
  const now = Date.UTC(2026, 10, 25, 18);
  const sourceEntry = {
    ...entry({ kind: "generic", title: "Demo order D-1048" }),
    connectionDisplayName: "Household archive",
    connectorId: "amazon",
    displayAt: "2026-11-25T15:00:00.000Z",
  } as ExplorerFeedEntry;

  assert.deepEqual(exploreRecordRow(sourceEntry, now, 0, "en-US"), {
    kind: "Top artists",
    source: "Household archive",
    time: "3 hours ago",
    title: "Demo order D-1048",
  });
  assert.equal(exploreRecordTime("2026-10-01T00:00:00.000Z", now, 0, "en-US"), "Oct 1");
});

test("Explore rejects impossible stored dates and keeps a written clock as written", () => {
  const zone = "America/Los_Angeles";
  const now = Date.parse("2026-03-09T12:00:00Z");
  const invalid = "2026-03-08T24:00:00-08:00";
  assert.equal(exploreRecordTime(invalid, now, zone, "en-US"), "");
  assert.equal(exploreRecordMoment(invalid, now, zone, "en-US"), "");
  assert.equal(exploreRecordCalendarDate(invalid, zone, "en-US", now), "");
  assert.equal(exploreRecordMoment(" 2026-03-08T02:30:00 ", now, zone, "en-US"), "Mar 8, 2:30 AM");
  assert.equal(exploreRecordTime("2026-03-08T02:30:00", now, zone, "en-US"), "Mar 8, 2:30 AM");
  assert.equal(exploreRecordTime("2026-03-09T11:58:25Z", now, zone, "en-US"), "1 minute ago");
});

test("Explore empty, loading and failed states use one plain sentence each", () => {
  // Explore repair P2: an empty state has one plain sentence.
  assert.equal(EXPLORE_EMPTY_MESSAGE, "No records match this view.");
  assert.equal(EXPLORE_LOADING_MESSAGE, "Loading records.");
  // Explore repair P2: the failed sentence and its Try again action are separate.
  assert.equal(EXPLORE_FAILED_MESSAGE, "Couldn’t load records.");
});

test("all Explore demo samples keep visible copy free of system words", () => {
  const states: ExploreDemoState[] = ["results", "empty", "failed", "many-sources", "untitled"];

  for (const state of states) {
    const data = buildExploreDemoData(state);
    const copy = [
      "Explore",
      "Any time",
      "Data sources",
      exploreCountLine({
        exactTotal: data.activitySummary?.total ?? null,
        pageCount: data.feed.length,
      }),
      ...data.connections.flatMap((connection) => [
        connection.displayName,
        ...connection.streams.map(exploreKindLabel),
      ]),
      ...data.feed.map((item) => Object.values(exploreRecordRow(item, Date.UTC(2026, 6, 1), 0, "en-US")).join(" · ")),
      ...data.upcoming.map((item) => Object.values(exploreRecordRow(item, Date.UTC(2026, 6, 1), 0, "en-US")).join(" · ")),
      ...data.warnings.map((warning) => warning.message),
      ...(state === "empty" ? [EXPLORE_EMPTY_MESSAGE] : []),
      ...(state === "failed" ? [EXPLORE_FAILED_MESSAGE] : []),
    ].join(" ");

    assert.doesNotMatch(copy, SYSTEM_WORDS_RE, `${state} sample includes system wording`);
  }
});

test("empty and failed Explore demos contain no record decorations", () => {
  for (const state of ["empty", "failed"] as const) {
    const data = buildExploreDemoData(state);
    // Explore repair P2: these states keep one sentence and their one useful action, without stale feed decoration.
    assert.equal(data.newSinceAnchor, 0);
    assert.equal(data.peek, null);
    assert.deepEqual(data.streamSeeAllLinks, []);
  }
});

// round-4.md: raw identifiers and empty-name placeholders must fall back to the kind.
test("record names reject placeholders, identifiers and field-name values", () => {
  for (const title of ["(no name)", "g-user_id", "550e8400-e29b-41d4-a716-446655440000"]) {
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "user_stats", displayAt: "2026-11-30T12:00:00Z", preview: {kind: "generic", title} }), "User stat from Nov 30");
  }
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "user", displayAt: "2026-11-30T12:00:00Z", preview: {kind: "generic", fields: [{name: "login", label: "Login", value: "login"}]}}), "User from Nov 30");
});

test("exploreScopeWords names the chosen kind and source in words", () => {
  const connections = [{ connectionId: "c1", displayName: "Gmail" }];
  const none = { connections, excludeConnectionIds: [], excludeStreams: [], selectedConnectionIds: [], selectedStreams: [] };
  assert.equal(exploreScopeWords(none), null);
  assert.equal(exploreScopeWords({ ...none, selectedStreams: ["message_bodies"], selectedConnectionIds: ["c1"] }), "Message bodies · Gmail");
  assert.equal(exploreScopeWords({ ...none, excludeStreams: ["labels"] }), "Not Labels");
});

test("exploreResultsLine never invents a total", () => {
  assert.equal(exploreResultsLine({ kind: "filtered_exact", total: 1 } as never, 1), "1 result");
  assert.equal(exploreResultsLine({ kind: "relevance_bounded", total: 40 } as never, 10), "Top 10 of 40 results");
  assert.equal(exploreResultsLine({ kind: "keyword_pageable", has_more: true } as never, 20), "20 or more results");
});

test("a row, a run of rows and a heading name their source as its source page does: the service when connected once, 'Service - Account' when connected more than once", () => {
  const now = Date.UTC(2026, 10, 25, 18);
  const row = (connectionDisplayName: string, connectionId: string) => ({
    ...entry(undefined),
    connectionDisplayName,
    connectionId,
    connectorId: "steam",
    displayAt: "2026-11-25T15:00:00.000Z",
    sourceName: "Steam",
  }) as ExplorerFeedEntry;
  // One account: the name the server worked out is the service name.
  assert.equal(exploreRecordRow(row("Steam", "cin_room"), now, 0, "en-US").source, "Steam");
  // Two accounts: the full name, not the service name that would leave the two rows looking alike.
  assert.equal(exploreRecordRow(row("Steam - Game room", "cin_room"), now, 0, "en-US").source, "Steam - Game room");
  assert.equal(exploreRecordRow(row("Steam - Lounge", "cin_lounge"), now, 0, "en-US").source, "Steam - Lounge");
  assert.equal(exploreSourceName({ connectionDisplayName: "Steam - Game room", sourceName: "Steam" }), "Steam - Game room");
  // No name worked out for the connection: the service's own name still reads, never an identifier.
  assert.equal(exploreSourceName({ connectionDisplayName: null, sourceName: "Steam" }), "Steam");
  assert.equal(exploreSourceName({ connectionDisplayName: null }), "Data source");
  // A row's second line names the connection only when its name tells it apart from its service.
  assert.equal(exploreRowAccount({ connectionDisplayName: "Steam", sourceName: "Steam" }), null);
  assert.equal(exploreRowAccount({ connectionDisplayName: "Steam - Game room", sourceName: "Steam" }), "Steam - Game room");
  assert.equal(exploreRowAccount({ connectionDisplayName: "Steam", sourceName: undefined }), null, "a record with no known connection shows no account");
  const run = groupDateFallbackRuns([row("Steam - Game room", "cin_room"), row("Steam - Game room", "cin_room")].map((item) => ({ ...item, displayAt: undefined })));
  assert.deepEqual(run.map((item) => ("label" in item ? item.label : "")), ["2 top artists from Steam - Game room"]);
});
