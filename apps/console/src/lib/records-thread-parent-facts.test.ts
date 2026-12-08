// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordRow } from "../app/(console)/explore/explore-presentation.ts";

const when = "2026-12-05T10:00:00Z";
const source = { connection_id: "fixture-1", connector_display_name: "Fixture", connector_id: "fixture", connector_instance_id: "fixture-1", display_name: "Fixture", membership_state: "complete" as const, streams: [] };
const property = { type: "string" };
const manifest = {
  connector_id: "fixture",
  streams: [
    { name: "topics", schema: { properties: { id: property, caption: { ...property, x_pdpp_role: "primary-title" } } } },
    { name: "remarks", schema: { properties: { id: property, topic_ref: property, own_label: { ...property, x_pdpp_role: "primary-title" } } },
      relationships: [{ cardinality: "has_one", foreign_key: "topic_ref", name: "container", stream: "topics" }] },
    { name: "comments", relationships: [{ cardinality: "has_one", foreign_key: "owner_topic", name: "topic", stream: "topics" }] },
  ],
};
const dataSource = { listConnectorManifests: async () => [manifest] } as never;
const record = (stream: string, record_key: string, data: Record<string, unknown>) =>
  ({ connector_id: "fixture", connector_instance_id: "fixture-1", emitted_at: when, semantic_time: when, object: "timeline_record" as const, stream, record_key, data });
const remark = (own?: string) => ({
  ...record("remarks", "r1", { id: "r1", topic_ref: "t1", ...(own ? { own_label: own } : {}) }),
  parent_facts: { record_key: "t1", stream: "topics", title: "Trip itinerary" },
});

test("a nameless remark uses its declared topic title without overriding its own title", async () => {
  const title = async (own?: string) => {
    const [entry] = await presentTimelineRecords([remark(own)], [source], dataSource);
    assert.ok(entry);
    return exploreRecordRow(entry, Date.parse(when), 0, "en-US").title;
  };
  assert.equal(await title(), "Trip itinerary");
  assert.equal(await title("Train times"), "Train times");
});
