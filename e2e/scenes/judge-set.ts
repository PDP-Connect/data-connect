// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A judge set: the shots of one size and theme, with whole-page pictures, under anonymous ids.
 * The judge sees `shots/sNNN.png` + `.txt` and `shots.json`; the map from id back to the scene
 * is written outside the set so the judge cannot read it.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ShotRecord } from "./shoot.ts"

export interface JudgeSetOptions {
  /** The BAR.md copied into the set. */
  bar: string
  /** Directory of a shoot run: holds manifest.json and shots/. */
  runDir: string
  out: string
  size: string
  theme: string
  includeLoading: boolean
}

export interface JudgeShot {
  id: string
  situation: string
  page: string
  theme: string
  loading: boolean
  journey: string | null
  step: number | null
}

/** The whole-page picture when the run took one, else the first screen. */
export function wholePagePicture(shot: Pick<ShotRecord, "fullPicture" | "picture">): string {
  return shot.fullPicture || shot.picture
}

function order(a: ShotRecord, b: ShotRecord): number {
  return (
    (a.journey ?? "").localeCompare(b.journey ?? "") ||
    (a.step ?? 0) - (b.step ?? 0) ||
    a.scene.localeCompare(b.scene) ||
    Number(a.loading) - Number(b.loading)
  )
}

/** The test stack has no background service, so these pages truthfully say so; a judge must not report that. */
export function situationFor(shot: Pick<ShotRecord, "page" | "title">): string {
  return /^\/settings\/remote-access/.test(shot.page) ? `${shot.title} (background service absent in this test stack)` : shot.title
}

export function writeJudgeSet(options: JudgeSetOptions): { count: number; mapFile: string } {
  const manifest = JSON.parse(readFileSync(join(options.runDir, "manifest.json"), "utf8")) as { shots: ShotRecord[] }
  const chosen = manifest.shots
    .filter(shot => shot.size.name === options.size && shot.theme === options.theme && (options.includeLoading || !shot.loading))
    .sort(order)
  mkdirSync(join(options.out, "shots"), { recursive: true })
  writeFileSync(join(options.out, "BAR.md"), options.bar)
  const listed: JudgeShot[] = []
  const map: Record<string, string> = {}
  chosen.forEach((shot, index) => {
    const id = `s${String(index + 1).padStart(3, "0")}`
    const picture = wholePagePicture(shot)
    copyFileSync(join(options.runDir, picture), join(options.out, "shots", `${id}.png`))
    const text = join(options.runDir, shot.text)
    if (existsSync(text)) copyFileSync(text, join(options.out, "shots", `${id}.txt`))
    listed.push({ id, journey: shot.journey, loading: shot.loading, page: shot.page, situation: situationFor(shot), step: shot.step, theme: shot.theme })
    map[id] = picture
  })
  writeFileSync(join(options.out, "shots.json"), `${JSON.stringify(listed, null, 1)}\n`)
  const mapFile = `${options.out.replace(/\/$/, "")}-map.json`
  mkdirSync(dirname(mapFile), { recursive: true })
  writeFileSync(mapFile, `${JSON.stringify(map, null, 1)}\n`)
  return { count: listed.length, mapFile }
}
