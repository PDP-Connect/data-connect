// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
test("round 5: Settings states absence in words and describes webhook notices", () => {
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8")
  assert.match(page, /"None sending"/)
  assert.match(page, /summary.webhooks \? String\(summary.webhooks\) : "None"/)
  const words = readFileSync(
    new URL("./remote-access-summary.ts", import.meta.url),
    "utf8"
  )
  assert.match(words, /if \(!route\) return "Off"/)
  assert.ok(page.includes("Event notices sent to apps"))
})
