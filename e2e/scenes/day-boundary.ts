// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Scene } from "./scene-types.ts"

const DAY_MS = 86_400_000
/** Longer than a scene takes from its first record to its last page. */
const SCENE_MS = 90_000

/**
 * How long to wait before a scene starts, so that records it saves "today" are still today's when its pages are read.
 * Records carry the real time, which the scene clock does not move. Zero for a scene that never says "today".
 */
export function waitForOneDay(scene: Pick<Scene, "pages">, now: number): number {
  const texts = scene.pages.flatMap(page => [page.expect, ...(page.also ?? []).map(text => typeof text === "string" ? text : text.text)])
  if (!texts.some(text => /\btoday\b/.test(text))) return 0
  const left = DAY_MS - (now % DAY_MS)
  return left < SCENE_MS ? left : 0
}
