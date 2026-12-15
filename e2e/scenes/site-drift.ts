// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { access, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

/** Existing single-page scenes capture the surfaces photographed for the site. */
export const sitePages = {
  "home-many-sources": "Today/Home",
  "explore-member": "Explore",
  "sources-mixed-six": "Data sources",
} as const
type SiteScene = keyof typeof sitePages

const month = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?"
const weekday = "(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\\.?"
const dates = new RegExp(`\\b(?:(?:${weekday}),?\\s+${month}\\s+\\d{1,2}(?:,?\\s+\\d{4})?|${month}\\s+\\d{1,2},\\s+\\d{4})\\b`, "gi")

export function normalizeSiteWords(text: string): string[] {
  return text.split(/\r?\n/u).map(line => line.trim()
    .replace(/\b(?:1[0-2]|0?[1-9]):[0-5]\d\s?(?:AM|PM)\b/gi, "<time>")
    .replace(/\b(?:\d+\s+(?:minutes?|hours?|days?)\s+ago|just now|yesterday|today|tomorrow)\b/gi, "<ago>")
    .replace(dates, "<date>")
    .replace(/\b(?:run|grt|cin|req|apr|trc)_[a-z0-9]+(?:[-_][a-z0-9]+)*\b/gi, "<id>"),
  ).filter(Boolean)
}

const width = 48
const height = 96
const pixels = width * height
const shotName = /^(.+?)--01-[^-].*--(phone|desktop)-(light|dark)\.txt$/u
const sitePersonName = /^site-person--(\d\d-[a-z]+)--(phone|desktop)-(light|dark)\.txt$/u

/** The twelve pictures the site shows, from scene site-person (see apps/site/notes/shots.md). */
export const sitePictures = [
  { page: "01-home", label: "Today" },
  { page: "02-sources", label: "Data sources" },
  { page: "03-explore", label: "Explore" },
] as const
export const siteSources = ["Amazon", "Apple Contacts", "ChatGPT", "Gmail", "GroupMe", "Jellyfin", "Reddit", "Steam", "YNAB"] as const

type Shot = { words: string[]; signature: string }
type Baseline = Record<string, Shot>

async function signature(path: string): Promise<string> {
  const bytes = await sharp(path).resize(width, height, { fit: "fill" })
    .flatten({ background: "#fff" }).toColourspace("b-w").raw().toBuffer()
  if (bytes.length !== pixels) throw new Error(`Unexpected signature size for ${path}`)
  return bytes.toString("base64")
}

function pixelsOf(signature: string): Buffer {
  const bytes = Buffer.from(signature, "base64")
  if (bytes.length !== pixels || bytes.toString("base64") !== signature) throw new Error("Invalid 48×96 signature in site baseline")
  return bytes
}

export async function readSiteShots(shotsDir: string): Promise<Baseline> {
  const found: Baseline = {}
  const files = (await readdir(shotsDir)).sort()
  for (const file of files) {
    const person = sitePersonName.exec(file)
    const match = person ? null : shotName.exec(file)
    if (!person && (!match || !Object.hasOwn(sitePages, match[1]!))) continue
    const key = person ? `site-person/${person[1]}/${person[2]}/${person[3]}` : `${match![1]}/${match![2]}/${match![3]}`
    if (Object.hasOwn(found, key)) throw new Error(`Duplicate site shot: ${key}`)
    const [words, picture] = await Promise.all([
      readFile(join(shotsDir, file), "utf8"),
      signature(join(shotsDir, file.replace(/\.txt$/u, ".png"))),
    ])
    found[key] = { words: normalizeSiteWords(words), signature: picture }
  }
  return found
}

export function compareSiteShots(actual: Baseline, baseline: Baseline) {
  const errors: string[] = []
  const warnings: string[] = []
  const notices: string[] = []
  for (const [key, shot] of Object.entries(actual)) {
    const label = `${sitePages[key.split("/")[0] as SiteScene]} (${key})`
    const expected = Object.hasOwn(baseline, key) ? baseline[key] : undefined
    if (!expected) {
      notices.push(`No website baseline yet for ${label}`)
      continue
    }
    const differences: string[] = []
    for (let line = 0; line < Math.max(expected.words.length, shot.words.length) && differences.length < 5; line += 1) {
      if (expected.words[line] !== shot.words[line]) {
        differences.push(`  line ${line + 1}: ${JSON.stringify(expected.words[line] ?? "<missing>")} → ${JSON.stringify(shot.words[line] ?? "<missing>")}`)
      }
    }
    if (differences.length) errors.push(`Website words changed on ${label}:\n${differences.join("\n")}`)
    const left = pixelsOf(expected.signature)
    const right = pixelsOf(shot.signature)
    const difference = left.reduce((sum, byte, index) => sum + Math.abs(byte - right[index]!), 0) / pixels
    warnings.push(`Website picture difference for ${label}: mean absolute difference ${difference.toFixed(3)} / 255`)
  }
  return { errors, warnings, notices }
}

export async function writeSiteBaseline(shotsDir: string, baselinePath: string): Promise<void> {
  const baseline = await readSiteShots(shotsDir)
  if (!Object.keys(baseline).length) throw new Error("No site pictures matched in the shots folder")
  const scratch = `${baselinePath}.${process.pid}.tmp`
  await writeFile(scratch, `${JSON.stringify(baseline, null, 2)}\n`, { flag: "wx" })
  await rename(scratch, baselinePath)
}

/**
 * Sanity rules for a fresh set of the twelve site pictures, before any of them is shown.
 * Row tests read the words beside each picture: a record row carries its own time, which
 * normalizeSiteWords marks <time> (the real baseline has 7 on Today and 28 on Explore, both
 * sizes; Data sources names all nine sources even on a phone). Blank: the 48x96 signature
 * of a real picture has standard deviation 13.3-38.6 (measured on drift-baseline.json);
 * a flat picture is 0, so under 5 is blank with room on both sides.
 */
export async function checkSiteShots(shotsDir: string): Promise<string[]> {
  const errors: string[] = []
  const sizes = { desktop: [2880, 1800], phone: [780, 1688] } as const
  for (const { page, label } of sitePictures) {
    for (const device of ["desktop", "phone"] as const) {
      for (const theme of ["light", "dark"] as const) {
        const name = `site-person--${page}--${device}-${theme}`
        const picture = `${label} (${name}.png)`
        try { await access(join(shotsDir, `${name}.png`)) } catch { errors.push(`${picture}: missing`); continue }
        const meta = await sharp(join(shotsDir, `${name}.png`)).metadata()
        const [w, h] = sizes[device]
        if (meta.width !== w || meta.height !== h) errors.push(`${picture}: size is ${meta.width}x${meta.height}, expected ${w}x${h}`)
        const bytes = Buffer.from(await signature(join(shotsDir, `${name}.png`)), "base64")
        const mean = bytes.reduce((a, b) => a + b, 0) / bytes.length
        const spread = Math.sqrt(bytes.reduce((a, b) => a + (b - mean) ** 2, 0) / bytes.length)
        if (spread < 5) errors.push(`${picture}: blank (signature spread ${spread.toFixed(2)} under 5)`)
        let raw: string
        try { raw = await readFile(join(shotsDir, `${name}.txt`), "utf8") } catch { errors.push(`${picture}: missing words file ${name}.txt`); continue }
        const words = normalizeSiteWords(raw)
        const times = words.join("\n").split("<time>").length - 1
        if (page === "01-home" && times < 3) errors.push(`${picture}: Today shows ${times} record rows, expected at least 3`)
        if (page === "03-explore" && times < 3) errors.push(`${picture}: Explore shows ${times} rows, expected at least 3`)
        if (page === "02-sources") {
          const named = siteSources.filter(source => words.some(line => line.includes(source)))
          if (named.length < 5) errors.push(`${picture}: Data sources names ${named.length} of the scene's nine sources, expected at least 5`)
        }
        if (page === "01-home") {
          const shown = [...raw.matchAll(/\b(?:1[0-2]|0?[1-9]):[0-5]\d\s?(?:AM|PM)\b/gi)].map(m => m[0].toLowerCase().replace(/\s+/g, ""))
          if (shown.length >= 3 && new Set(shown).size === 1) errors.push(`${picture}: every Today record row carries the same added time (${shown[0]})`)
        }
      }
    }
  }
  return errors
}

async function main([operation, shotsDir, path = fileURLToPath(new URL("../../apps/site/public/shots/drift-baseline.json", import.meta.url))]: string[]): Promise<void> {
  if (!shotsDir || (operation !== "write" && operation !== "compare" && operation !== "check")) {
    throw new Error("Usage: node --import tsx e2e/scenes/site-drift.ts (write|compare|check) SHOTS [BASELINE]")
  }
  if (operation === "check") {
    const errors = await checkSiteShots(shotsDir)
    for (const error of errors) console.error(error)
    if (errors.length) process.exitCode = 1
    else console.log("All twelve site pictures pass the sanity rules")
    return
  }
  if (operation === "write") {
    await writeSiteBaseline(shotsDir, path)
    return
  }
  const baseline = JSON.parse(await readFile(path, "utf8")) as Baseline
  const shots = await readSiteShots(shotsDir)
  // A run that photographed only some scenes has nothing to compare: say so and pass.
  if (!Object.keys(shots).length) console.log("No website pictures in this run; nothing to compare")
  const result = compareSiteShots(shots, baseline)
  for (const message of result.notices) console.log(message)
  for (const message of result.warnings) console.warn(message)
  for (const message of result.errors) console.error(message)
  if (result.errors.length) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
