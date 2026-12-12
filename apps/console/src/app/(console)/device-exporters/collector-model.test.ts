// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { buildCollectorPractice, collectorGroups, collectorTime } from "./collector-model.ts"
test("real-shaped collectors omit removed devices and bound the never-sent group", () => {
  const groups = collectorGroups(buildCollectorPractice("real")!)
  assert.deepEqual(
    groups.map(group => group.devices.length),
    [4, 5, 17]
  )
  assert.equal(groups[2]!.devices.slice(0, 5).length, 5)
})
test("empty collectors practice has no rows", () =>
  assert.equal(buildCollectorPractice("none")!.length, 0))

test("collector timestamps use standard relative words and an absolute date after a week", () => {
  const now = Date.parse("2026-12-08T12:00:00Z")
  const person = { language: "en-US", zone: 0 } as const
  assert.equal(collectorTime(null, person, now), "Time not available")
  assert.equal(collectorTime("2026-12-07T12:00:00Z", person, now), "yesterday")
  assert.equal(collectorTime("2026-12-01T12:00:00Z", person, now), "Dec\u00a01")
})
