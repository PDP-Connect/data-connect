// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest"
import type { TimelineRead } from "@/apps/timeline/timeline-data-source"
import { deriveTimeline } from "@/apps/timeline/timeline-derivation"

it("marks the timeline partial when the data source hit its stream limit", () => {
  const read: TimelineRead & { hasMoreStreams: boolean } = {
    hasMoreStreams: true,
    streams: [{
      stream: { id: "a", label: "A", fields: [], primaryKey: [], timestampFields: [] },
      records: [],
      hasMore: false,
    }],
  }
  const limits = { maxRecords: 20, maxStreams: 1 }
  expect(deriveTimeline(read, limits).isTruncated).toBe(true)
  expect(deriveTimeline({ ...read, hasMoreStreams: false }, limits).isTruncated).toBe(false)
})
