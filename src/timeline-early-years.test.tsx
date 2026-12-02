// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest"
import { deriveTimeline } from "./apps/timeline/timeline-derivation"

describe("timeline calendar years before 0100", () => {
  it("uses the actual year for both date formats and still rejects impossible days", () => {
    const records = [
      { id: "date", data: { date: "0096-02-29" } },
      { id: "timed", data: { date: "0096-02-29T09:30:00+01:00" } },
      { id: "invalid", data: { date: "0096-02-30" } },
    ]
    const timeline = deriveTimeline(
      {
        streams: [
          {
            stream: {
              id: "history",
              label: "History",
              fields: [{ name: "date", format: "date" }],
              primaryKey: ["id"],
              timestampFields: ["date"],
            },
            records,
            hasMore: false,
          },
        ],
      },
      { maxRecords: 10, maxStreams: 1 }
    )
    expect(timeline.dayGroups.map(group => group.dayKey)).toEqual(["0096-02-29"])
    expect(timeline.dayGroups[0]?.events.map(event => event.recordId)).toEqual([
      "timed",
      "date",
    ])
    expect(timeline.undatedRecords.map(record => record.recordId)).toEqual([
      "invalid",
    ])
  })
})
