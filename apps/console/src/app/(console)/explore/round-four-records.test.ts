// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import type { DashboardDataSource } from "@pdpp/operator-ui/lib/data-source";
import { exploreRecordRow } from "./explore-presentation.ts";
import { RecordRow } from "../components/record-row.tsx";
import { homeRecordRows } from "../components/views/new-records.tsx";
Object.assign(globalThis, { React });
const root = new URL("../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/", import.meta.url);
const manifests = ["github", "chase", "steam"].map(key => JSON.parse(readFileSync(new URL(`${key}/manifest.json`, root), "utf8")));
const source = {listConnectorManifests: async () => manifests} as unknown as DashboardDataSource;
const record = (connector: string, stream: string, data: Record<string, unknown>) => ({
  connector_id: connector, connector_instance_id: connector, stream, data,
  record_key: stream, emitted_at: "2026-11-19T12:00:00Z", object: "timeline_record" as const,
});
test("round-4: shipped GitHub, Chase and Steam declarations determine names and Today eligibility", async () => {
  const entries = await presentTimelineRecords([
    record("github", "user", {id: "u1", login: "sam", name: null}),
    record("github", "user_stats", {id: "s1", user_id: "g-user_id", followers: 2}),
    record("chase", "balances", {id: "b1", ledger_balance_cents: 12345}),
    record("steam", "owned_games", {appid: 1, name: "Portal"}),
    record("steam", "profile", {steamid: "76561198000000001", personaname: "Sam Plays"}),
    record("steam", "steam_level", {steamid: "76561198000000001", player_level: 4}),
  ], [], source);
<<<<<<< HEAD
  assert.deepEqual(entries.map(entry => exploreRecordRow(entry, Date.UTC(2026, 11, 7), 0, "en-US").title), ["User from Nov 19", "User stat from Nov 19", "Balance from Nov 19", "Portal", "Sam Plays", "Steam level from Nov 19"]);
  // Chase declares neither currency nor a monetary presentation type; never guess dollars from the field name.
  assert.equal(entries[2]!.preview?.amountHasCurrency, false);
  assert.deepEqual(entries.map(entry => entry.hasNameOrAmountRole), [true, false, true, true, true, false]);
=======
  assert.deepEqual(entries.map(entry => exploreRecordRow(entry, Date.now(), 0).title), ["User from Nov 19, 2026", "User stat from Nov 19, 2026", "Balance from Nov 19, 2026", "Portal", "Sam Plays", "Steam level from Nov 19, 2026"]);
  // The shipped Chase balances stream declares a currency but no amount role, so its row shows no amount figure
  // and does not qualify by name or amount; never guess dollars from the field name.
  assert.equal(entries[2]!.preview?.amount, undefined);
  assert.deepEqual(entries.map(entry => entry.hasNameOrAmountRole), [true, false, false, true, true, false]);
>>>>>>> 16fcc11bc674afe308ef7bff468d9263e4b02825
  // This shipped Steam profile is undeclared and keeps Explore’s existing default row role.
  assert.deepEqual(homeRecordRows(entries, 0).map(row => row.entry.stream), ["user", "balances", "owned_games", "profile"]);
  const [, entry] = entries;
  assert.ok(entry);
  assert.equal(homeRecordRows([entry], 0).length, 0);
  const html = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US",entry: entries[0]!, now: Date.parse("2026-11-28T12:00:00Z"), underDayHeading: true, zone: 0}));
  assert.doesNotMatch(html, /days ago|no name|User ·/);
  assert.match(html, />User from Nov 19</);
});

test("round-4: the kind-link address restricts Explore to that source and kind", async () => {
  const { assembleExplorerData } = await import("@pdpp/operator-ui/explore/explore-data-assembler");
  const url = new URL("https://data.example/explore?connection=steam&stream=owned_games");
  let requestedStreams: readonly string[] | undefined;
  const records = [record("steam", "owned_games", {name: "Portal"}), record("steam", "profile", {personaname: "Sam"})];
  const ds = new Proxy({
    kind: "sandbox",
    supportsExploreTimelineDirection: async () => false,
    listConnectorManifests: async () => manifests,
    listConnectorSummaries: async () => ({object: "list", data: [{connection_id: "steam", connector_id: "steam", connector_instance_id: "steam", streams: ["owned_games", "profile"], membership_state: "complete"}], has_more: false}),
    listExploreTimeline: async (options: {streams?: readonly string[]}) => {
      requestedStreams = options.streams;
      return {object: "list", data: records.filter(record => !options.streams?.length || options.streams.includes(record.stream)), has_more: false, upcoming: [], upcoming_has_more: false, snapshot_at: "2026-11-28T12:00:00Z"};
    },
    isHybridRetrievalAdvertised: async () => false,
    isSemanticRetrievalAdvertised: async () => false,
  }, {get(target, key) { if (key === "then") return undefined; return target[key as keyof typeof target] ?? (async () => {throw new Error(`unused read: ${String(key)}`);}); }}) as unknown as DashboardDataSource;
  const view = await assembleExplorerData(Object.fromEntries(url.searchParams), ds, url.origin);
  assert.deepEqual(requestedStreams, ["owned_games"]);
  assert.deepEqual(view.feed.map(entry => entry.stream), ["owned_games"]);
});

test("round-4: figures require a declared monetary unit and retain tabular styling", () => {
  const entry = {connectorId: "source", connectionId: "source", connectionDisplayName: "Source", stream: "balances", recordId: "one", displayAt: "", emittedAt: "", displayIsSemantic: false};
  for (const currency of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US",entry: {...entry, preview: {kind: "money", amount: "$12.34", amountHasCurrency: currency}}, now: 0, zone: 0}));
    assert.equal(html.includes('class="rr-g-record-figure"'), currency);
    assert.equal(html.includes("$12.34"), currency);
  }
});

test("round-4: a manifest's singular summary noun names only its declared stream", async () => {
  const manifest = {...manifests[2], mobile: {pageshim: {summary: {stream: "owned_games", singular: "game"}}}};
  const entries = await presentTimelineRecords([record("steam", "owned_games", {id: "1"}), record("steam", "profile", {steamid: "1"})], [], {listConnectorManifests: async () => [manifest]} as unknown as DashboardDataSource);
  assert.equal(exploreRecordRow(entries[0]!, Date.UTC(2026, 11, 7), 0, "en-US").title, "Game from Nov 19");
  assert.equal(exploreRecordRow(entries[1]!, Date.UTC(2026, 11, 7), 0, "en-US").title, "Profile from Nov 19");
  const html = renderToStaticMarkup(React.createElement(RecordRow, { language: "en-US",entry: entries[0]!, now: 0, zone: 0}));
  assert.doesNotMatch(html, /Owned games ·/);
});
