// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
const WEBHOOK_COUNT_OR_NONE = /summary\.webhooks \|\| "None"/

test("round 5: Settings states absence in words and describes webhook notices", () => {
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8")
  assert.match(page, /"None sending"/)
  assert.match(page, WEBHOOK_COUNT_OR_NONE)
  const words = readFileSync(
    new URL("./remote-access-summary.ts", import.meta.url),
    "utf8"
  )
  assert.match(words, /if \(!route\) return "Off"/)
  assert.ok(page.includes("Sends updates to apps"))
})
