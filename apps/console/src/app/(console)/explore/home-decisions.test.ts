// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { homeRecordRows, NewRecords } from "../components/views/new-records.tsx";

test("Today uses each record's resolved date", async () => {
  const streams = [
    {name: "dated", display: {feed_role: "row"}, consent_time_field: "acted_at", schema: {properties: {acted_at: {type: "string", x_pdpp_role: "event-time"}}}},
    {name: "fallback", display: {feed_role: "row"}},
    {name: "published", display: {feed_role: "row"}, consent_time_field: "published_at", schema: {properties: {published_at: {type: "string"}}}},
    {name: "collision", display: {feed_role: "row"}, consent_time_field: "published_at", schema: {properties: {acted_at: {type: "string", x_pdpp_role: "event-time"}, published_at: {type: "string"}}}},
  ];
  const records = streams.map(({name}) => ({connector_id: "test", connector_instance_id: "test", stream: name, data: {acted_at: "2026-11-28T12:00:00Z", published_at: "2026-11-28T12:00:00Z"}, record_key: name, emitted_at: "2026-11-28T12:00:00Z", object: "timeline_record" as const}));
  const entries = await presentTimelineRecords(records, [], {listConnectorManifests: async () => [{connector_id: "test", streams}]} as never);
  assert.deepEqual(homeRecordRows(entries, 0).map(({entry}) => entry.stream), ["dated", "fallback"]);
});

test("Today hides only opted-out connection and kind pairs, and shows them again when enabled", () => {
  const entries = [
    { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" },
    { connectionId: "two", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T11:00:00Z", object: "timeline_record", recordId: "b", preview: {}, source: "mail" },
  ] as never[];
  const hidden = [{ connectionId: "one", stream: "messages" }];
  assert.deepEqual(homeRecordRows(entries, 0, hidden).map(({ entry }) => entry.connectionId), ["two"]);
  assert.equal(homeRecordRows(entries, 0, []).length, 2);
  assert.equal(homeRecordRows(entries, 0, hidden).length, 1);
  assert.equal(homeRecordRows([], 0, hidden).length, 0);
});

test("Today keeps the two empty lines for no records and records that are all hidden", () => {
  const entry = { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" } as never;
  const render = (entries: never[], hiddenKinds: { connectionId: string; stream: string }[]) => renderToStaticMarkup(createElement(NewRecords, { entries, failed: false, hiddenKinds, now: Date.parse("2026-11-28T12:00:00Z"), timezoneOffset: 0 }));
  assert.match(render([], []), /Your newest records will appear here\./);
  assert.match(render([entry], [{ connectionId: "one", stream: "messages" }]), /Nothing new to show today\./);
});
