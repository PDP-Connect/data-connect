// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import type { ExplorerConnectionFacet } from "@pdpp/operator-ui/components/views/records-explorer-view";
import { buildExploreDemoData, type ExploreDemoState } from "./explore-demo-data.ts";
import type { SourceStreamGroup } from "./explore-facet-groups.ts";
import {
  exploreCountLine,
  exploreDataSourceRows,
  declaredKindLabels,
  exploreKindFacetCount,
  exploreKindLabel,
  exploreRecordRow,
  ROW_TITLE_MAX_CHARS,
  groupDateFallbackRuns,
  kindLabeler,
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
  assert.equal(exploreRecordTime("2026-10-01T00:00:00.000Z", now, 0, "en-US"), "Oct\u00a01");
});

test("the shared row takes a longer title up to its bound, and only that row", () => {
  const now = Date.UTC(2026, 10, 25, 18);
  const words = "Try mint in its own pot because it spreads ".repeat(30).trim();
  const base = { connectionDisplayName: "Garden notes", connectorId: "notes", displayAt: "2026-11-25T15:00:00.000Z", stream: "messages" };
  const row = { ...base, preview: { kind: "generic", title: `${words.slice(0, 119)}…`, rowTitle: words.slice(0, 399) + "…" } } as ExplorerFeedEntry;
  // Callers that do not ask for the long title (Ask, the record sheet) keep the compact cut.
  assert.equal(exploreRecordRow(row, now, 0, "en-US").title.length, 120);
  const long = exploreRecordRow(row, now, 0, "en-US", ROW_TITLE_MAX_CHARS).title;
  assert.ok(long.length <= ROW_TITLE_MAX_CHARS && long.length > 300);
  // A parent title over the bound is cut at the bound, never passed whole.
  const parent = { ...base, preview: { kind: "generic" }, parentFacts: { title: words } } as unknown as ExplorerFeedEntry;
  assert.ok(exploreRecordRow(parent, now, 0, "en-US", ROW_TITLE_MAX_CHARS).title.length <= ROW_TITLE_MAX_CHARS);
});

test("a longer text with a link past the compact cut still names the row from the compact text", () => {
  const now = Date.UTC(2026, 10, 25, 18);
  const lead = "Notes on moving the herbs to the sunny side of the garden before the frost comes in next week";
  const base = { connectionDisplayName: "Garden notes", connectorId: "notes", displayAt: "2026-11-25T15:00:00.000Z", stream: "messages" };
  const field = { ...base, preview: { kind: "generic", fields: [{ name: "description", value: lead }],
    rowTitleFields: { description: `${lead} and see https://example.com/frost for the dates` } } } as unknown as ExplorerFeedEntry;
  assert.equal(exploreRecordRow(field, now, 0, "en-US", ROW_TITLE_MAX_CHARS).title, lead);
  const body = { ...base, preview: { kind: "generic", body: lead,
    rowBodyFirstLine: `${lead} and see https://example.com/frost for the dates` } } as unknown as ExplorerFeedEntry;
  assert.equal(exploreRecordRow(body, now, 0, "en-US", ROW_TITLE_MAX_CHARS).title, lead);
  // A declared rowTitle that screening rejects (here, only a link past the compact cut)
  // falls back to the compact title instead of naming the row with the link.
  const named = { ...base, preview: { kind: "generic", title: lead,
    rowTitle: "https://example.com/frost/dates/for/the/garden" } } as unknown as ExplorerFeedEntry;
  assert.equal(exploreRecordRow(named, now, 0, "en-US", ROW_TITLE_MAX_CHARS).title, lead);
});

test("Explore rejects impossible stored dates and keeps a written clock as written", () => {
  const zone = "America/Los_Angeles";
  const now = Date.parse("2026-03-09T12:00:00Z");
  const invalid = "2026-03-08T24:00:00-08:00";
  assert.equal(exploreRecordTime(invalid, now, zone, "en-US"), "");
  assert.equal(exploreRecordMoment(invalid, now, zone, "en-US"), "");
  assert.equal(exploreRecordCalendarDate(invalid, zone, "en-US", now), "");
  assert.equal(exploreRecordMoment(" 2026-03-08T02:30:00 ", now, zone, "en-US"), "Mar\u00a08, 2:30\u00a0AM");
  assert.equal(exploreRecordTime("2026-03-08T02:30:00", now, zone, "en-US"), "Mar\u00a08, 2:30\u00a0AM");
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
        ...connection.streams.map((stream) => exploreKindLabel(stream)),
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
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "user_stats", displayAt: "2026-11-30T12:00:00Z", preview: {kind: "generic", title} }), "User stat from Nov\u00a030");
  }
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), stream: "user", displayAt: "2026-11-30T12:00:00Z", preview: {kind: "generic", fields: [{name: "login", label: "Login", value: "login"}]}}), "User from Nov\u00a030");
});

test("exploreScopeWords names the chosen kind and source in words", () => {
  const connections = [{ connectionId: "c1", displayName: "Gmail", streams: ["message_bodies", "labels"] }];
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

// The real shipped Gmail manifest: `message_bodies` is declared "The text of your emails".
const gmailManifest = JSON.parse(
  readFileSync(new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8")
) as { streams: Array<{ name: string; display?: { label?: string } }> };
const gmailLabels = declaredKindLabels(gmailManifest.streams);
const gmail: ExplorerConnectionFacet = { connectionId: "g1", connectorId: "gmail", displayName: "Gmail", streamLabels: gmailLabels, streams: ["message_bodies", "messages"] };

test("a kind reads its manifest's declared label in the sidebar, and the filter key stays the stream name", () => {
  assert.equal(gmailLabels.message_bodies, "The text of your emails");
  const groups: SourceStreamGroup[] = [{ connectionId: "g1", connectorId: "gmail", displayName: "Gmail", loadedTotal: 5, streams: [
    { excluded: false, loadedCount: 3, selected: true, stream: "message_bodies" },
    { excluded: false, loadedCount: 2, selected: false, stream: "messages" },
  ] }];
  const kinds = exploreDataSourceRows([gmail], groups)[0]?.kinds ?? [];
  assert.deepEqual(kinds.map((kind) => [kind.stream, kind.label]), [["message_bodies", "The text of your emails"], ["messages", "Your messages"]]);
});

test("the chosen-kind heading and the filter chips use the same declared label, and a kind with none keeps the plain-word fallback", () => {
  const none = { connections: [gmail], excludeConnectionIds: [], excludeStreams: [], selectedConnectionIds: ["g1"], selectedStreams: ["message_bodies"] };
  assert.equal(exploreScopeWords(none), "The text of your emails · Gmail");
  assert.equal(kindLabeler([gmail])("message_bodies", "g1"), "The text of your emails");
  assert.equal(kindLabeler([gmail])("unknown_kind", "g1"), "Unknown kind");
  // Two sources that both own `messages` with different labels: no connection means no guess.
  const other: ExplorerConnectionFacet = { connectionId: "s1", connectorId: "slack", displayName: "Slack", streamLabels: { messages: "Chat messages" }, streams: ["messages"] };
  assert.equal(kindLabeler([gmail, other])("messages"), "Messages");
  assert.equal(kindLabeler([gmail, other])("messages", "s1"), "Chat messages");
});

test("a kind uses a shared declaration only across accounts that actually contain it", () => {
  const unrelated: ExplorerConnectionFacet = { connectionId: "s1", connectorId: "fixture", displayName: "Other account", streams: ["messages"] };
  const input = { connections: [gmail, unrelated], excludeConnectionIds: [], excludeStreams: [], selectedConnectionIds: [], selectedStreams: ["message_bodies"] };
  assert.equal(kindLabeler(input.connections)("message_bodies"), "The text of your emails");
  assert.equal(exploreScopeWords(input), "The text of your emails");
  const unlabeled = { ...unrelated, streams: ["message_bodies"] };
  assert.equal(kindLabeler([gmail, unlabeled])("message_bodies"), "Message bodies");
  const agrees = { ...unlabeled, streamLabels: { message_bodies: "The text of your emails" } };
  assert.equal(kindLabeler([gmail, agrees])("message_bodies"), "The text of your emails");
});

test("date-fallback runs use the shared mid-sentence casing without flattening the declared name", () => {
  const rows = [1, 2].map((id) => ({
    connectionId: "same-account", connectorId: "fixture", displayAt: "2026-06-19", recordId: String(id),
    sourceName: "Fixture source", stream: "activity",
  }));
  assert.deepEqual(groupDateFallbackRuns(rows, undefined, "en-GB", undefined, () => "Your API events on Device X"), [
    { label: "2 API events on Device X from Fixture source", run: rows },
  ]);
});

test("the chosen kind's sidebar number is the heading's exact total; a total that is not known says so", () => {
  assert.equal(exploreKindFacetCount({ loaded: 32, total: 1500, language: "en-US" }), "1,500");
  assert.equal(exploreKindFacetCount({ loaded: 32, total: 1500, language: "de-DE" }), "1.500");
  assert.equal(exploreKindFacetCount({ loaded: 32, total: null, language: "en-US" }), "32 so far");
  assert.equal(exploreKindFacetCount({ loaded: 0, total: null, language: "en-US" }), null);
});
