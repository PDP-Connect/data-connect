// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The fault table, generated: each scene is shot once, the world's call log says which
 * outside dependencies each page touched while it loaded, and for each (scene, page,
 * dependency) the table holds one variant with the dependency down and, where its dial has
 * one, one with it slow. No hand list: a page that starts reading the catalogue gets its
 * fault variants the next time `scenes faults` runs.
 */

import type { Scene } from "./scene-types.ts"
import type { ShotRecord } from "./shoot.ts"
import type { FaultVariant } from "./gates.ts"
import { DIAL_APPLIES, DIAL_VALUES, type DialName } from "./world/dials.ts"

/** The failing values a variant takes, per dependency: down, and slow where the dial has it. */
export function faultValues(dependency: DialName): string[] {
  if (DIAL_APPLIES[dependency] !== "live") return []
  const values = DIAL_VALUES[dependency] as readonly string[]
  return ["down", "slow"].filter(value => values.includes(value))
}

export function faultVariants(shots: readonly Pick<ShotRecord, "scene" | "page" | "loading" | "touched">[]): FaultVariant[] {
  const seen = new Set<string>()
  const out: FaultVariant[] = []
  for (const shot of shots) {
    if (shot.loading) continue
    for (const dependency of Object.keys(shot.touched ?? {}).sort() as DialName[]) {
      for (const dial of faultValues(dependency)) {
        const id = `${shot.scene}~${dependency}-${dial}~${shot.page.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "home"}`
        if (seen.has(id)) continue
        seen.add(id)
        out.push({ dependency, dial, id, page: shot.page, scene: shot.scene })
      }
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * A variant as a scene: the original steps (which run with every dependency answering), the
 * one page, and the failing dial applied once the steps are done. Its page has no expected
 * text: what the page says under the fault is what the shot is for.
 */
export function variantScene(variant: FaultVariant, original: Scene): Scene {
  const page = original.pages.find(item => item.path === variant.page)
  return {
    ...original,
    dials: { ...(original.dials ?? {}), [variant.dependency]: variant.dial },
    id: variant.id,
    pages: page ? [{ ...page, expect: "", expectedConsole: [...(page.expectedConsole ?? []), { match: ".", why: `fault variant: ${variant.dependency}=${variant.dial}; console errors are findings to read, not scene failures` }] }] : [],
    title: `${original.title} — with ${variant.dependency}=${variant.dial}`,
  }
}
