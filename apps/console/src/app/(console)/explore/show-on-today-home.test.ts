// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import test from "node:test"
import { homeRecordRows, NewRecords } from "../components/views/new-records.tsx"

test("Today hides a selected connection and kind, and restores it when enabled", () => {
  const entries = [
    { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" },
    { connectionId: "two", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T11:00:00Z", object: "timeline_record", recordId: "b", preview: {}, source: "mail" },
  ] as never[]
  const hidden = [{ connectionId: "one", stream: "messages" }]
  assert.deepEqual(homeRecordRows(entries, 0, hidden).map(({ entry }) => entry.connectionId), ["two"])
  assert.equal(homeRecordRows(entries, 0, []).length, 2)
})

test("Today keeps the existing empty messages when nothing qualifies or no records exist", () => {
  const entry = { connectionId: "one", connectorId: "mail", stream: "messages", displayAt: "2026-11-28T12:00:00Z", object: "timeline_record", recordId: "a", preview: {}, source: "mail" } as never
  const render = (entries: never[], hiddenKinds: { connectionId: string; stream: string }[]) => renderToStaticMarkup(createElement(NewRecords, { entries, failed: false, hiddenKinds, now: Date.parse("2026-11-28T12:00:00Z"), timezoneOffset: 0 }))
  assert.match(render([], []), /Your newest records will appear here\./)
  assert.match(render([entry], [{ connectionId: "one", stream: "messages" }]), /Nothing new to show today\./)
})
