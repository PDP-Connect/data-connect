// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import sharp from "sharp"
import { ciScenes } from "./ci-scope.ts"
import { compareSiteShots, normalizeSiteWords, readSiteShots, sitePages, writeSiteBaseline } from "./site-drift.ts"

test("website word normalization drops only the specified volatile facts", () => {
  assert.deepEqual(normalizeSiteWords([
    "  3:05 PM  ", "", "9:00am", "Last synced 1 minute ago", "2 hours ago", "7 days ago",
    "just now", "Yesterday", "Today", "Tomorrow", "Wednesday, September 24",
    "Thu, Sep 24, 2026", "Sep 24, 2026", "grt_ab cin_b2 req_test_9 apr_3 trc_a run_a-b",
    "Connected sources", "The word daylight stays",
  ].join("\r\n")), [
    "<time>", "<time>", "Last synced <ago>", "<ago>", "<ago>", "<ago>", "<ago>", "<ago>", "<ago>",
    "<date>", "<date>", "<date>", "<id> <id> <id> <id> <id> <id>", "Connected sources", "The word daylight stays",
  ])
})

test("all three website picture scenes are in the PR scope", () => {
  const scenes = Object.keys(sitePages).map(id => ({ id }))
  assert.deepEqual(ciScenes(scenes), scenes)
})

const key = "explore-member/phone/light"
const pixels = (value: number) => Buffer.alloc(48 * 96, value).toString("base64")

test("word drift names the page and reports the first differing line", () => {
  const old = { [key]: { words: ["Explore", "Search your data"], signature: pixels(0) } }
  const current = { [key]: { words: ["Explore", "Find your data"], signature: pixels(0) } }
  const result = compareSiteShots(current, old)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0]!, /Explore .*line 2: "Search your data" → "Find your data"/s)
})

test("picture-only drift warns without failing, and empty baseline only notices", () => {
  const prior = { [key]: { words: ["Explore"], signature: pixels(0) } }
  const current = { [key]: { words: ["Explore"], signature: pixels(255) } }
  const result = compareSiteShots(current, prior)
  assert.deepEqual(result.errors, [])
  assert.match(result.warnings[0]!, /Explore .*255\.000 \/ 255/u)
  const empty = compareSiteShots(current, {})
  assert.deepEqual(empty.errors, [])
  assert.deepEqual(empty.warnings, [])
  assert.equal(empty.notices.length, 1)
  assert.match(empty.notices[0]!, /Explore/u)
})

test("writer round-trips existing word readouts and a real PNG", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dc-site-shots-"))
  const name = "explore-member--01-explore--phone-light"
  try {
    await copyFile(new URL("./site-drift-fixture/explore.txt", import.meta.url), join(dir, `${name}.txt`))
    await sharp({ create: { width: 3, height: 5, channels: 3, background: "#222" } }).png().toFile(join(dir, `${name}.png`))
    const path = join(dir, "baseline.json")
    await writeSiteBaseline(dir, path)
    const baseline = JSON.parse(await readFile(path, "utf8"))
    assert.deepEqual(baseline[key]?.words, ["Explore", "Synced <ago>"])
    const result = compareSiteShots(await readSiteShots(dir), baseline)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.notices, [])
    assert.match(result.warnings[0]!, /0\.000 \/ 255/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
