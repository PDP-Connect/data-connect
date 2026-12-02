// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("round 5: Settings states absence in words; the webhook and token counts left with the developer pages", () => {
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8")
  assert.doesNotMatch(page, /summary\.webhooks|"None sending"/)
  const words = readFileSync(
    new URL("./remote-access-summary.ts", import.meta.url),
    "utf8"
  )
  assert.match(words, /if \(!route\) return "Off"/)
})
