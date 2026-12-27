// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { collectorTime } from "./collector-model.ts"

test("collector time words honor the person's calendar across midnight", () => {
  const now = Date.parse("2026-12-08T02:00:00Z")
  const heard = "2026-12-07T23:00:00Z"
  assert.equal(collectorTime(heard, { language: "en-US", zone: "America/Chicago" }, now), "3 hours ago")
  assert.equal(collectorTime(heard, { language: "en-US", zone: 0 }, now), "yesterday")
})

test("collector time words honor the person's language", () => {
  const now = Date.parse("2026-12-08T12:00:00Z")
  const heard = "2026-12-08T11:45:00Z"
  assert.equal(collectorTime(heard, { language: "fr-FR", zone: 0 }, now), "il y a 15 minutes")
  assert.equal(collectorTime(heard, { language: "en-US", zone: 0 }, now), "15 minutes ago")
})
