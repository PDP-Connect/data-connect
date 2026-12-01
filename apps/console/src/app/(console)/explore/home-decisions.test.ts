// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { homeRecordRows } from "../components/views/new-records.tsx";
import { isMixedFeedRow } from "./explore-presentation.ts";

test("declared sensitive kinds need explicit selection; Today requires the action date", async () => {
  const streams = [
    {name: "private", display: {feed_role: "row", sensitive: true}, consent_time_field: "acted_at", schema: {properties: {acted_at: {type: "string", x_pdpp_role: "event-time"}}}},
    {name: "dated", display: {feed_role: "row"}, consent_time_field: "acted_at", schema: {properties: {acted_at: {type: "string", x_pdpp_role: "event-time"}}}},
    {name: "fallback", display: {feed_role: "row"}},
    {name: "published", display: {feed_role: "row"}, consent_time_field: "published_at", schema: {properties: {published_at: {type: "string"}}}},
    {name: "collision", display: {feed_role: "row"}, consent_time_field: "published_at", schema: {properties: {acted_at: {type: "string", x_pdpp_role: "event-time"}, published_at: {type: "string"}}}},
  ];
  const records = streams.map(({name}) => ({connector_id: "test", connector_instance_id: "test", stream: name, data: {acted_at: "2026-11-28T12:00:00Z", published_at: "2026-11-28T12:00:00Z"}, record_key: name, emitted_at: "2026-11-28T12:00:00Z", object: "timeline_record" as const}));
  const entries = await presentTimelineRecords(records, [], {listConnectorManifests: async () => [{connector_id: "test", streams}]} as never);
  const sensitive = entries[0]!;
  assert.equal(isMixedFeedRow(sensitive), false);
  assert.equal(isMixedFeedRow(sensitive, ["unrelated"]), false);
  assert.equal(isMixedFeedRow(sensitive, ["private"]), true);
  assert.deepEqual(homeRecordRows(entries, 0).map(({entry}) => entry.stream), ["dated"]);
});
