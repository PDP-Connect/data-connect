// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readdir, readFile, rename, writeFile } from "node:fs/promises"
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
    const match = shotName.exec(file)
    if (!match || !Object.hasOwn(sitePages, match[1]!)) continue
    const [, scene, device, theme] = match
    const key = `${scene}/${device}/${theme}`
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

async function main([operation, shotsDir, path = fileURLToPath(new URL("./site-baseline.json", import.meta.url))]: string[]): Promise<void> {
  if (!shotsDir || (operation !== "write" && operation !== "compare")) {
    throw new Error("Usage: node --import tsx e2e/scenes/site-drift.ts (write|compare) SHOTS [BASELINE]")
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
