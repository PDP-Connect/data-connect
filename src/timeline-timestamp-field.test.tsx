// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "vitest"
import { deriveTimeline } from "./apps/timeline/timeline-derivation.ts"

const timestampMs = Date.UTC(2024, 0, 2, 12)
const read = (timestampFields: string[]) => ({
  streams: [{
    stream: {
      id: "photos", label: "Photos", primaryKey: ["title"], timestampFields,
      fields: [{ name: "taken", type: "integer" }],
    },
    hasMore: false,
    records: [{ id: "picture", data: { title: "a photo", taken: timestampMs / 1000 } }],
  }],
})

test("the timeline uses a numeric custom field specifically declared to hold timestamps", () => {
  const timeline = deriveTimeline(read(["taken"]), { maxRecords: 5, maxStreams: 2 })
  assert.deepEqual(timeline.dayGroups.map(group => group.dayKey), ["2024-01-02"])
  assert.deepEqual(timeline.dayGroups[0]?.events.map(event => [event.timestampField, event.timestampMs]),
                   [["taken", timestampMs]])
  assert.deepEqual(timeline.undatedRecords, [])
})

test("the timeline does not treat an undeclared numeric field as a timestamp", () => {
  const timeline = deriveTimeline(read([]), { maxRecords: 5, maxStreams: 2 })
  assert.deepEqual(timeline.dayGroups, [])
  assert.deepEqual(timeline.undatedRecords.map(event => event.recordId), ["picture"])
})
