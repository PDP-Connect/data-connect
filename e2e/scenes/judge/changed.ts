// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes changed --before <manifest> --after <manifest> [--picture-distance 0.02]`: which states of
 * the later shoot a judge must see again. A state is the same scene, page, size, theme, loading and
 * opened control. It goes back to the judges when its words changed (`stableText`: ids, ports, clock
 * and relative times folded) or its picture moved more than the distance allowed (`pictureSignature`),
 * or when it is new. Everything else keeps its earlier judgment.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hashOf, pictureDistance, pictureSignature, stableText } from "../reveal.ts"
import type { ShotRecord } from "../shoot.ts"

type Shot = ShotRecord & { reveal?: { name: string } }

export const keyOf = (shot: Shot) => [shot.scene, shot.page, shot.size.name, shot.theme, shot.loading ? "loading" : "", shot.reveal ? `open:${shot.reveal.name}` : ""].join("|")

async function describe(runDir: string, shot: Shot) {
  const see = shot.see && existsSync(join(runDir, shot.see)) ? hashOf(stableText(readFileSync(join(runDir, shot.see), "utf8"))) : null
  const picture = existsSync(join(runDir, shot.picture)) ? await pictureSignature(join(runDir, shot.picture)) : null
  return { picture, see }
}

export async function changedStates(beforeManifests: readonly string[], afterManifest: string, options: { readonly pictureDistance: number; readonly filter?: (shot: Shot) => boolean }) {
  const before = new Map<string, { runDir: string; shot: Shot }>()
  for (const file of beforeManifests)
    for (const shot of (JSON.parse(readFileSync(file, "utf8")) as { shots: Shot[] }).shots) if (!options.filter || options.filter(shot)) before.set(keyOf(shot), { runDir: dirname(file), shot })
  const afterDir = dirname(afterManifest)
  const after = (JSON.parse(readFileSync(afterManifest, "utf8")) as { shots: Shot[] }).shots.filter(shot => !options.filter || options.filter(shot))
  const rows: { key: string; why: string[]; distance: number | null }[] = []
  let same = 0
  for (const shot of after) {
    const key = keyOf(shot)
    const earlier = before.get(key)
    if (!earlier) {
      rows.push({ distance: null, key, why: ["new state"] })
      continue
    }
    const [a, b] = await Promise.all([describe(earlier.runDir, earlier.shot), describe(afterDir, shot)])
    const distance = a.picture && b.picture ? pictureDistance(a.picture, b.picture) : null
    const why: string[] = []
    if (a.see !== b.see) why.push("words changed")
    if (distance === null || distance > options.pictureDistance) why.push(distance === null ? "no picture to compare" : `picture moved (${distance.toFixed(3)})`)
    if (why.length) rows.push({ distance, key, why })
    else same++
  }
  return { after: after.length, before: before.size, rejudge: rows, same }
}
