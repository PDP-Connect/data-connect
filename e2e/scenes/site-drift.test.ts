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

import { writeFile } from "node:fs/promises"
import { checkSiteShots, sitePictures, siteSources } from "./site-drift.ts"

// Small fixtures for the sanity rules: a striped picture at the exact size (not blank),
// and words shaped like the real baseline (Today/Explore rows carry times, sources named).
async function fixtureShots(dir: string, mutate: (name: string, words: string[]) => string[] = (_n, w) => w) {
  for (const { page } of sitePictures) {
    for (const device of ["desktop", "phone"] as const) {
      const [width, height] = device === "desktop" ? [2880, 1800] : [780, 1688]
      const stripes = Buffer.from(`<svg width="${width}" height="${height}">${Array.from({ length: 24 }, (_, i) => `<rect x="0" y="${i * height / 24}" width="${width}" height="${height / 48}" fill="#111"/>`).join("")}</svg>`)
      for (const theme of ["light", "dark"] as const) {
        const name = `site-person--${page}--${device}-${theme}`
        await sharp({ create: { width, height, channels: 3, background: "#eee" } })
          .composite([{ input: stripes }]).png().toFile(join(dir, `${name}.png`))
        const words = page === "02-sources" ? [...siteSources] : ["Row one 9:01 AM", "Row two 9:02 AM", "Row three 9:03 AM", "Row four 9:04 AM"]
        await writeFile(join(dir, `${name}.txt`), mutate(name, words).join("\n"))
      }
    }
  }
}

test("sanity rules pass a good set and name the picture and rule that fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dc-site-check-"))
  try {
    await fixtureShots(dir)
    assert.deepEqual(await checkSiteShots(dir), [])
    // Same added time on every Today row.
    await fixtureShots(dir, (name, words) => name.includes("01-home") ? words.map(() => "Row 9:00 AM") : words)
    let errors = await checkSiteShots(dir)
    assert.ok(errors.length >= 4 && errors.every(e => e.includes("same added time")), errors.join("; "))
    // Too few sources named, and too few Explore rows.
    await fixtureShots(dir, (name, words) => name.includes("02-sources") ? words.slice(0, 3) : name.includes("03-explore") ? words.slice(0, 1) : words)
    errors = await checkSiteShots(dir)
    assert.ok(errors.some(e => e.includes("Data sources names 3")), errors.join("; "))
    assert.ok(errors.some(e => e.includes("Explore shows 1 rows")), errors.join("; "))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("sanity rules fail a missing, wrong-size and blank picture by name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dc-site-check-"))
  try {
    await fixtureShots(dir)
    await rm(join(dir, "site-person--01-home--desktop-light.png"))
    await sharp({ create: { width: 100, height: 100, channels: 3, background: "#888" } }).png()
      .toFile(join(dir, "site-person--02-sources--phone-dark.png"))
    await sharp({ create: { width: 2880, height: 1800, channels: 3, background: "#fff" } }).png()
      .toFile(join(dir, "site-person--03-explore--desktop-dark.png"))
    const errors = await checkSiteShots(dir)
    assert.ok(errors.some(e => e.includes("01-home--desktop-light") && e.includes("missing")), errors.join("; "))
    assert.ok(errors.some(e => e.includes("02-sources--phone-dark") && e.includes("size is 100x100")), errors.join("; "))
    assert.ok(errors.some(e => e.includes("03-explore--desktop-dark") && e.includes("blank")), errors.join("; "))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
